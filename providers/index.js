'use strict';
async function ask(cfg, system, user, timeout = 180000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
  try {
    if ((cfg.provider || 'ollama') === 'openai') {
      const base = String(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) headers['Authorization'] = 'Bearer ' + cfg.apiKey;
      const res = await fetch(base + '/chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: cfg.model, temperature: 0.2, messages }),
        signal: ctrl.signal,
      });
      const j = await res.json();
      if (j.error) throw new Error(j.error.message || '模型接口错误');
      return (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '';
    }
    // 默认：本地 Ollama
    const body = {
      model: cfg.model,
      stream: false,
      options: { temperature: 0.2, num_ctx: 8192 },
      messages,
    };
    // 默认关闭“思考”，速度快很多；设 cfg.think=1 或 config.think=true 可开启
    body.think = cfg.think;
    const res = await fetch((cfg.ollamaUrl || 'http://127.0.0.1:11434') + '/api/chat', {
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


function createModel(cfg) {
  const conf = Object.assign({ provider: 'ollama', model: 'qwen3.5:9b', think: false, answer: true }, cfg || {});
  return {
    conf,
    ask: (system, user, timeout) => ask(conf, system, user, timeout),
  };
}
module.exports = { createModel, ask };
