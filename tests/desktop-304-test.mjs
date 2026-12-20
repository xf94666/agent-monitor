#!/usr/bin/env node
// 桌面页 304/同版本消费回归：条件请求、304 不解析、同 ETag 200 不解析、版本变化才更新 DOM。
// 运行：node tests/desktop-304-test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');
const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) throw new Error('index.html 中未找到内联 script');
const script = m[1];

function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', className: '', disabled: false,
    dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}
const els = new Map();
const doc = {
  body: { dataset: {} },
  hidden: false,
  getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
  querySelectorAll() { return []; },
  addEventListener() {},
};
let nextTimerId = 1;
const timers = new Map();
function fakeSetTimeout(fn, ms) {
  const id = nextTimerId++;
  timers.set(id, { fn, ms });
  return id;
}
function fakeClearTimeout(id) { timers.delete(id); }

const rev1 = 'rev-1111111111111111';
const etag1 = '"' + rev1 + '"';
const rev2 = 'rev-2222222222222222';
const etag2 = '"' + rev2 + '"';
let jsonCalls = 0;
let fetchCalls = 0;
const seenHeaders = [];
const task = { id: 't-new', title: '版本变化后的任务', status: 'running', steps: [], history: [], updatedAt: Date.now(), fileMtime: Date.now() };
function response(kind) {
  if (kind === 304) {
    return { status: 304, ok: false, headers: { get: (k) => String(k).toLowerCase() === 'etag' ? etag1 : null }, json: async () => { throw new Error('304 不应调用 json()'); } };
  }
  if (kind === 'same-etag') {
    return { status: 200, ok: true, headers: { get: (k) => String(k).toLowerCase() === 'etag' ? etag1 : null }, text: async () => '', json: async () => { throw new Error('同 ETag 200 不应调用 json()'); } };
  }
  if (kind === 'rev1') {
    return { status: 200, ok: true, headers: { get: (k) => String(k).toLowerCase() === 'etag' ? etag1 : (String(k).toLowerCase() === 'x-monitor-revision' ? rev1 : null) }, json: async () => { jsonCalls++; return { ok: true, revision: rev1, serverTime: Date.now(), tasks: [], errors: [], activeCount: 0, totalCount: 0, staleCount: 0 }; } };
  }
  return { status: 200, ok: true, headers: { get: (k) => String(k).toLowerCase() === 'etag' ? etag2 : (String(k).toLowerCase() === 'x-monitor-revision' ? rev2 : null) }, json: async () => { jsonCalls++; return { ok: true, revision: rev2, serverTime: Date.now(), tasks: [task], errors: [], activeCount: 1, totalCount: 1, staleCount: 0 }; } };
}
const sequence = ['rev1', 304, 'same-etag', 'rev2'];
const sandbox = {
  console,
  document: doc,
  localStorage: { getItem: () => 'light', setItem() {} },
  navigator: { sendBeacon() {} },
  fetch: async (url, opts = {}) => {
    const headers = opts.headers || {};
    seenHeaders.push(headers);
    const kind = sequence[Math.min(fetchCalls, sequence.length - 1)];
    fetchCalls += 1;
    return response(kind);
  },
  addEventListener() {},
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  setInterval: () => 0,
  clearInterval() {},
  AbortController,
  Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(script, sandbox, { filename: 'index.html' });

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};
const nextRefresh = async () => {
  await flush();
  const candidates = [...timers.values()].filter((t) => t.ms === 2000);
  assert.ok(candidates.length >= 1, '应存在下一次轮询定时器');
  const t = candidates[candidates.length - 1];
  timers.delete([...timers.entries()].find(([, v]) => v === t)[0]);
  t.fn();
  await flush();
};

await flush();
assert.equal(fetchCalls, 1);
assert.equal(jsonCalls, 1);
assert.equal(seenHeaders[0]['If-None-Match'], undefined, '首次请求不应带 If-None-Match');

await nextRefresh(); // 304
assert.equal(fetchCalls, 2);
assert.equal(seenHeaders[1]['If-None-Match'], etag1, '第二次请求应携带 ETag');
assert.equal(jsonCalls, 1, '304 不应解析 JSON');

await nextRefresh(); // 200 same-etag
assert.equal(fetchCalls, 3);
assert.equal(seenHeaders[2]['If-None-Match'], etag1);
assert.equal(jsonCalls, 1, '同 ETag 的 200 也不应解析 JSON');

await nextRefresh(); // 200 rev2
assert.equal(fetchCalls, 4);
assert.equal(seenHeaders[3]['If-None-Match'], etag1);
assert.equal(jsonCalls, 2);
assert.match(els.get('tasks').innerHTML, /版本变化后的任务/, '新版本才重建任务 DOM');

console.log('desktop-304-test: 全部通过（4 次轮询：200 → 304 → 同 ETag 200 → 新版本 200）');