'use strict';
const fs = require('fs');
const path = require('path');

const BASE_DIR = process.env.COURSEAGENT_DIR || process.cwd();
const LOG_DIR = path.join(BASE_DIR, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function log(...args) {
  const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${args.join(' ')}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(LOG_DIR, 'bot.log'), line + '\n', 'utf8');
  } catch (_) {}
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


module.exports = { BASE_DIR, LOG_DIR, sleep, log, extractJson };
