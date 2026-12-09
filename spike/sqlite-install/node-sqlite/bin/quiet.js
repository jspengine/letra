#!/usr/bin/env node
// Suprime apenas o ExperimentalWarning do SQLite, de dentro do pacote.
const orig = process.emitWarning;
process.emitWarning = function (w, ...a) {
  const type = typeof a[0] === 'string' ? a[0] : a[0] && a[0].type;
  const msg = typeof w === 'string' ? w : w && w.message;
  if (type === 'ExperimentalWarning' && /SQLite/i.test(msg || '')) return;
  return orig.call(process, w, ...a);
};
require('./body.js')();
