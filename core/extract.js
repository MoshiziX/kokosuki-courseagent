'use strict';
// ============================ 页面提取 JS ============================
// 在隔离世界中执行；元素引用挂在 window.__brushEls 上，支持 Shadow DOM。
const COMMON = String.raw`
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

  var groups = [];
  if (!document.querySelector('.TiMu')) {
  var byName = {};
  inputs.forEach(function (inp) {
    if (inp.type === 'text' || inp.tagName === 'TEXTAREA') return;
    var name = inp.name || ('__n' + Math.round(inp.getBoundingClientRect().top));
    (byName[name] = byName[name] || []).push(inp);
  });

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

  }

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

  var workFrames = 0;
  /*__EXTRA__*/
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


function buildExtractJs(adapter) {
  return COMMON.replace('/*__EXTRA__*/', (adapter && adapter.extractExtra) || '');
}
module.exports = { buildExtractJs, JS_CLICK, JS_PLAY };
