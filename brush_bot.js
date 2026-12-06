#!/usr/bin/env node
/**
 * 企业微信课程自动刷课机器人 v3  (零依赖 · Node 内置 WebSocket + CDP)
 * ------------------------------------------------------------
 * 功能：
 *   1. 监测课程页面视频进度，播完自动点“下一节/下一页”继续播放
 *   2. 遇到题目：调用本地 Ollama(qwen3.5:9b) 生成答案并填入
 *   3. 只点“暂时保存 / 保存草稿”，绝不点“提交”
 *   4. 所有日志写入 logs/bot.log
 *
 * 用法：
 *   node brush_bot.js run                 # 启动 Edge 并刷课（首次需登录）
 *   node brush_bot.js run --cdp http://127.0.0.1:9222
 *   node brush_bot.js scan                # 扫描页面结构，输出 logs/scan_*.json
 *   node brush_bot.js ask "你好"          # 测试本地 qwen
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const readline = require('readline');

// ============================ 配置 ============================
const APP_DIR = __dirname;
const PROFILE_DIR = path.join(APP_DIR, 'browser_profile');
const LOG_DIR = path.join(APP_DIR, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

// ============================ 配置 ============================
// 读取 config.json（可选），支持本地 Ollama 或任意 OpenAI 兼容接口
const CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8')); } catch (e) { return {}; }
})();
const PROVIDER = process.env.PROVIDER || CONFIG.provider || 'ollama';
const OLLAMA_URL = process.env.OLLAMA_URL || CONFIG.ollamaUrl || 'http://127.0.0.1:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || CONFIG.model || 'qwen3.5:9b';
const QWEN_THINK = process.env.QWEN_THINK === '1' || CONFIG.think === true;
const DEFAULT_PORT = parseInt(process.env.PORT || CONFIG.port || 9222, 10);

const POLL_MS = 3000;
const END_MARGIN = 2.5;
const MAX_ADVANCE_FAILS = 10;
const LONG_REST_MS = 120000;

const NEXT_RE = /下一节|下一课|下一集|下一章|下一页|下一讲|下一题|继续学习|继续播放|继续观看|下一个|学习下一|下一部分/;
// 下一节优先级评分（避免误点“返回课程/上一节”）
const NEXT_SCORE = [
  [/下一节/, 100], [/下一课/, 95], [/下一集/, 92], [/下一章/, 90],
  [/下一讲/, 88], [/学习下一/, 86], [/下一部分/, 84], [/下一页/, 80],
  [/下一题/, 70], [/继续学习|继续播放|继续观看/, 60], [/下一个/, 50],
];
// qwen 兜底选择时排除的危险按钮
const BAD_PICK_RE = /返回|上一|上节|目录|讨论|笔记|标注|设置|倍速|暂停|播放速度|不懂|帮助|退出|登录|搜索|下载|分享|全屏|音量/;
function nextScore(t) {
  for (const [re, s] of NEXT_SCORE) if (re.test(t)) return s;
  return 0;
}
const SAVE_RE = /暂时保存|保存草稿|暂存|存草稿|保存进度|保存/;
const FORBID_RE = /提交|交卷|交答案|保存并提交|提交答案|上传/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${args.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(LOG_DIR, 'bot.log'), line + '\n', 'utf8');
  } catch (_) {}
}

// ============================ 模型接口（Ollama / OpenAI 兼容） ============================
async function askQwen(system, user, timeout = 180000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  try {
    if (PROVIDER === 'openai') {
      const base = String(CONFIG.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json' };
      if (CONFIG.apiKey) headers['Authorization'] = 'Bearer ' + CONFIG.apiKey;
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: OLLAMA_MODEL, temperature: 0.2, messages }),
        signal: ctrl.signal,
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message || '模型接口错误');
      return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
    // 默认：本地 Ollama
    const body = {
      model: OLLAMA_MODEL,
      stream: false,
      options: { temperature: 0.2, num_ctx: 8192 },
      messages,
    };
    // 默认关闭“思考”，速度快很多；设 QWEN_THINK=1 或 config.think=true 可开启
    body.think = QWEN_THINK;
    const res = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || 'Ollama 接口错误');
    return (j.message && j.message.content) || '';
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(text) {
  if (!text) return null;
  let t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try { return JSON.parse(t); } catch (_) {}
  for (let i = 0; i < t.length; i++) {
    if (t[i] === '{' || t[i] === '[') {
      for (let j = t.length; j > i; j--) {
        try { return JSON.parse(t.slice(i, j)); } catch (_) {}
      }
    }
  }
  return null;
}

// ============================ 页面提取 JS ============================
// 在隔离世界中执行；元素引用挂在 window.__brushEls 上，支持 Shadow DOM。
const JS_EXTRACT = String.raw`
(function () {
  var isVisible = function (el) {
    try {
      var r = el.getBoundingClientRect();
      var s = getComputedStyle(el);
      return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' &&
             s.display !== 'none' && s.opacity !== '0';
    } catch (e) { return false; }
  };
  var clean = function (t) { return (t || '').replace(/\s+/g, ' ').trim(); };
  var pickText = function (el) {
    return clean(el.innerText || el.value || el.getAttribute('aria-label') ||
                 el.getAttribute('title') || el.textContent || '');
  };
  var els = {};
  var seq = 0;
  var assign = function (el) {
    var id = 'b' + (++seq);
    try { el.setAttribute('data-brush-id', id); } catch (e) {}
    els[id] = el;
    return id;
  };
  window.__brushEls = els;

  var collect = function (root, sel, out) {
    try { root.querySelectorAll(sel).forEach(function (e) { out.push(e); }); } catch (e) {}
    try {
      root.querySelectorAll('*').forEach(function (e) {
        if (e.shadowRoot) collect(e.shadowRoot, sel, out);
      });
    } catch (e) {}
  };

  // ---- 视频 ----
  var videoEls = [];
  collect(document, 'video', videoEls);
  var videos = [];
  videoEls.forEach(function (v) {
    videos.push({
      id: assign(v),
      dur: isFinite(v.duration) ? v.duration : 0,
      cur: v.currentTime || 0,
      paused: !!v.paused,
      ended: !!v.ended,
      ready: v.readyState,
      visible: isVisible(v),
      src: String(v.currentSrc || v.src || '').slice(0, 160)
    });
  });

  // ---- 可点击元素 ----
  var clickSel = 'button,a,[role=button],[role=link],[role=radio],[role=checkbox],' +
                 '[role=tab],input[type=button],input[type=submit],label,li,span,div';
  var clickEls = [];
  collect(document, clickSel, clickEls);
  var seen = {};
  var clickables = [];
  clickEls.forEach(function (el) {
    if (!isVisible(el)) return;
    var text = pickText(el);
    if (!text || text.length > 80) return;
    var tag = el.tagName.toLowerCase();
    var role = (el.getAttribute('role') || '').toLowerCase();
    var cls = String(el.className || '').toLowerCase();
    var interactive = tag === 'button' || tag === 'a' || role === 'button' ||
      role === 'link' || role === 'radio' || role === 'checkbox' ||
      el.hasAttribute('onclick') || cls.indexOf('btn') >= 0 || cls.indexOf('button') >= 0 ||
      cls.indexOf('option') >= 0 || cls.indexOf('answer') >= 0 || cls.indexOf('choice') >= 0 ||
      cls.indexOf('next') >= 0 || cls.indexOf('save') >= 0 || cls.indexOf('submit') >= 0;
    if (!interactive) return;
    var r = el.getBoundingClientRect();
    var key = text + '|' + tag + '|' + Math.round(r.top) + '|' + Math.round(r.left);
    if (seen[key]) return;
    seen[key] = 1;
    clickables.push({ id: assign(el), text: text, tag: tag, role: role, cls: cls.slice(0, 60) });
  });

  // ---- 题目分组 ----
  var inputEls = [];
  collect(document, 'input[type=radio],input[type=checkbox],input[type=text],textarea', inputEls);
  var inputs = inputEls.filter(isVisible);

  var byName = {};
  inputs.forEach(function (inp) {
    if (inp.type === 'text' || inp.tagName === 'TEXTAREA') return;
    var name = inp.name || ('__n' + Math.round(inp.getBoundingClientRect().top));
    (byName[name] = byName[name] || []).push(inp);
  });

  var groups = [];
  Object.keys(byName).forEach(function (name) {
    var list = byName[name];
    var box = list[0].parentElement;
    while (box && !list.every(function (i) { return box.contains(i); })) box = box.parentElement;
    var qbox = box;
    for (var k = 0; k < 6 && qbox && qbox.parentElement; k++) {
      if (clean(qbox.innerText).length > 15) break;
      qbox = qbox.parentElement;
    }
    if (!qbox) return;
    var opts = list.map(function (inp) {
      var label = '';
      if (inp.labels && inp.labels.length) label = clean(inp.labels[0].innerText);
      if (!label && inp.closest('label')) label = clean(inp.closest('label').innerText);
      if (!label && inp.nextElementSibling) label = clean(inp.nextElementSibling.innerText);
      if (!label && inp.parentElement) label = clean(inp.parentElement.innerText);
      return { id: assign(inp), text: label.slice(0, 120), checked: !!inp.checked };
    });
    var full = clean(qbox.innerText);
    var question = full;
    opts.forEach(function (o) { if (o.text) question = question.split(o.text).join(''); });
    question = clean(question);
    if (!question) question = full.slice(0, 300);
    groups.push({
      qid: 'q' + groups.length,
      question: question.slice(0, 800),
      type: list[0].type === 'checkbox' ? 'multi' : 'single',
      options: opts
    });
  });

  // 填空（严格过滤：搜索框、筛选框不算题目）
  inputs.forEach(function (inp) {
    if (inp.type !== 'text' && inp.tagName !== 'TEXTAREA') return;
    var hint = (inp.name || '') + ' ' + (inp.placeholder || '') + ' ' +
               (inp.id || '') + ' ' + (inp.className || '');
    if (/search|搜索|查询|筛选|关键字|keyword/i.test(hint)) return;
    var qbox = inp.parentElement;
    for (var k = 0; k < 6 && qbox && qbox.parentElement; k++) {
      if (clean(qbox.innerText).length > 8) break;
      qbox = qbox.parentElement;
    }
    if (!qbox) return;
    var qt = clean(qbox.innerText);
    if (qt.length > 300) return;                                  // 太长，多半是列表
    if (!/[?？]|填空|____|_{3,}|下列|以下|哪|什么|如何/.test(qt)) return; // 不像题目
    groups.push({
      qid: 'q' + groups.length,
      question: qt.slice(0, 800),
      type: 'text',
      options: [{ id: assign(inp), text: '', placeholder: inp.placeholder || '' }]
    });
  });

  // 自定义选项（无 input 的 div 选项）—— 超星页面有专门处理，跳过避免误判
  if (!document.querySelector('.TiMu')) {
    var customEls = [];
    collect(document, '[class*=option],[class*=answer],[class*=choice],[class*=opt-item]', customEls);
    var parents = [];
    customEls.forEach(function (el) {
      if (!isVisible(el)) return;
      var t = pickText(el);
      if (!t || t.length > 150) return;
      if (parents.indexOf(el.parentElement) < 0) parents.push(el.parentElement);
    });
    parents.forEach(function (parent) {
      if (!parent) return;
      var kids = Array.prototype.slice.call(parent.children).filter(function (el) {
        if (!isVisible(el)) return false;
        var t = pickText(el);
        return t && t.length < 150;
      });
      if (kids.length < 2 || kids.length > 10) return;
      var qtext = clean(parent.innerText);
      var opts = kids.map(function (kid) {
        var t = pickText(kid);
        qtext = qtext.split(t).join('');
        return { id: assign(kid), text: t.slice(0, 120), checked: false };
      });
      qtext = clean(qtext);
      if (qtext.length < 4 || qtext.length > 300) return;
      groups.push({ qid: 'q' + groups.length, question: qtext.slice(0, 800), type: 'single', options: opts });
    });
  }

  // ---- 超星/泛雅 章节测验：题目 div.TiMu，选项 a.after，答案存隐藏 input ----
  var timus = document.querySelectorAll('.TiMu');
  if (timus.length) {
    Array.prototype.forEach.call(timus, function (box) {
      var full = clean(box.innerText);
      var opts = [];
      var seenOpt = {};
      Array.prototype.forEach.call(box.querySelectorAll('a.after'), function (a) {
        if (!isVisible(a)) return;
        var t = pickText(a);
        if (!t || seenOpt[t]) return;
        seenOpt[t] = 1;
        opts.push({ id: assign(a), text: t, checked: false });
      });
      if (opts.length >= 2) {
        var question = full;
        opts.forEach(function (o) { if (o.text.length >= 2) question = question.split(o.text).join(''); });
        question = clean(question);
        groups.push({
          qid: 'q' + groups.length,
          question: question.slice(0, 800),
          type: /多选/.test(full) ? 'multi' : 'single',
          options: opts
        });
      } else {
        // 简答题：优先富文本编辑器，其次 textarea
        var ce = box.querySelector('[contenteditable="true"]');
        var ta = box.querySelector('textarea[name^=answer]');
        var el = (ce && isVisible(ce)) ? ce : ta;
        if (el) {
          groups.push({
            qid: 'q' + groups.length,
            question: full.slice(0, 800),
            type: 'text',
            options: [{ id: assign(el), text: '', placeholder: '', editable: !!el.isContentEditable }]
          });
        }
      }
    });
  }

  // 可见弹窗/遮罩（供 qwen 协助决策）
  var popups = [];
  Array.prototype.forEach.call(document.querySelectorAll('div'), function (d) {
    var s = getComputedStyle(d);
    if (s.position !== 'fixed' && s.position !== 'absolute') return;
    if (s.display === 'none' || s.visibility === 'hidden') return;
    var r = d.getBoundingClientRect();
    if (r.width < 100 || r.height < 50) return;
    var t = clean(d.innerText);
    if (!t || t.length > 300) return;
    var btns = [];
    Array.prototype.forEach.call(d.querySelectorAll('a,button,span'), function (b) {
      if (!isVisible(b)) return;
      var bt = pickText(b);
      if (!bt || bt.length > 20) return;
      if (btns.some(function (x) { return x.text === bt; })) return;
      var id = b.getAttribute('data-brush-id');
      if (!id) id = assign(b);
      btns.push({ id: id, text: bt });
    });
    if (btns.length) popups.push({ text: t.slice(0, 200), buttons: btns.slice(0, 12) });
  });

  // 视频下方 work/测验模块检测（用于判断是否要等它加载）
  var workFrames = 0;
  Array.prototype.forEach.call(document.querySelectorAll('iframe'), function (f) {
    if (/ananas\/modules\/work|api\/work/.test(f.src || '')) workFrames++;
  });

  // 可见输入框数量（用于识别“疑似答题页”）
  var formCount = 0;
  inputs.forEach(function (inp) {
    if (inp.type === 'radio' || inp.type === 'checkbox') { formCount++; return; }
    if (inp.type === 'text' || inp.tagName === 'TEXTAREA') {
      var hint = (inp.name || '') + ' ' + (inp.placeholder || '');
      if (!/search|搜索|查询|筛选|关键字|keyword/i.test(hint)) formCount++;
    }
  });

  return {
    url: location.href,
    title: document.title,
    videos: videos,
    clickables: clickables,
    groups: groups,
    formCount: formCount,
    workFrames: workFrames,
    popups: popups,
    bodyText: clean(document.body ? document.body.innerText : '').slice(0, 4000)
  };
})()
`;

const JS_CLICK = (bid) => String.raw`
(function () {
  var id = ${JSON.stringify(bid)};
  var el = (window.__brushEls && window.__brushEls[id]) || document.querySelector('[data-brush-id="' + id + '"]');
  if (!el || !el.isConnected) return 'NOT_FOUND';
  try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
  var tag = el.tagName;
  if (tag === 'INPUT' || tag === 'LABEL' || tag === 'A' || tag === 'BUTTON') {
    try { el.click(); return 'OK'; } catch (e) { return 'ERR:' + e.message; }
  }
  var r = el.getBoundingClientRect();
  var o = { bubbles: true, cancelable: true, view: window,
            clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
  try { el.dispatchEvent(new PointerEvent('pointerdown', o)); } catch (e) {}
  try { el.dispatchEvent(new MouseEvent('mousedown', o)); } catch (e) {}
  try { el.dispatchEvent(new MouseEvent('mouseup', o)); } catch (e) {}
  try { el.dispatchEvent(new MouseEvent('click', o)); } catch (e) {}
  return 'OK';
})()
`;

const JS_PLAY = (bid) => String.raw`
(function () {
  var id = ${JSON.stringify(bid)};
  var el = (window.__brushEls && window.__brushEls[id]) || document.querySelector('[data-brush-id="' + id + '"]');
  if (!el) return 'NOT_FOUND';
  el.muted = false;
  var p = el.play();
  if (!p || !p.then) return 'PLAYING';
  return p.then(function () { return 'PLAYING'; }).catch(function () {
    el.muted = true;
    return el.play().then(function () { return 'PLAYING_MUTED'; }).catch(function (e) { return 'FAIL:' + (e && e.name); });
  });
})()
`;

// ============================ CDP 客户端 ============================
class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
    this.closed = false;
  }

  on(method, cb) {
    if (!this.events.has(method)) this.events.set(method, []);
    this.events.get(method).push(cb);
  }

  emit(method, params, sessionId) {
    const list = this.events.get(method) || [];
    for (const cb of list) {
      try { cb(params, sessionId); } catch (e) {}
    }
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('WebSocket 连接失败'));
      ws.onclose = () => {
        this.closed = true;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('CDP 已断开')); }
        this.pending.clear();
      };
      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          clearTimeout(p.timer);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || 'CDP 错误'));
          else p.resolve(msg.result);
        }
        if (msg.method) this.emit(msg.method, msg.params, msg.sessionId);
      };
    });
  }

  send(method, params = {}, sessionId = undefined) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('CDP 已断开'));
      const id = ++this.id;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP 超时: ' + method));
      }, 20000);
      this.pending.set(id, { resolve, reject, timer });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(msg)); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }
}

function httpJson(url, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, (res) => {
      let d = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
  });
}

// ============================ 浏览器启动 ============================
const EDGE_CANDIDATES = [
  process.env.EDGE_PATH,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);

function findBrowserExe() {
  for (const p of EDGE_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  throw new Error('未找到 Edge/Chrome 浏览器');
}

function launchBrowser(port, profileDir) {
  const exe = findBrowserExe();
  const args = [
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=*',
    '--user-data-dir=' + profileDir,
    '--start-maximized',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--autoplay-policy=no-user-gesture-required',
    'about:blank',
  ];
  log('启动浏览器：' + exe);
  const child = spawn(exe, args, { detached: true, stdio: 'ignore' });
  child.unref();
}

async function waitForCdp(port, timeoutMs = 40000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await httpJson('http://127.0.0.1:' + port + '/json/version');
      if (v && v.webSocketDebuggerUrl) return v.webSocketDebuggerUrl;
    } catch (e) {}
    await sleep(500);
  }
  throw new Error('等待浏览器调试端口超时（' + port + '）');
}

async function getPages(cdp) {
  const { targetInfos } = await cdp.send('Target.getTargets');
  return targetInfos.filter((t) => t.type === 'page' && !/^devtools:/.test(t.url || ''));
}

async function pickPage(cdp, interactive) {
  let pages = await getPages(cdp);
  if (pages.length === 0) throw new Error('没有找到页面');
  if (pickPage.match) {
    const hit = pages.find((p) => (p.url || '').includes(pickPage.match));
    if (hit) return hit;
  }
  if (pages.length === 1) return pages[0];
  const web = pages.filter((p) => /^https?:/.test(p.url || ''));
  if (web.length === 1) return web[0];
  if (pickPage.noPrompt) return web[0] || pages[0];
  if (!interactive) return (web[0] || pages[0]);

  console.log('\n检测到多个标签页，请选择要监测的页面：');
  const list = pages;
  list.forEach((p, i) => console.log(`  [${i}] ${p.url}`));
  const idx = await question(`输入编号 [0-${list.length - 1}]: `);
  const n = parseInt(idx, 10);
  return list[n >= 0 && n < list.length ? n : 0];
}

async function attach(cdp, target) {
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Runtime.enable', {}, sessionId);
  return sessionId;
}

async function getFrames(cdp, sid) {
  const { frameTree } = await cdp.send('Page.getFrameTree', {}, sid);
  const out = [];
  const walk = (node) => {
    out.push(node.frame);
    (node.childFrames || []).forEach(walk);
  };
  walk(frameTree);
  return out;
}

function question(text) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(text, (ans) => { rl.close(); resolve(ans); });
  });
}

// ============================ 机器人 ============================
class Bot {
  constructor(cdp, sid, extraSessions) {
    this.cdp = cdp;
    this.sid = sid;
    this.extraSessions = extraSessions || new Set(); // 跨域 iframe 的 session 集合
    this.contexts = new Map(); // 'sid|frameId' -> executionContextId
    this.doneQuestions = new Set();
    this.qAttempts = new Map();
    this.advanceFails = 0;
    this.lastAdvanceKey = '';
    this.lastAdvanceTs = 0;
    this.lastQwenPopupTs = 0;
    this.stopped = false;
    this.startedAt = Date.now();
  }

  async getContext(sid, frameId) {
    const k = sid + '|' + frameId;
    if (this.contexts.has(k)) return this.contexts.get(k);
    try {
      const r = await this.cdp.send('Page.createIsolatedWorld', {
        frameId,
        worldName: 'brush_world',
      }, sid);
      const ctx = r.executionContextId;
      this.contexts.set(k, ctx);
      return ctx;
    } catch (e) {
      return null;
    }
  }

  async evaluate(sid, frameId, expression) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctx = await this.getContext(sid, frameId);
      if (ctx == null) return undefined;
      try {
        const r = await this.cdp.send('Runtime.evaluate', {
          expression,
          contextId: ctx,
          returnByValue: true,
          awaitPromise: true,
        }, sid);
        if (r.exceptionDetails) return undefined;
        return r.result ? r.result.value : undefined;
      } catch (e) {
        this.contexts.delete(sid + '|' + frameId); // 上下文失效（页面跳转），重建后重试
      }
    }
    return undefined;
  }

  async click(sid, frameId, bid) {
    const res = await this.evaluate(sid, frameId, JS_CLICK(bid));
    return res === 'OK';
  }

  async scan() {
    const scans = [];
    const sessions = [this.sid, ...this.extraSessions];
    const seenFrames = new Set();
    for (const sid of sessions) {
      let frames = [];
      try { frames = await getFrames(this.cdp, sid); } catch (e) { continue; }
      for (const fr of frames) {
        if (seenFrames.has(fr.id)) continue; // 同一 frame 只扫一次，避免重复点击
        seenFrames.add(fr.id);
        try {
          const ex = await this.evaluate(sid, fr.id, JS_EXTRACT);
          if (ex && (ex.videos.length || ex.groups.length || ex.clickables.length || ex.workFrames)) {
            scans.push({ sid, frameId: fr.id, ex });
          }
        } catch (e) {}
      }
    }
    return scans;
  }

  // ---------- 题目 ----------
  async handleQuiz(scans) {
    const pending = [];
    const pendingKeys = new Set();
    for (const s of scans) {
      for (const g of s.ex.groups) {
        const key = require('crypto').createHash('sha1')
          .update(g.question + '||' + g.options.map((o) => o.text).join('|'))
          .digest('hex');
        if (this.doneQuestions.has(key) || pendingKeys.has(key)) continue;
        pendingKeys.add(key);
        pending.push(Object.assign({ _key: key, _sid: s.sid, _frameId: s.frameId }, g));
      }
    }
    if (!pending.length) return false;

    log(`检测到 ${pending.length} 道题，调用本地 qwen 作答……`);

    const lines = [];
    pending.forEach((g, i) => {
      lines.push(`[${i}] 题目：${g.question}`);
      if (g.type === 'text') {
        lines.push(`     填空（占位提示：${g.options[0].placeholder || ''}）`);
      } else {
        const letters = 'ABCDEFGHIJ';
        g.options.forEach((o, j) => lines.push(`     ${letters[j]}. ${o.text}`));
        lines.push('     题型：' + (g.type === 'multi' ? '多选' : '单选'));
      }
      lines.push('');
    });

    const prompt =
      '下面是一门在线课程中的测验题。请给出你认为最可能的正确答案。\n' +
      '只输出 JSON，格式：{"依据":"简要依据","答案":{"0":["A"]}}\n' +
      '键是题目编号，值是选项字母数组（多选给多个字母）；填空题给字符串。\n\n' +
      lines.join('\n');

    let answers = {};
    try {
      const raw = await askQwen('你是一名严谨的考试答题助手。只输出合法 JSON，不要输出其他内容。', prompt);
      const data = extractJson(raw) || {};
      answers = data['答案'] || data['answers'] || (typeof data === 'object' ? data : {}) || {};
      if (typeof answers !== 'object' || Array.isArray(answers)) answers = {};
    } catch (e) {
      log('调用本地 qwen 失败：' + e.message);
    }

    const letters = 'ABCDEFGHIJ';
    let filled = 0;
    for (let i = 0; i < pending.length; i++) {
      const g = pending[i];
      let ans = answers[String(i)] !== undefined ? answers[String(i)] : answers[i];
      const filledBefore = filled;
      if (g.type === 'text') {
        if (Array.isArray(ans)) ans = ans.join('');
        if (typeof ans === 'string' && ans.trim() && g.options[0].editable) {
          const val = JSON.stringify(ans.trim().slice(0, 300));
          const r = await this.evaluate(g._sid, g._frameId,
            `(function(){var el=(window.__brushEls&&window.__brushEls[${JSON.stringify(g.options[0].id)}])||document.querySelector('[data-brush-id="${g.options[0].id}"]');if(!el)return 'NO';try{el.focus()}catch(e){};el.innerText=${val};el.dispatchEvent(new InputEvent('input',{bubbles:true}));return 'OK';})()`);
          if (r === 'OK') filled++;
        } else if (typeof ans === 'string' && ans.trim()) {
          const val = JSON.stringify(ans.trim().slice(0, 300));
          const r = await this.evaluate(g._sid, g._frameId,
            `(function(){var id=${JSON.stringify(g.options[0].id)};` +
            `var el=(window.__brushEls&&window.__brushEls[id])||document.querySelector('[data-brush-id="'+id+'"]');` +
            `if(!el||!el.isConnected){el=document.querySelector('textarea[name^=answer]')||document.querySelector('[contenteditable="true"]');}` +
            `if(!el)return 'NO';try{el.focus()}catch(e){};` +
            `if(el.isContentEditable){el.innerText=${val};}else{el.value=${val};}` +
            `el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));return 'OK';})()`);
          if (r === 'OK') filled++;
        }
      } else {
        if (typeof ans === 'string') ans = ans.replace(/[,，\s]/g, '').toUpperCase().split('');
        if (!Array.isArray(ans)) ans = [];
        const chosen = [];
        for (const a of ans) {
          let idx = letters.indexOf(String(a).trim().toUpperCase());
          if (idx < 0 && /^\d+$/.test(String(a).trim())) idx = parseInt(a, 10) - 1;
          if (idx >= 0 && idx < g.options.length) chosen.push(g.options[idx]);
        }
        for (const o of chosen) {
          if (await this.click(g._sid, g._frameId, o.id)) filled++;
          await sleep(150);
        }
      }
      if (filled > filledBefore) {
        this.doneQuestions.add(g._key);
      } else {
        const n = (this.qAttempts.get(g._key) || 0) + 1;
        this.qAttempts.set(g._key, n);
        if (n >= 3) {
          this.doneQuestions.add(g._key);
          log('题目多次未作答，跳过：' + g.question.slice(0, 40));
        }
      }
    }
    log(`已填入 ${filled} 个选项/答案`);

    // 一个都没填进去时绝不能点保存：超星保存的是当前表单，会清空已存草稿
    if (filled === 0) {
      log('本轮没填进任何答案，先不保存（避免清空已保存的草稿）');
      return 'pending';
    }

    const saved = await this.clickSave(scans);
    if (saved) log('✅ 已点“暂时保存”（未提交）');
    else log('⚠️ 未找到“暂时保存/保存草稿”按钮，答案已填入但未保存');
    return true;
  }

  async clickSave(scans) {
    let best = null;
    let bestScore = -1;
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        const t = c.text;
        if (!t || FORBID_RE.test(t) || !SAVE_RE.test(t)) continue;
        let score = 0;
        if (t.includes('暂时保存')) score = 100;
        else if (t.includes('保存草稿')) score = 90;
        else if (t.includes('暂存')) score = 80;
        else if (t.includes('保存')) score = 50;
        if (score > bestScore) { bestScore = score; best = { sid: s.sid, frameId: s.frameId, id: c.id }; }
      }
    }
    if (best) return this.click(best.sid, best.frameId, best.id);
    return false;
  }

  // ---------- 视频 ----------
  async resumeVideos(scans) {
    for (const s of scans) {
      for (const v of s.ex.videos) {
        // 暂停就尝试续播；时长未知(NaN)说明播放器还没加载源，play() 会加载
        if (v.paused && !v.ended && v.visible !== false) {
          log('检测到视频暂停，自动继续播放');
          const r = await this.evaluate(s.sid, s.frameId, JS_PLAY(v.id));
          if (r === 'PLAYING' || r === 'PLAYING_MUTED') return true;
          if (typeof r === 'string' && r.indexOf('FAIL') === 0) {
            log('播放被拦截（' + r + '），查找“继续学习”类提示框');
            if (await this.clickContinuePrompt(scans)) return true;
          }
        }
      }
    }
    return false;
  }

  // 处理“长时间未操作，请继续学习”之类的弹窗
  async clickContinuePrompt(scans) {
    const popupText = scans.map((s) => (s.ex.popups || []).map((p) => p.text).join(' / ')).filter(Boolean).join(' / ');
    // 与提交相关的弹窗：只允许点“取消/关闭/返回”，绝不点确定
    if (/提交|交卷/.test(popupText)) {
      const safeRe = /取消|关闭|返回|暂不|不了/;
      for (const s of scans) {
        for (const c of s.ex.clickables) {
          if (c.text && safeRe.test(c.text) && !FORBID_RE.test(c.text)) {
            log('提交相关弹窗，点击安全按钮：' + c.text);
            if (await this.click(s.sid, s.frameId, c.id)) {
              await sleep(1500);
              return true;
            }
          }
        }
      }
      log('弹窗涉及提交，按规则不自动点击');
      return false;
    }
    const re = /继续学习|继续观看|继续播放|知道了|我知道了|确定|好的|关闭|继续$/;
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        if (!c.text || FORBID_RE.test(c.text)) continue;
        if (re.test(c.text)) {
          log('点击提示框按钮：' + c.text);
          if (await this.click(s.sid, s.frameId, c.id)) {
            await sleep(1500);
            return true;
          }
        }
      }
    }
    // 未知弹窗 → 让本地 qwen 协助选择
    const cands = [];
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        if (!c.text || c.text.length > 24) continue;
        cands.push({ sid: s.sid, frameId: s.frameId, id: c.id, text: c.text });
      }
    }
    const pick = await this.qwenPickButton(cands, popupText || ('页面：' + (scans[0] ? scans[0].ex.url : '')));
    if (pick && await this.click(pick.sid, pick.frameId, pick.id)) {
      await sleep(1500);
      return true;
    }
    return false;
  }

  // 用本地 qwen 从候选按钮中选一个（严格禁止提交类）
  async qwenPickButton(candidates, context) {
    if (Date.now() - this.lastQwenPopupTs < 15000) return null; // 限流
    const uniq = [];
    const seen = new Set();
    for (const c of candidates) {
      if (!c.text || c.text.length > 24) continue;
      if (FORBID_RE.test(c.text) || BAD_PICK_RE.test(c.text)) continue;
      if (seen.has(c.text)) continue;
      seen.add(c.text);
      uniq.push(c);
    }
    if (!uniq.length) return null;
    if (/提交|交卷/.test(context || '')) {
      const safe = uniq.find((c) => /取消|关闭|返回|暂不|不了/.test(c.text));
      if (safe) {
        log('提交相关弹窗，选择安全按钮：' + safe.text);
        return safe;
      }
      log('弹窗涉及提交，按规则不自动点击');
      return null;
    }
    this.lastQwenPopupTs = Date.now();
    const lines = uniq.slice(0, 40).map((c, i) => `[${i}] ${c.text}`);
    try {
      const raw = await askQwen(
        '你是一名网页操作助手。只输出合法 JSON，不要输出其他内容。',
        '在线课程页面出现了弹窗或异常状态。目标：让课程继续播放或进入下一节。绝对不能提交作业/考试。\n' +
        '页面上下文：' + String(context || '').slice(0, 500) + '\n' +
        '候选按钮：\n' + lines.join('\n') + '\n\n' +
        '如果弹窗与“提交/交卷”有关，或者没有合适按钮，返回 {"选择": null}。\n' +
        '否则返回 {"选择": 编号, "理由": "简短理由"}。',
        60000
      );
      const data = extractJson(raw) || {};
      const idx = parseInt(data['选择'], 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= uniq.length) return null;
      const pick = uniq[idx];
      if (FORBID_RE.test(pick.text)) return null; // 双保险
      log('qwen 弹窗决策：' + pick.text + '（' + String(data['理由'] || '').slice(0, 40) + '）');
      return pick;
    } catch (e) {
      log('qwen 弹窗决策失败：' + e.message);
      return null;
    }
  }

  // ---------- 翻页 ----------
  findNext(scans) {
    const out = [];
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        if (!c.text || FORBID_RE.test(c.text)) continue;
        if (BAD_PICK_RE.test(c.text)) continue;
        if (!NEXT_RE.test(c.text)) continue;
        out.push({ sid: s.sid, frameId: s.frameId, c, score: nextScore(c.text) + (/nextChapter/.test(c.cls || '') ? 30 : 0) });
      }
    }
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  async advance() {
    let scans = await this.scan();
    // 超星“当前章节还有任务点未完成”弹窗：按钮是淡出状态，直接按选择器点
    for (const s of scans) {
      const r = await this.evaluate(s.sid, s.frameId,
        `(function(){var a=document.querySelector('.popDiv a.nextChapter')||document.querySelector('a.nextChapter');if(!a)return 'NO';a.click();return 'OK';})()`);
      if (r === 'OK') {
        log('点击“任务点未完成”弹窗里的下一节');
        await sleep(3000);
        return true;
      }
    }
    let cands = this.findNext(scans);
    if (cands.length) {
      log('点击下一节/下一页：' + cands[0].c.text);
      if (await this.click(cands[0].sid, cands[0].frameId, cands[0].c.id)) {
        await sleep(3000);
        return true;
      }
    }

    // 滚到底部再找
    try {
      for (const s of scans) {
        await this.evaluate(s.sid, s.frameId, '(function(){window.scrollTo(0,document.body.scrollHeight);return 1;})()');
      }
      await sleep(1500);
    } catch (e) {}
    scans = await this.scan();
    cands = this.findNext(scans);
    if (cands.length) {
      log('滚动后找到：' + cands[0].c.text);
      if (await this.click(cands[0].sid, cands[0].frameId, cands[0].c.id)) {
        await sleep(3000);
        return true;
      }
    }

    // 特殊弹窗：让本地 qwen 协助选择按钮（有安全约束）
    for (const s of scans) {
      for (const p of (s.ex.popups || [])) {
        const btns = p.buttons.map((b) => ({ sid: s.sid, frameId: s.frameId, id: b.id, text: b.text }));
        const pick = await this.qwenPickButton(btns, '弹窗内容：' + p.text);
        if (pick && await this.click(pick.sid, pick.frameId, pick.id)) {
          await sleep(2500);
          return true;
        }
      }
    }
    // 与提交相关的弹窗，跳过自动决策
    if (scans.some((s) => (s.ex.popups || []).some((p) => /提交|交卷/.test(p.text)))) {
      log('检测到与提交相关的弹窗，跳过自动决策');
      return false;
    }

    // 问本地 qwen 从候选里挑
    const all = [];
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        if (c.text && !FORBID_RE.test(c.text) && !BAD_PICK_RE.test(c.text)) all.push({ sid: s.sid, frameId: s.frameId, c });
      }
    }
    if (all.length) {
      const lines = all.slice(0, 60).map((x, i) => `[${i}] ${x.c.text}`);
      try {
        const raw = await askQwen(
          '你是一名网页操作助手。只输出合法 JSON。',
          '当前视频已播完，需要点击按钮进入下一节继续学习。从下面的可点击元素中选出最合适的一个。\n' +
          '只输出 JSON：{"选择": 编号}\n\n' + lines.join('\n'),
          90000
        );
        const data = extractJson(raw) || {};
        const idx = parseInt(data['选择'] !== undefined ? data['选择'] : data.index, 10);
        if (idx >= 0 && idx < all.length) {
          log('qwen 选择：' + all[idx].c.text);
          if (await this.click(all[idx].sid, all[idx].frameId, all[idx].c.id)) {
            await sleep(3000);
            return true;
          }
        }
      } catch (e) {
        log('qwen 翻页决策失败：' + e.message);
      }
    }
    return false;
  }

  async tryStart(scans) {
    const startRe = /开始学习|继续学习|开始播放|继续观看|开始观看|播放|返回课程|返回目录|返回学习|下一节|下一课|下一题|继续|开始答题|开始测验|进入答题/;
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        if (startRe.test(c.text) && !FORBID_RE.test(c.text)) {
          log('点击开始/继续：' + c.text);
          if (await this.click(s.sid, s.frameId, c.id)) { await sleep(3000); return true; }
        }
      }
    }
    return false;
  }

  // ---------- 主循环 ----------
  async run() {
    log('🚀 开始监测课程页面……（Ctrl+C 停止）');
    let lastIdleLog = 0;
    while (!this.stopped) {
      try {
        let scans = await this.scan();

        // 1) 视频播完
        let finished = [];
        for (const s of scans) {
          for (const v of s.ex.videos) {
            if (v.visible === false) continue; // 隐藏的旧视频（页面已切到下一任务）不算
            if (v.ended || (v.dur > 0 && v.cur >= v.dur - END_MARGIN)) finished.push(v);
          }
        }
        if (finished.length) {
          const key = finished.map((v) => v.src).join(',') + '|' + (scans[0] ? scans[0].ex.url : '');
          const now = Date.now();
          if (this.lastAdvanceKey === key && now - this.lastAdvanceTs < 25000) {
            // 同一段视频刚翻过页：可能正在加载下一个任务点（如测验），先等它加载
            await sleep(2000);
            continue;
          }
          log('🎬 视频已播完，处理题目并翻页……');
          // 视频下方可能挂着 work 测验模块：先等它加载出来并答题
          let quizDone = false;
          let pendingQuiz = false;
          let hasWork = false;
          let waited = 0;
          while (waited < 25000) {
            await sleep(1500);
            waited += 1500;
            const s2 = await this.scan();
            if (s2.some((s) => (s.ex.workFrames || 0) > 0)) hasWork = true;
            const hq2 = await this.handleQuiz(s2);
            if (hq2 === true) { quizDone = true; break; }
            if (hq2 === 'pending') { pendingQuiz = true; break; }
            if (!hasWork && waited >= 4500) break; // 页面没有测验模块，不用一直等
          }
          if (pendingQuiz) {
            // 有题但没填进去：不保存也不翻页，下一轮重试
            await sleep(2000);
            continue;
          }
          if (quizDone) {
            log('题目已处理，继续下一节');
            await sleep(1200);
            await this.advance();
            this.lastAdvanceKey = key;
            this.lastAdvanceTs = Date.now();
            await sleep(1500);
            continue;
          }
          const ok = await this.advance();
          this.lastAdvanceKey = key;
          this.lastAdvanceTs = Date.now();
          if (!ok) {
            this.advanceFails++;
            log(`翻页失败（第 ${this.advanceFails} 次）`);
            if (this.advanceFails >= MAX_ADVANCE_FAILS) {
              log(`连续失败，长休息 ${LONG_REST_MS / 1000} 秒`);
              await sleep(LONG_REST_MS);
              this.advanceFails = 0;
            }
          } else {
            this.advanceFails = 0;
          }
          await sleep(2000);
          continue;
        }

        // 2) 题目
        const hq = await this.handleQuiz(scans);
        if (hq === true) {
          await sleep(1000);
          scans = await this.scan();
        } else if (hq === 'pending') {
          await sleep(2000);
          continue;
        }

        // 3) 暂停 → 继续播放
        if (await this.resumeVideos(scans)) {
          await sleep(1000);
          continue;
        }

        // 4) 没有视频 → 尝试开始；若像答题页但没识别出题目，停下报警，避免跳过
        const hasVideo = scans.some((s) => s.ex.videos.length > 0);
        const groupsTotal = scans.reduce((n, s) => n + s.ex.groups.length, 0);
        const formCount = scans.reduce((n, s) => n + (s.ex.formCount || 0), 0);
        if (!hasVideo) {
          if (formCount > 0 && groupsTotal === 0) {
            if (Date.now() - lastIdleLog > 30000) {
              lastIdleLog = Date.now();
              const url = scans.length ? scans[0].ex.url : '';
              log('⚠️ 检测到疑似答题页面（有 ' + formCount + ' 个输入框但没识别出题目），已暂停操作避免跳过。页面：' + url.slice(0, 120));
            }
          } else if (!(await this.tryStart(scans))) {
            if (Date.now() - lastIdleLog > 30000) {
              lastIdleLog = Date.now();
              const url = scans.length ? scans[0].ex.url : '';
              log('未发现视频，等待中…… 当前页面：' + url.slice(0, 120));
            }
          }
        }

        await sleep(POLL_MS);
      } catch (e) {
        log('主循环异常：' + (e && e.stack ? e.stack : e));
        await sleep(POLL_MS);
      }
    }
    log('监测结束');
  }
}

// ============================ 命令 ============================
async function connect(cdpUrl, launchPort) {
  let wsUrl;
  if (cdpUrl) {
    const u = new URL(cdpUrl);
    const port = u.port || '9222';
    wsUrl = await waitForCdp(port, 5000);
  } else {
    launchBrowser(launchPort, PROFILE_DIR);
    wsUrl = await waitForCdp(launchPort);
  }
  const cdp = new CDP(wsUrl);
  await cdp.connect();
  return cdp;
}

// 自动附加跨域 iframe（OOPIF），让视频/题目藏在别的域 iframe 里也能被监测到
async function enableAutoAttach(cdp, sid, sessions) {
  cdp.on('Target.attachedToTarget', (p) => {
    if (!p || !p.targetInfo || p.targetInfo.type !== 'iframe') return;
    sessions.add(p.sessionId);
    cdp.send('Page.enable', {}, p.sessionId).catch(() => {});
    cdp.send('Runtime.enable', {}, p.sessionId).catch(() => {});
  });
  cdp.on('Target.detachedFromTarget', (p) => {
    if (p && p.sessionId) sessions.delete(p.sessionId);
  });
  const params = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
  try {
    await cdp.send('Target.setAutoAttach', Object.assign({ filter: [{ type: 'iframe' }] }, params), sid);
  } catch (e) {
    try { await cdp.send('Target.setAutoAttach', params, sid); } catch (e2) {}
  }
}

// 自动处理页面弹窗（超星翻页常弹“确定”）
function enableDialogAutoAccept(cdp, sid) {
  cdp.on('Page.javascriptDialogOpening', (p, dialogSid) => {
    log('页面弹窗：' + String((p && p.message) || '').slice(0, 60) + ' → 自动点“确定”');
    cdp.send('Page.handleJavaScriptDialog', { accept: true }, dialogSid || sid).catch(() => {});
  });
}

async function cmdRun(args) {
  const port = args.port || DEFAULT_PORT;
  pickPage.match = args.match || null;
  pickPage.noPrompt = !!args.noPrompt;
  const cdp = await connect(args.cdp, port);

  if (args.url) {
    const target = await pickPage(cdp, false);
    const sid0 = await attach(cdp, target);
    enableDialogAutoAccept(cdp, sid0);
    const sessions = new Set();
    await enableAutoAttach(cdp, sid0, sessions);
    log('打开页面：' + args.url);
    await cdp.send('Page.navigate', { url: args.url }, sid0);
    await sleep(3500);
    log('监测页面：' + args.url);
    const bot = new Bot(cdp, sid0, sessions);
    process.on('SIGINT', () => { bot.stopped = true; });
    await bot.run();
    process.exit(0);
  }

  if (!args.cdp) {
    console.log('\n浏览器已打开。请在这个浏览器窗口中：');
    console.log('  1) 登录企业微信 / 课程网站');
    console.log('  2) 打开要刷的课程页面');
    await question('\n完成后按回车开始自动监测…… ');
  }

  const target = await pickPage(cdp, true);
  log('监测页面：' + target.url);
  const sid = await attach(cdp, target);
  enableDialogAutoAccept(cdp, sid);
  const sessions = new Set();
  await enableAutoAttach(cdp, sid, sessions);

  const bot = new Bot(cdp, sid, sessions);
  process.on('SIGINT', () => { bot.stopped = true; });
  await bot.run();

  try { await cdp.send('Page.close', {}, sid); } catch (e) {}
  process.exit(0);
}

async function cmdScan(args) {
  const port = args.port || DEFAULT_PORT;
  pickPage.match = args.match || null;
  pickPage.noPrompt = !!args.noPrompt;
  const cdp = await connect(args.cdp, port);
  if (!args.cdp) {
    console.log('\n浏览器已打开，请进入课程页面，然后按回车扫描……');
    await question('按回车开始扫描…… ');
  }
  const pages = await getPages(cdp);
  const target = await pickPage(cdp, true);
  log('扫描页面：' + target.url);
  const sid = await attach(cdp, target);
  enableDialogAutoAccept(cdp, sid);
  const sessions = new Set();
  await enableAutoAttach(cdp, sid, sessions);
  await sleep(800); // 给跨域 iframe 一点附加时间

  const out = [];
  let idx = 0;
  for (const s of [sid, ...sessions]) {
    let frames = [];
    try { frames = await getFrames(cdp, s); } catch (e) { continue; }
    for (const fr of frames) {
      const bot = new Bot(cdp, s);
      const ex = await bot.evaluate(s, fr.id, JS_EXTRACT);
      out.push({ frameIndex: idx++, frameId: fr.id, url: fr.url, result: ex });
    }
  }
  const file = path.join(LOG_DIR, 'scan_' + Date.now() + '.json');
  fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
  console.log('\n✅ 扫描完成：' + file);
  for (const o of out) {
    if (!o.result) { console.log(`frame ${o.frameIndex}: 无法访问`); continue; }
    const r = o.result;
    console.log(`\n--- frame ${o.frameIndex} ---`);
    console.log('URL:', (r.url || '').slice(0, 150));
    console.log('视频:', r.videos.length, ' 题目组:', r.groups.length, ' 可点击:', r.clickables.length);
    r.groups.slice(0, 10).forEach((g) =>
      console.log('  题目:', g.question.slice(0, 80), '| 选项:', g.options.map((x) => x.text.slice(0, 30))));
  }
  process.exit(0);
}

async function cmdMenu() {
  console.log('========================================');
  console.log('   企业微信课程自动刷课机器人');
  console.log('========================================');
  console.log('');
  console.log('  1. 普通模式（推荐，第一次需登录）');
  console.log('  2. 连接已调试浏览器（--cdp）');
  console.log('');
  const ans = String(await question('请选择 [1/2，默认 1]: ')).trim();
  if (ans === '2') {
    await cmdRun({ _: [], cdp: 'http://127.0.0.1:9222' });
  } else {
    await cmdRun({ _: [] });
  }
  await question('\n程序已结束，按回车关闭窗口…… ');
}

async function cmdAsk(args) {
  const q = args._.join(' ') || '你好';
  const t0 = Date.now();
  const ans = await askQwen('你是一个测试助手。', q);
  console.log(ans);
  console.log(`\n(耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cdp') args.cdp = argv[++i];
    else if (a === '--port') args.port = parseInt(argv[++i], 10);
    else if (a === '--url') args.url = argv[++i];
    else if (a === '--match') args.match = argv[++i];
    else if (a === '--no-prompt') args.noPrompt = true;
    else args._.push(a);
  }
  return args;
}

(async () => {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0] || 'run';
  try {
    if (cmd === 'scan') await cmdScan(args);
    else if (cmd === 'ask') await cmdAsk(args);
    else if (cmd === 'menu') await cmdMenu();
    else await cmdRun(args);
  } catch (e) {
    console.error('❌ ' + (e && e.message ? e.message : e));
    process.exit(1);
  }
})();
