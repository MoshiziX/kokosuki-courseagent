#!/usr/bin/env node
/**
 * KoKoSuKi CourseAgent — 命令行入口
 * 核心逻辑在 core/，平台适配在 adapters/，模型接口在 providers/
 *
 * 用法：
 *   node brush_bot.js run                 # 启动浏览器并刷课（首次需登录）
 *   node brush_bot.js run --cdp http://127.0.0.1:9222
 *   node brush_bot.js scan                # 扫描页面结构，输出 logs/scan_*.json
 *   node brush_bot.js ask "你好"          # 测试模型
 *   node brush_bot.js menu                # 交互菜单
 */
'use strict';

const fs = require('fs');
const path = require('path');

const APP_DIR = __dirname;
const CONFIG_PATH = path.join(APP_DIR, 'config.json');
const CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch (e) { return {}; }
})();

const PROVIDER = process.env.PROVIDER || CONFIG.provider || 'ollama';
const DEFAULT_PORT = parseInt(process.env.PORT || CONFIG.port || 9222, 10);
const MODEL = process.env.OLLAMA_MODEL || CONFIG.model || 'qwen3.5:9b';

const { log, sleep } = require('./core/util');
const { CDP } = require('./core/cdp');
const {
  launchBrowser, waitForCdp, getPages, pickPage, attach, getFrames,
  question, enableAutoAttach, enableDialogAutoAccept,
} = require('./core/browser');
const { buildExtractJs } = require('./core/extract');
const { Bot } = require('./core/agent');
const { pickAdapter, byId } = require('./adapters');
const { createModel } = require('./providers');

const model = createModel({
  provider: PROVIDER,
  ollamaUrl: process.env.OLLAMA_URL || CONFIG.ollamaUrl,
  baseUrl: CONFIG.baseUrl,
  apiKey: CONFIG.apiKey,
  model: MODEL,
  think: process.env.QWEN_THINK === '1' || CONFIG.think === true,
  answer: !(CONFIG.answer === false || process.env.ANSWER === '0' || process.argv.includes('--no-answer')),
});

function chooseAdapter(args, url) {
  const id = args.adapter || CONFIG.adapter;
  if (id) {
    const a = byId(id);
    if (a) return a;
    log('未知适配器：' + id + '，改用自动识别');
  }
  return pickAdapter(url);
}

async function connect(cdpUrl, launchPort) {
  const port = launchPort || DEFAULT_PORT;
  let wsUrl;
  if (cdpUrl) {
    const u = new URL(cdpUrl);
    wsUrl = await waitForCdp(u.port || String(port), 5000);
  } else {
    launchBrowser(port, path.join(APP_DIR, process.env.PROFILE_DIR || 'browser_profile'));
    wsUrl = await waitForCdp(port);
  }
  const cdp = new CDP(wsUrl);
  await cdp.connect();
  return cdp;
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
    const adapter = chooseAdapter(args, args.url);
    log('平台适配：' + adapter.name);
    const bot = new Bot(cdp, sid0, sessions, adapter, model);
    process.on('SIGINT', () => { bot.stopped = true; });
    await bot.run();
    process.exit(0);
  }

  if (!args.cdp && !args.noPrompt) {
    console.log('\n浏览器已打开。请在这个浏览器窗口中：');
    console.log('  1) 登录网课平台');
    console.log('  2) 打开要刷的课程页面');
    await question('\n完成后按回车开始自动监测…… ');
  }

  const target = await pickPage(cdp, true);
  log('监测页面：' + target.url);
  const sid = await attach(cdp, target);
  enableDialogAutoAccept(cdp, sid);
  const sessions = new Set();
  await enableAutoAttach(cdp, sid, sessions);
  const adapter = chooseAdapter(args, target.url);
  log('平台适配：' + adapter.name);

  const bot = new Bot(cdp, sid, sessions, adapter, model);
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

  if (!args.cdp && !args.noPrompt) {
    console.log('\n浏览器已打开，请进入课程页面，然后按回车扫描……');
    await question('按回车开始扫描…… ');
  }

  const target = await pickPage(cdp, true);
  log('扫描页面：' + target.url);
  const sid = await attach(cdp, target);
  enableDialogAutoAccept(cdp, sid);
  const sessions = new Set();
  await enableAutoAttach(cdp, sid, sessions);
  await sleep(800);

  const adapter = chooseAdapter(args, target.url);
  log('平台适配：' + adapter.name);
  const extractJs = buildExtractJs(adapter);
  const bot = new Bot(cdp, sid, sessions, adapter, model);

  const out = [];
  let idx = 0;
  for (const s of [sid, ...sessions]) {
    let frames = [];
    try { frames = await getFrames(cdp, s); } catch (e) { continue; }
    for (const fr of frames) {
      const ex = await bot.evaluate(s, fr.id, extractJs);
      out.push({ frameIndex: idx++, frameId: fr.id, url: fr.url, result: ex });
    }
  }

  const file = path.join(APP_DIR, 'logs', 'scan_' + Date.now() + '.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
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
  const ans = await model.ask('你是一个测试助手。', q);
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
    else if (a === '--adapter') args.adapter = argv[++i];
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
