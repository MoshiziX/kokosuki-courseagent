'use strict';
// 通用兜底适配：只依赖核心的启发式规则
module.exports = {
  id: 'generic',
  name: '通用',
  match() { return true; },
  popupNextSelector: null,
  extractExtra: '',
};
