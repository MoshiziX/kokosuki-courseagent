'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { log, sleep } = require('./util');
const { CDP, httpJson } = require('./cdp');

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

// 页面优先级：学习页 > 普通页 > 门户/首页
function pageScore(url) {
  const u = String(url || '');
  let s = 0;
  if (/studentstudy/i.test(u)) s += 100;
  if (/mycourse|course|study|learn|mooc|lesson/i.test(u)) s += 40;
  if (/\/mh-|portal|home|index\b|base\b/i.test(u)) s -= 30;
  return s;
}

function bestPage(web, fallback) {
  if (!web.length) return fallback;
  const sorted = web.slice().sort((a, b) => pageScore(b.url) - pageScore(a.url));
  return sorted[0];
}

async function pickPage(cdp, interactive) {
  let pages = await getPages(cdp);
  if (pages.length === 0) throw new Error('没有找到页面');
  if (pickPage.match) {
    const hit = pages.find((p) => (p.url || '').includes(pickPage.match));
    if (hit) return hit;
    log('未找到包含「' + pickPage.match + '」的页面，将自动选择学习页');
  }
  if (pages.length === 1) return pages[0];
  const web = pages.filter((p) => /^https?:/.test(p.url || ''));
  if (web.length === 1) return web[0];
  if (pickPage.noPrompt) return bestPage(web, pages[0]);
  if (!interactive) return bestPage(web, pages[0]);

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


module.exports = {
  findBrowserExe, launchBrowser, waitForCdp, getPages, pickPage, attach,
  getFrames, question, enableAutoAttach, enableDialogAutoAccept,
};
