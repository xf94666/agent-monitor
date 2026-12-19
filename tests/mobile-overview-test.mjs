#!/usr/bin/env node
// mobile.html 概览卡时间模型自检：
//  1) 已用 = activeMs + 当前活跃段（live 任务按 now - serverTime 推进）；
//  2) 还剩 = 正在做剩余 + 阻塞预估 + 待做预估（多代理并行按关键路径 max）；共 = 已用 + 还剩；pct = round(已用/共*100)；
//  3) 四段分段条/图例口径与桌面 computeTimeModel 一致；低置信判定；每秒实时推进；
//  4) 主任务选取优先级：running/planning/completing > waiting > stalled > 第一个任务。
// 运行：node tests/mobile-overview-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MIN = 60000;
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', value: '', hidden: false, disabled: false, dataset: {}, style: {}, className: '',
    classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, closest() { return null; },
    getAttribute(name) { const k = String(name).replace(/^data-/, ''); return this.dataset[k] != null ? this.dataset[k] : null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
  };
}
function makeDoc() {
  const els = new Map();
  const stub = makeEl('q');
  return {
    body: { dataset: {} }, hidden: false,
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    querySelector: () => stub, querySelectorAll: () => [], addEventListener: () => {},
  };
}
function loadScript(html, label) {
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error(label + ' 未找到内联 script');
  const sandbox = {
    console, document: makeDoc(),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {}, location: { search: '', hash: '', href: 'http://localhost/', pathname: '/' },
    history: { replaceState: () => {} },
    fetch: async () => ({ ok: true, json: async () => ({ ok: true, tasks: [] }) }),
    addEventListener: () => {}, setTimeout: () => {}, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    AbortSignal: { timeout: () => ({}) }, AbortController, TextEncoder, URL, URLSearchParams,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
    isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(m[1], sandbox, { filename: label });
  return sandbox;
}

const mobHtml = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
const mob = loadScript(mobHtml, 'mobile.html');
const M = mob.__amMobile;
check('__amMobile 已暴露概览模型 helper', !!M && typeof M.computeTimeModel === 'function' && typeof M.renderOverview === 'function',
  `computeTimeModel=${typeof M && M.computeTimeModel} renderOverview=${typeof M && M.renderOverview}`);

const now = Date.now();
const serverTime = now - 10000; // 10 秒前同步，live 任务已流逝 10 秒

// 样例：1 已完成 / 1 正在做(A) / 1 阻塞(B) / 1 待做(C)
const task = {
  id: 'ov1', title: '概览样例', status: 'running', activeMs: 10 * MIN, updatedAt: now,
  steps: [
    { id: 'd1', agent: 'A', status: 'done', estimateMin: 3, actualMin: 4 },
    { id: 'g1', agent: 'A', status: 'doing', estimateMin: 10, startedAtMs: now - 2 * MIN },
    { id: 'b1', agent: 'B', status: 'blocked', estimateMin: 5 },
    { id: 'p1', agent: 'C', status: 'pending', estimateMin: 7 },
  ],
};
const work = { leaves: M.leafSteps(task) };
const model = M.computeTimeModel(task, work, now, serverTime);

// 期望：已用 = 10 分 + 10 秒 = 610000ms；doing 剩余 = 10 分 - 2 分 = 8 分；阻塞 5 分；待做 7 分
const expElapsed = 10 * MIN + 10000;
const expDoingRemain = (10 - 2) * MIN;
const expBlocked = 5 * MIN;
const expPending = 7 * MIN;
const expRemaining = expDoingRemain + expBlocked + expPending;
const expTotal = expElapsed + expRemaining;
const expPct = Math.min(100, Math.round(expElapsed / expTotal * 100));

check('已用 = activeMs + 活跃段（610000ms）', model.elapsedMs === expElapsed, `elapsed=${model.elapsedMs} expect=${expElapsed}`);
check('还剩 = 正在做剩余 + 阻塞 + 待做（1200000ms）', model.remainingMs === expRemaining, `remaining=${model.remainingMs} expect=${expRemaining}`);
check('共 = 已用 + 还剩（1810000ms）', model.totalMs === expTotal, `total=${model.totalMs} expect=${expTotal}`);
check('完成百分比 = round(已用/共*100)', model.pct === expPct, `pct=${model.pct} expect=${expPct}`);
check('四段分段：done/doing/blocked/pending 与模型一致',
  model.segs.doneMs === expElapsed && model.segs.doingMs === expDoingRemain && model.segs.blockedMs === expBlocked && model.segs.pendingMs === expPending,
  JSON.stringify(model.segs));
check('样例四步均有预估 → 非低置信', model.lowConf === false, `lowConf=${model.lowConf}`);

// 低置信：estimateConfidence==='low'，或缺估步骤
const lowTask = { id: 'ov-low', status: 'running', activeMs: 3 * MIN, estimateConfidence: 'low', steps: [
  { id: 'a', agent: 'A', status: 'doing', estimateMin: 2, startedAtMs: now - 1 * MIN },
] };
const lowModel = M.computeTimeModel(lowTask, { leaves: M.leafSteps(lowTask) }, now, serverTime);
check('estimateConfidence=low → 低置信', lowModel.lowConf === true, `lowConf=${lowModel.lowConf}`);

const missingTask = { id: 'ov-miss', status: 'running', activeMs: 3 * MIN, steps: [
  { id: 'a', agent: 'A', status: 'pending' },
] };
const missModel = M.computeTimeModel(missingTask, { leaves: M.leafSteps(missingTask) }, now, serverTime);
check('缺估步骤 → 低置信', missModel.lowConf === true, `lowConf=${missModel.lowConf}`);

// 每秒实时推进：now+1s 后已用 +1000ms，正在做剩余 -1000ms，共不变
const later = M.computeTimeModel(task, work, now + 1000, serverTime);
check('1 秒后已用实时推进 +1000ms', later.elapsedMs === expElapsed + 1000, `elapsed=${later.elapsedMs}`);
check('1 秒后正在做剩余 -1000ms', later.doingRemainMs === expDoingRemain - 1000, `doingRemain=${later.doingRemainMs}`);
check('1 秒后总用时保持不变', later.totalMs === expTotal, `total=${later.totalMs}`);

// 多代理并行关键路径：两个 doing 代理各自剩余取 max，不相加
const parallelTask = {
  id: 'ov-par', status: 'running', activeMs: 0, steps: [
    { id: 'a1', agent: 'A', status: 'doing', estimateMin: 6, startedAtMs: now - 1 * MIN }, // 剩 5 分
    { id: 'b1', agent: 'B', status: 'doing', estimateMin: 4, startedAtMs: now - 1 * MIN }, // 剩 3 分
  ],
};
const parModel = M.computeTimeModel(parallelTask, { leaves: M.leafSteps(parallelTask) }, now, serverTime);
check('并行 doing 按关键路径取 max（剩 5 分，不是 8 分）', parModel.doingRemainMs === 5 * MIN, `doingRemain=${parModel.doingRemainMs}`);

// 主任务选取优先级
const stalled = { id: 's1', status: 'stalled', stalled: true, updatedAt: now - 4 * MIN };
const pending = { id: 'p1', status: 'pending' };
const running = { id: 'r1', status: 'running' };
const planning = { id: 'pl1', status: 'planning' };
check('主任务优先 running', M.pickPrimaryTask([stalled, pending, running], now).id === 'r1', '');
check('主任务优先 planning（无 running 时）', M.pickPrimaryTask([stalled, pending, planning], now).id === 'pl1', '');
check('无活跃任务时取 stalled', M.pickPrimaryTask([pending, stalled], now).id === 's1', '');
check('空列表返回 null', M.pickPrimaryTask([], now) === null, '');

// 概览卡 HTML：data-role 钩子 + 图例/数值真实来自模型
M.renderOverview(task, now, serverTime);
const ovBox = mob.document.getElementById('overview');
const ov = ovBox.innerHTML;
const ovText = ov.replace(/<[^>]+>/g, '');
check('概览卡容器 data-role=overview-card', ovBox.getAttribute('data-role') === 'overview-card', '');
check('已用数值展示分秒', ov.includes('data-role="metric-used-value"') && ovText.includes('10 分 10 秒'), '');
check('剩余时间展示「还剩 20 分」', ov.includes('data-role="metric-remaining-value"') && ovText.includes('还剩 20 分'), '');
check('环形进度 pct=34', ov.includes('data-role="progress-ring"') && /data-pct="34"/.test(ov), '');
check('图例：已完成（实际）', ov.includes('data-role="legend-completed"') && ovText.includes('已完成') && ovText.includes('（实际）'), '');
check('图例：正在做 剩 8 分', ov.includes('data-role="legend-doing"') && ovText.includes('正在做 剩 8 分'), '');
check('图例：阻塞 5 分', ov.includes('data-role="legend-blocked"') && ovText.includes('阻塞 5 分'), '');
check('图例：待做 7 分', ov.includes('data-role="legend-pending"') && ovText.includes('待做 7 分'), '');
check('四段分段条均渲染', ['seg-done', 'seg-doing', 'seg-blocked', 'seg-pending'].every((c) => ov.includes('data-role="' + c + '"')), '');

// 无任务占位
M.renderOverview(null, now, serverTime);
const ovEmpty = mob.document.getElementById('overview').innerHTML;
check('无任务显示占位白卡，不崩溃', ovEmpty.includes('暂无任务'), '');

console.log(`\n自检汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
