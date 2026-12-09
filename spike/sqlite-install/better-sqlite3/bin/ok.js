#!/usr/bin/env node
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const Database = require('better-sqlite3');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spike-'));
const db = new Database(path.join(dir, 't.db'));
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
db.transaction(() => db.prepare('INSERT INTO t (v) VALUES (?)').run('hello'))();
const row = db.prepare('SELECT v FROM t').get();
db.close();
fs.rmSync(dir, { recursive: true, force: true });
if (row.v !== 'hello') throw new Error('bad read');
console.log('ok');
