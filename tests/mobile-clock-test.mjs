#!/usr/bin/env node
// 移动端时钟统一自检：页面相对时间/实时概览统一使用服务器时钟基线，避免设备与云端时钟差造成秒数回跳。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) throw new Error('未找到 mobile.html 内联脚本');
const sandbox = {
  console, Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent, TextEncoder, URL, URLSearchParams,
  AbortController, btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: {}, location: { search: '', hash: '', href: 'http://localhost/', pathname: '/' }, history: { replaceState() {} },
  fetch: async () => ({ ok: true, json: async () => ({ ok: true, tasks: [] }) }),
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
  addEventListener: () => {}, AbortSignal: { timeout: () => ({}) },
  document: {
    body: { dataset: {} }, hidden: false,
    getElementById: () => ({ innerHTML: '', textContent: '', hidden: false, disabled: false, dataset: {}, style: {}, className: '', classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] }),
    querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {},
  },
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox, { filename: 'mobile.html' });

const M = sandbox.__amMobile;
check('__amMobile 暴露 syncClock / serverNow', !!M && typeof M.syncClock === 'function' && typeof M.serverNow === 'function');
if (M && typeof M.syncClock === 'function') {
  // 模拟服务器时钟比设备快 2 秒：serverNow 应按服务器基线输出，而不是落回设备时钟
  const t1 = Date.now();
  M.syncClock({ serverTime: t1 + 2000 });
  const s1 = M.serverNow();
  check('时钟偏差 +2s 时 serverNow 使用服务器基线', Math.abs(s1 - (t1 + 2000)) <= 100, `delta=${s1 - t1}`);
  // 服务器时间推进后同步更新偏移
  const t2 = Date.now();
  M.syncClock({ serverTime: t2 + 5000 });
  const s2 = M.serverNow();
  check('再次同步后偏移更新到 +5s', Math.abs(s2 - (t2 + 5000)) <= 100, `delta=${s2 - t2}`);
  // 无 serverTime 时不应破坏已有偏移
  M.syncClock({});
  check('缺少 serverTime 时保持原偏移', M.serverNow() - Date.now() > 4900, `delta=${M.serverNow() - Date.now()}`);
}

check('tick 使用 serverNow 而不是设备 Date.now', /function tick\(\)\s*\{[\s\S]*?var now = serverNow\(\);/.test(html));
check('renderAll 使用 serverNow 作为当前时间', /function renderAll\(j\)\s*\{[\s\S]*?var now = serverNow\(\);/.test(html));
check('304 分支不再把 data.serverTime 改写成设备时钟', !/data\.serverTime = Date\.now\(\)/.test(html));

console.log(`\n移动端时钟自检汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);