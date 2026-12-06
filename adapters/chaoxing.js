'use strict';
// 超星 / 泛雅（smartcourse、mooc2、ananas）适配
const extractExtra = "  // ---- 超星/泛雅 章节测验：题目 div.TiMu，选项 a.after，答案存隐藏 input ----\n  var timus = document.querySelectorAll('.TiMu');\n  if (timus.length) {\n    Array.prototype.forEach.call(timus, function (box) {\n      var full = clean(box.innerText);\n      var opts = [];\n      var seenOpt = {};\n      Array.prototype.forEach.call(box.querySelectorAll('a.after'), function (a) {\n        if (!isVisible(a)) return;\n        var t = pickText(a);\n        if (!t || seenOpt[t]) return;\n        seenOpt[t] = 1;\n        opts.push({ id: assign(a), text: t, checked: false });\n      });\n      if (opts.length >= 2) {\n        var question = full;\n        opts.forEach(function (o) { if (o.text.length >= 2) question = question.split(o.text).join(''); });\n        question = clean(question);\n        groups.push({\n          qid: 'q' + groups.length,\n          question: question.slice(0, 800),\n          type: /多选/.test(full) ? 'multi' : 'single',\n          options: opts\n        });\n      } else {\n        // 简答题：优先富文本编辑器，其次 textarea\n        var ce = box.querySelector('[contenteditable=\"true\"]');\n        var ta = box.querySelector('textarea[name^=answer]');\n        var el = (ce && isVisible(ce)) ? ce : ta;\n        if (el) {\n          groups.push({\n            qid: 'q' + groups.length,\n            question: full.slice(0, 800),\n            type: 'text',\n            options: [{ id: assign(el), text: '', placeholder: '', editable: !!el.isContentEditable }]\n          });\n        }\n      }\n    });\n  }\n\n\n  Array.prototype.forEach.call(document.querySelectorAll('iframe'), function (f) {\n    if (/ananas\\/modules\\/work|api\\/work/.test(f.src || '')) workFrames++;\n  });\n\n  // 可见输入框数量（用于识别“疑似答题页”）\n";

module.exports = {
  id: 'chaoxing',
  name: '超星/泛雅',
  match(url) { return /chaoxing|smartcourse|mooc1|mooc2|ananas|fanya/i.test(url || ''); },
  popupNextSelector: '.popDiv a.nextChapter',
  extractExtra,
};
