'use strict';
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


module.exports = {
  POLL_MS, END_MARGIN, MAX_ADVANCE_FAILS, LONG_REST_MS,
  NEXT_RE, NEXT_SCORE, BAD_PICK_RE, nextScore, SAVE_RE, FORBID_RE,
};
