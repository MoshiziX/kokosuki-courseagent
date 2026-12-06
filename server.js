'use strict';
/**
 * KoKoSuKi CourseAgent 本地控制台
 * - 提供网页 UI（ui.html）
 * - 管理 config.json
 * - 启动/停止 brush_bot.js 子进程，并把日志实时推送到网页
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const APP_DIR = __dirname;
const CONFIG_PATH = path.join(APP_DIR, 'config.json');
const UI_PATH = path.join(APP_DIR, 'ui.html');
const PORT = 8788;

let agent = null; // { proc, startedAt }
const logs = [];
const MAX_LOGS = 3000;
const clients = new Set();

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}
function pushLog(line) {
  logs.push(line);
  if (logs.length > MAX_LOGS) logs.shift();
  const data = 'data: ' + JSON.stringify(line) + '\n\n';
  for (const res of clients) {
    try { res.write(data); } catch (e) {}
  }
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = '';
    req.on('data', (c) => (d += c));
    req.on('end', () => {
      try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function findBrowser() {
  const list = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  return list.find((p) => fs.existsSync(p)) || null;
}

function openBrowser(port) {
  const exe = findBrowser();
  if (!exe) return { ok: false, error: '未找到 Edge/Chrome' };
  const args = [
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=*',
    '--user-data-dir=' + path.join(APP_DIR, 'browser_profile'),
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
  const p = spawn(exe, args, { detached: true, stdio: 'ignore' });
  p.unref();
  pushLog('[系统] 已打开专用浏览器，端口 ' + port);
  return { ok: true };
}

function startProcess(args, tag) {
  if (agent) return false;
  const proc = spawn(process.execPath, [path.join(APP_DIR, 'brush_bot.js'), ...args], {
    cwd: APP_DIR,
    windowsHide: true,
  });
  agent = { proc, startedAt: Date.now(), tag };
  pushLog('[系统] 启动：' + tag);
  proc.stdout.on('data', (d) => {
    String(d).split(/\r?\n/).filter(Boolean).forEach((l) => pushLog(l));
  });
  proc.stderr.on('data', (d) => {
    String(d).split(/\r?\n/).filter(Boolean).forEach((l) => pushLog('[错误] ' + l));
  });
  proc.on('exit', (code) => {
    pushLog('[系统] 进程结束，退出码 ' + code);
    agent = null;
  });
  return true;
}

function stopProcess() {
  if (!agent) return false;
  const pid = agent.proc.pid;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      agent.proc.kill('SIGTERM');
    }
  } catch (e) {}
  agent = null;
  return true;
}

async function testModel(cfg) {
  const t0 = Date.now();
  try {
    if ((cfg.provider || 'ollama') === 'openai') {
      const base = String(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 32,
          messages: [{ role: 'user', content: '回复两个字母：OK' }],
        }),
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message || '接口错误');
      const reply = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
      return { ok: true, reply: reply.trim(), ms: Date.now() - t0 };
    }
    const res = await fetch(String(cfg.ollamaUrl || 'http://127.0.0.1:11434') + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        stream: false,
        think: false,
        messages: [{ role: 'user', content: '回复两个字母：OK' }],
      }),
    });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message || 'Ollama 错误');
    const reply = (j.message && j.message.content) || '';
    return { ok: true, reply: reply.trim(), ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: e.message, ms: Date.now() - t0 };
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/ui.html')) {
      const html = fs.readFileSync(UI_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return json(res, 200, loadConfig());
    }
    if (req.method === 'POST' && url.pathname === '/api/config') {
      const body = await readBody(req);
      saveConfig(body);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/test') {
      const body = await readBody(req);
      return json(res, 200, await testModel(body));
    }
    if (req.method === 'POST' && url.pathname === '/api/openbrowser') {
      const cfg = loadConfig();
      return json(res, 200, openBrowser(cfg.port || 9222));
    }
    if (req.method === 'POST' && url.pathname === '/api/start') {
      if (agent) return json(res, 409, { ok: false, error: '已在运行中' });
      const body = await readBody(req);
      const cfg = loadConfig();
      const args = ['run', '--cdp', 'http://127.0.0.1:' + (cfg.port || 9222), '--no-prompt'];
      if (body.match) args.push('--match', body.match);
      const ok = startProcess(args, '开始监测');
      return json(res, ok ? 200 : 409, { ok });
    }
    if (req.method === 'POST' && url.pathname === '/api/scan') {
      if (agent) return json(res, 409, { ok: false, error: '已在运行中' });
      const body = await readBody(req);
      const cfg = loadConfig();
      const args = ['scan', '--cdp', 'http://127.0.0.1:' + (cfg.port || 9222), '--no-prompt'];
      if (body.match) args.push('--match', body.match);
      const ok = startProcess(args, '扫描页面');
      return json(res, ok ? 200 : 409, { ok });
    }
    if (req.method === 'POST' && url.pathname === '/api/stop') {
      return json(res, 200, { ok: stopProcess() });
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return json(res, 200, {
        running: !!agent,
        startedAt: agent ? agent.startedAt : null,
        tag: agent ? agent.tag : null,
      });
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      return json(res, 200, { logs });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/assets/')) {
      const file = path.normalize(path.join(APP_DIR, url.pathname));
      if (!file.startsWith(path.join(APP_DIR, 'assets'))) return json(res, 404, { ok: false });
      const ext = path.extname(file).toLowerCase();
      const mime = { '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.webp': 'image/webp' }[ext] || 'application/octet-stream';
      try {
        const buf = fs.readFileSync(file);
        res.writeHead(200, { 'Content-Type': mime });
        res.end(buf);
      } catch (e) {
        json(res, 404, { ok: false });
      }
      return;
    }
    json(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    json(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('KoKoSuKi CourseAgent 控制台已启动：http://127.0.0.1:' + PORT);
  console.log('按 Ctrl+C 退出');
});
