'use strict';
const { sleep, log, extractJson } = require('./util');
const {
  POLL_MS, END_MARGIN, MAX_ADVANCE_FAILS, LONG_REST_MS,
  NEXT_RE, BAD_PICK_RE, nextScore, SAVE_RE, FORBID_RE,
} = require('./safety');
const { JS_CLICK, JS_PLAY, buildExtractJs } = require('./extract');
const { getFrames } = require('./browser');

function questionKey(g) {
  return require('crypto').createHash('sha1')
    .update(String(g.question || '').replace(/\s+/g, ' ').trim())
    .digest('hex');
}

// ============================ 机器人 ============================
class Bot {
  constructor(cdp, sid, extraSessions, adapter, model) {
    this.cdp = cdp;
    this.sid = sid;
    this.extraSessions = extraSessions || new Set();
    this.adapter = adapter || { extractExtra: '', popupNextSelector: null };
    this.model = model;
    this.extractJs = buildExtractJs(this.adapter);
    this.contexts = new Map();
    this.doneQuestions = new Set();
    this.qAttempts = new Map();
    this.advanceFails = 0;
    this.lastAdvanceKey = '';
    this.lastAdvanceTs = 0;
    this.lastQwenPopupTs = 0;
    this.hintedIdle = false;
    this.answerEnabled = !(model && model.conf && model.conf.answer === false);
    this.loggedSkipQuiz = false;
    this.lastRecoverTs = Date.now();
    this.lastReloadTs = Date.now();
    this.lastQuizEntryTs = 0;
    this.lastVideoTs = Date.now();
    this.modelDownHinted = false;
    this.modelErrorAt = 0;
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
          const ex = await this.evaluate(sid, fr.id, this.extractJs);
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
        const key = questionKey(g);
        if (this.doneQuestions.has(key) || pendingKeys.has(key)) continue;
        if (g.answered) { this.doneQuestions.add(key); continue; }
        pendingKeys.add(key);
        pending.push(Object.assign({ _key: key, _sid: s.sid, _frameId: s.frameId }, g));
      }
    }
    if (!pending.length) return false;

    if (this.modelErrorAt && Date.now() - this.modelErrorAt < 30000) return 'pending';

    if (!this.answerEnabled) {
      if (!this.loggedSkipQuiz) {
        this.loggedSkipQuiz = true;
        log('只刷课模式：跳过 ' + pending.length + ' 道题（未作答、未提交）');
      }
      for (const g of pending) this.doneQuestions.add(g._key);
      return false;
    }

    log(`检测到 ${pending.length} 道题，调用本地 qwen 作答……`);

    const lines = [];
    pending.forEach((g, i) => {
      lines.push(`[${i}] 题目：${g.question}`);
      if (g.type === 'text') {
        const isBlank = /空，共/.test(g.question);
        lines.push(isBlank ? '     填空（只填本空的答案，不要包含其他空）' : `     填空（占位提示：${g.options[0].placeholder || ''}）`);
      } else {
        const letters = 'ABCDEFGHIJ';
        g.options.forEach((o, j) => lines.push(`     ${letters[j]}. ${o.text}`));
        lines.push('     题型：' + (g.type === 'multi' ? '多选' : '单选'));
      }
      lines.push('');
    });

    const prompt =
      '下面是一门在线课程中的测验题。请给出你认为最可能的正确答案。\n' +
      '必须为每一道题都给出答案，不能省略任何一题；简答题的答案必须是字符串。\n' +
      '只输出 JSON，格式：{"依据":"简要依据","答案":{"0":["A"],"8":"简答题答案文本"}}\n' +
      '键是题目编号，值是选项字母数组（多选给多个字母）；填空题/简答题给字符串。\n\n' +
      lines.join('\n');

    let answers = {};
    try {
      const raw = await this.model.ask('你是一名严谨的考试答题助手。只输出合法 JSON，不要输出其他内容。', prompt);
      const data = extractJson(raw) || {};
      answers = data['答案'] || data['answers'] || (typeof data === 'object' ? data : {}) || {};
      if (typeof answers !== 'object' || Array.isArray(answers)) answers = {};
    } catch (e) {
      this.noteModelError(e, '调用本地 qwen 失败');
    }

    // 模型有时会漏答（尤其简答题），对缺失的题单独补问
    const missing = [];
    for (let i = 0; i < pending.length; i++) {
      const a = answers[String(i)] !== undefined ? answers[String(i)] : answers[i];
      const empty = a === undefined || a === null ||
        (typeof a === 'string' && !a.trim()) ||
        (Array.isArray(a) && a.length === 0);
      if (empty) missing.push(i);
    }
    if (missing.length && !(this.modelErrorAt && Date.now() - this.modelErrorAt < 5000)) {
      log('模型漏答 ' + missing.length + ' 题，单独补问……');
      for (const i of missing) {
        const g = pending[i];
        try {
          if (g.type === 'text') {
            const isBlank = /空，共/.test(g.question);
            const raw = await this.model.ask(
              '你是一名严谨的考试答题助手。直接输出答案正文，不要 JSON，不要解释。',
              '题目：' + g.question + '\n' + (isBlank ? '只输出这一空的答案，不要包含其他空。' : '请给出 100~200 字的参考答案。'),
              90000
            );
            const txt = String(raw || '').trim();
            if (txt) answers[String(i)] = txt;
          } else {
            const L = 'ABCDEFGHIJ';
            const opts = g.options.map((o, j) => L[j] + '. ' + o.text).join('\n');
            const raw = await this.model.ask(
              '你是一名考试答题助手。只输出选项字母，不要解释。',
              '题目：' + g.question + '\n' + opts + '\n' +
              (g.type === 'multi' ? '多选，输出多个字母，如 AB' : '单选，输出一个字母'),
              60000
            );
            const hits = String(raw || '').toUpperCase().match(/[A-J]/g) || [];
            if (hits.length) answers[String(i)] = g.type === 'multi' ? hits : [hits[0]];
          }
        } catch (e) {
          this.noteModelError(e, '补问失败');
        }
      }
    }

    // 模型生成期间页面可能刷新，重新扫描一次拿到最新元素
    const freshMap = new Map();
    try {
      const fresh = await this.scan();
      for (const s of fresh) {
        for (const g of s.ex.groups) freshMap.set(questionKey(g), { sid: s.sid, frameId: s.frameId, g });
      }
    } catch (e) {}

    const letters = 'ABCDEFGHIJ';
    let filled = 0;
    for (let i = 0; i < pending.length; i++) {
      const p = pending[i];
      const fresh = freshMap.get(p._key);
      if (!fresh) {
        // 页面元素已变化，找不到对应题目就跳过，避免点错位置
        const n = (this.qAttempts.get(p._key) || 0) + 1;
        this.qAttempts.set(p._key, n);
        if (n >= 3) {
          this.doneQuestions.add(p._key);
          log('题目定位失败，跳过：' + p.question.slice(0, 40));
        }
        continue;
      }
      const g = fresh.g;
      const sid = fresh.sid;
      const frameId = fresh.frameId;
      let ans = answers[String(i)] !== undefined ? answers[String(i)] : answers[i];
      const filledBefore = filled;
      if (g.type === 'text') {
        if (Array.isArray(ans)) ans = ans.join('');
        if (typeof ans === 'string' && ans.trim()) {
          const val = JSON.stringify(ans.trim().slice(0, 300));
          const r = await this.evaluate(sid, frameId,
            `(function(){var id=${JSON.stringify(g.options[0].id)};` +
            `var el=(window.__brushEls&&window.__brushEls[id])||document.querySelector('[data-brush-id="'+id+'"]');` +
            `if(!el)return 'NO';try{el.focus()}catch(e){};` +
            `if(el.isContentEditable){el.innerText=${val};}else{el.value=${val};}` +
            `el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));` +
            // 同步到同一题目的富文本编辑器（UEditor 按顺序对应每个空）
            `try{var box=el.closest?el.closest('.TiMu'):null;if(box){` +
            `var tas=Array.prototype.slice.call(box.querySelectorAll('textarea[name^=answer]'));` +
            `var idx=tas.indexOf(el);var ifs=Array.prototype.slice.call(box.querySelectorAll('iframe'));` +
            `var f=ifs[idx>=0?idx:0];var d=f&&f.contentDocument;` +
            `if(d&&d.body){d.body.innerHTML='<p>'+(String(${val}).replace(/&/g,'&amp;').replace(/</g,'&lt;'))+'</p>';` +
            `d.body.dispatchEvent(new Event('input',{bubbles:true}));}}}catch(e){}` +
            `return 'OK';})()`);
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
          if (await this.click(sid, frameId, o.id)) filled++;
          await sleep(150);
        }
      }
      if (filled > filledBefore) {
        this.doneQuestions.add(p._key);
      } else {
        const n = (this.qAttempts.get(p._key) || 0) + 1;
        this.qAttempts.set(p._key, n);
        if (n >= 3) {
          this.doneQuestions.add(p._key);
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
      const raw = await this.model.ask(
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
    // 平台弹窗：按适配器选择器直接点（超星“任务点未完成”弹窗按钮是淡出状态）
    if (this.adapter.popupNextSelector) {
      const sel = JSON.stringify(this.adapter.popupNextSelector);
      for (const s of scans) {
        const r = await this.evaluate(s.sid, s.frameId,
          `(function(){var a=document.querySelector(${sel})||document.querySelector('a.nextChapter');if(!a)return 'NO';a.click();return 'OK';})()`);
        if (r === 'OK') {
          log('点击弹窗里的下一节');
          await sleep(3000);
          return true;
        }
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
        if (!c.text || FORBID_RE.test(c.text) || BAD_PICK_RE.test(c.text)) continue;
        // 排除题目选项，避免把“对/错”当成翻页按钮
        if (/after|option|choice|answer|radio|checkbox/i.test(c.cls || '')) continue;
        if (c.tag === 'label') continue;
        all.push({ sid: s.sid, frameId: s.frameId, c });
      }
    }
    if (all.length) {
      const lines = all.slice(0, 60).map((x, i) => `[${i}] ${x.c.text}`);
      try {
        const raw = await this.model.ask(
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

  noteModelError(e, prefix) {
    this.modelErrorAt = Date.now();
    log((prefix || '模型调用失败') + '：' + e.message);
    if (/fetch failed|ECONNREFUSED|network|abort/i.test(String(e.message)) && !this.modelDownHinted) {
      this.modelDownHinted = true;
      log('提示：模型服务可能未启动，请确认 Ollama 正在运行（http://127.0.0.1:11434）');
    }
  }

  // 通用：点击“练习题/测验/测试”等入口，进入题目后再答题
  async tryQuizEntry(scans) {
    if (Date.now() - this.lastQuizEntryTs < 45000) return false;
    const re = /练习题|练习|习题|测验|测试|作业|单元测|开始答题|进入答题/;
    const cands = [];
    for (const s of scans) {
      for (const c of s.ex.clickables) {
        const t = c.text || '';
        if (!t || t.length > 12) continue;
        if (!re.test(t)) continue;
        if (FORBID_RE.test(t) || BAD_PICK_RE.test(t)) continue;
        if (/^[0-9]+\.[0-9]+/.test(t)) continue; // 目录里的章节项
        if (/poscatalog/i.test(c.cls || '')) continue;
        cands.push({ sid: s.sid, frameId: s.frameId, c });
      }
    }
    if (!cands.length) return false;
    const scoreOf = (c) => {
      let sc = 0;
      if (/c2|prev_list|spanText/i.test(c.cls || '')) sc += 10;
      if (c.text === '练习题' || c.text === '测验') sc += 5;
      return sc;
    };
    cands.sort((a, b) => scoreOf(b.c) - scoreOf(a.c));
    const pick = cands[0];
    this.lastQuizEntryTs = Date.now();
    log('发现练习题入口，点击进入：' + pick.c.text);
    if (!(await this.click(pick.sid, pick.frameId, pick.c.id))) return false;
    await sleep(3500);
    const s2 = await this.scan();
    if (s2.some((s) => s.ex.groups.length > 0)) {
      const hq = await this.handleQuiz(s2);
      if (hq === true) log('练习题已处理');
      return hq === 'pending' ? 'pending' : true;
    }
    return true;
  }

  async tryStart(scans) {
    const startRe = /开始学习|继续学习|开始播放|继续观看|开始观看|播放|下一节|下一课|下一题|继续|开始答题|开始测验|进入答题/;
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
    if (this.model && this.model.conf && this.model.conf.think) {
      log('提示：模型思考模式已开启，单次作答可能 1~3 分钟；如非必要建议关闭');
    }
    let lastIdleLog = 0;
    while (!this.stopped) {
      try {
        let scans = await this.scan();
        if (scans.some((s) => s.ex.videos.length > 0)) this.lastVideoTs = Date.now();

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
          let quizDone = false;
          if (this.answerEnabled) {
            // 视频下方可能挂着 work 测验模块：先等它加载出来并答题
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
          } else {
            // 只刷课模式：不碰题目，直接翻页
            log('只刷课模式：跳过题目，继续下一节');
            await sleep(1500);
          }
          if (this.answerEnabled && !quizDone) {
            const s3 = await this.scan();
            const qr = await this.tryQuizEntry(s3);
            if (qr === 'pending') { await sleep(2000); continue; }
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
          const playing = scans.some((s) => s.ex.videos.some((v) => !v.paused && !v.ended));
          if (!playing) {
            await sleep(800);
            await this.advance();
            await sleep(1500);
          }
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
          if (this.answerEnabled && formCount > 0 && groupsTotal === 0) {
            if (Date.now() - lastIdleLog > 30000) {
              lastIdleLog = Date.now();
              const url = scans.length ? scans[0].ex.url : '';
              log('⚠️ 检测到疑似答题页面（有 ' + formCount + ' 个输入框但没识别出题目），已暂停操作避免跳过。页面：' + url.slice(0, 120));
            }
          } else {
            let acted = false;
            if (Date.now() - this.lastVideoTs > 20000) {
              const qr = await this.tryQuizEntry(scans);
              if (qr === 'pending') { await sleep(3000); continue; }
              if (qr) acted = true;
            }
            if (!acted) acted = await this.tryStart(scans);
            if (!acted && Date.now() - lastIdleLog > 30000) {
              lastIdleLog = Date.now();
              const url = scans.length ? scans[0].ex.url : '';
              log('未发现视频，等待中…… 当前页面：' + url.slice(0, 120));
              if (!this.hintedIdle) {
                this.hintedIdle = true;
                log('提示：如果一直没反应，请确认浏览器当前标签是课程学习页（地址含 studentstudy），而不是首页/门户。');
              }
              // 无人值守自动恢复：先尝试下一节，长时间无效再刷新页面
              if (Date.now() - this.lastRecoverTs > 90000) {
                this.lastRecoverTs = Date.now();
                log('页面长时间无视频，尝试自动恢复……');
                if (await this.advance()) { await sleep(1500); continue; }
                if (Date.now() - this.lastReloadTs > 300000) {
                  this.lastReloadTs = Date.now();
                  log('自动恢复失败，刷新页面重试');
                  try { await this.cdp.send('Page.reload', {}, this.sid); } catch (e) {}
                  await sleep(6000);
                }
              }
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


module.exports = { Bot };
