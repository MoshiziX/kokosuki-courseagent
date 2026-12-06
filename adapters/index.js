'use strict';
const chaoxing = require('./chaoxing');
const generic = require('./generic');
const list = [chaoxing];

function pickAdapter(url) {
  return list.find((a) => a.match(url)) || generic;
}

function byId(id) {
  return list.concat([generic]).find((a) => a.id === id) || null;
}

module.exports = { pickAdapter, byId, list };
