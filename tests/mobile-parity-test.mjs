#!/usr/bin/env node
// mobile.html 与 index.html 显示口径一致性自检：
//  1) 超预估分级（黄/红阈值、红色「需监督者介入」徽标）两边 helper 完全一致；
//  2) 监督者步骤提前短路：不计入步骤数/进度/计时，不进入超预估判定，不渲染红黄 class 与介入徽标，
//     只显示单独监督者状态条（全程监督中/监督已结束/监督受阻/监督待命）；
//  3) 已中断口径：优先服务端 status==='stalled' / stalled===true，不出现「可能停滞」与 45 秒硬编码。
// 运行：node tests/mobile-parity-test.mjs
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
  vm.runInContext(m[1], sandbox, { filename: label }); // 同时完成语法校验：模板字符串未闭合等会在此抛出
  return sandbox;
}

const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const mobHtml = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
const idx = loadScript(idxHtml, 'index.html');
const mob = loadScript(mobHtml, 'mobile.html');
const Q = idx.__qbRemain;
const M = mob.__amMobile;
check('两边 helper 均已暴露', !!Q && !!M, `Q=${!!Q} M=${!!M}`);

const now = Date.now();

// ---------- 1. 超预估分级 helper：mobile 与 desktop 完全一致 ----------
const overCases = [
  [11, 10], [14, 10], [3, 2], [5, 5], [8, 3], [2, 2],
];
for (const [a, e] of overCases) {
  const q = Q.overrunInfo(a, e);
  const m = M.overrunInfo(a, e);
  check(`overrunInfo(${a},${e}) 两边一致`, JSON.stringify(q) === JSON.stringify(m), `desktop=${JSON.stringify(q)} mobile=${JSON.stringify(m)}`);
}
const stepCases = [
  [11 * MIN, 10, 'over'], [13 * MIN + 59000, 10, 'over'], [14 * MIN, 10, 'over over-big'],
  [3 * MIN, 2, 'over over-big'], [2 * MIN + 59000, 2, 'over'], [5 * MIN, 5, ''],
];
for (const [el, est, expect] of stepCases) {
  const q = Q.stepOverClass(el, est);
  const m = M.stepOverClass(el, est);
  check(`stepOverClass(${Math.round(el / MIN)}分,${est}) 两边一致`, q === expect && m === expect, `desktop=${q} mobile=${m}`);
}

// 监督者识别两边一致
check('监督者识别：agent=监督者', M.isSupervisorStep({ agent: '监督者' }) === Q.isSupervisorStep({ agent: '监督者' }));
check('监督者识别：role=supervisor', M.isSupervisorStep({ role: 'supervisor' }) === Q.isSupervisorStep({ role: 'supervisor' }));
check('监督者识别：supervisor=true', M.isSupervisorStep({ supervisor: true }) === Q.isSupervisorStep({ supervisor: true }));
check('普通执行步骤不被识别为监督者', !M.isSupervisorStep({ agent: '执行A' }) && !Q.isSupervisorStep({ agent: '执行A' }));

// ---------- 2. 混合样例：监督者 + 红/黄超预估 + 正常 + 已完成 ----------
// 监督者 doing 已跑 20 分钟（预估 2 分），远超 1.5 倍且超 10 分钟，按规则也绝不触发介入徽标/红黄。
const mixed = {
  id: 'parity-mixed', title: '并行开发任务', project: 'test', conversation: '', status: 'running',
  activeMs: 120000, remainingMin: 12, updatedAt: now, summary: '对齐桌面口径',
  steps: [
    { id: 'sup', title: '监督者全程巡检心跳并止损', agent: '监督者', status: 'doing', startedAtMs: now - 20 * MIN, estimateMin: 2 },
    { id: 'red', title: '打包发布安装包', agent: '执行A', status: 'doing', startedAtMs: now - 3 * MIN, estimateMin: 2, note: '耗时偏长' },
    { id: 'yellow', title: '编写接口文档', agent: '执行B', status: 'doing', startedAtMs: now - 11 * MIN, estimateMin: 10 },
    { id: 'pending', title: '回归测试', agent: '执行C', status: 'pending', estimateMin: 5 },
    { id: 'done', title: '初始化项目骨架', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 8 },
  ],
  history: [],
};

const qWork = Q.collectWork(mixed);
check('桌面：监督者单列 supervisors，不进 leaves/totalSteps', qWork.supervisors.length === 1 && qWork.leaves.length === 4 && qWork.totalSteps === 4,
  JSON.stringify({ sup: qWork.supervisors.length, leaves: qWork.leaves.length, total: qWork.totalSteps }));
check('桌面：监督者不进 doing/done/待做三列', qWork.doing.length === 2 && qWork.done.length === 1 && qWork.waitItems.length === 1,
  JSON.stringify({ doing: qWork.doing.length, done: qWork.done.length, wait: qWork.waitItems.length }));

const mHtml = M.renderCard(mixed, now);
check('mobile 卡片含监督者状态条「全程监督中」', mHtml.includes('sup-bar') && mHtml.includes('全程监督中'), mHtml.slice(0, 300));
check('mobile 卡片不含「可能停滞」', !mHtml.includes('可能停滞'), '出现了可能停滞');
check('mobile 步骤数排除监督者：步骤 1/4（不是 1/5）', mHtml.includes('步骤 <b>1/4</b>') && !mHtml.includes('1/5'), '');
check('mobile 监督者标题只出现在状态条（不在步骤列表）', mHtml.split('监督者全程巡检心跳并止损').length === 2, '');

// 红色进行中 → 介入徽标；黄色进行中 → 不带；监督者 → 不带。
const callCount = mHtml.split('需监督者介入').length - 1;
check('mobile 介入徽标恰好 1 个（仅红色进行中）', callCount === 1, `count=${callCount}`);
const supBlock = mHtml.match(/<div class="sup-bar[^"]*"[^>]*>[\s\S]*?<\/div>/);
check('mobile 监督者状态条不含 over-big / flag call / 介入徽标',
  !!supBlock && !supBlock[0].includes('over-big') && !supBlock[0].includes('flag call') && !supBlock[0].includes('需监督者介入'),
  supBlock ? supBlock[0].slice(0, 220) : '未找到状态条');

// 桌面侧同样断言：监督者条目不带介入徽标/红黄。
const qHtml = Q.taskHtml(mixed, { serverTime: now });
check('桌面卡片含「全程监督中」且不含「可能停滞」', qHtml.includes('全程监督中') && !qHtml.includes('可能停滞'), '');
const qSupHtml = Q.listItemHtml({ text: '监督者全程巡检', agent: '监督者', startedAtMs: now - 20 * MIN, estimateMin: 2 }, { kind: 'doing' });
check('桌面单独渲染监督者条目：无 over-big / flag call / 介入徽标，仅状态文案',
  qSupHtml.includes('全程监督中') && !qSupHtml.includes('over-big') && !qSupHtml.includes('flag call') && !qSupHtml.includes('需监督者介入'),
  qSupHtml.slice(0, 260));

// 监督者超负载步骤（20 分钟 vs 预估 2 分）：两边渲染均不得出现介入徽标与 over-big。
const overSup = {
  id: 'over-sup', title: '监督者超负载样例', status: 'running',
  steps: [{ id: 's1', title: '巡检全部子代理', agent: '监督者', status: 'doing', startedAtMs: now - 20 * MIN, estimateMin: 2 }],
  history: [],
};
const mOverSup = M.renderCard(overSup, now);
const qOverSup = Q.taskHtml(overSup, { serverTime: now });
for (const [label, html, barCls] of [['mobile', mOverSup, 'sup-bar'], ['桌面', qOverSup, 'supervisor-bar']]) {
  check(`${label} 超负载监督者步骤不含「需监督者介入」`, !html.includes('需监督者介入'), '');
  check(`${label} 超负载监督者步骤不含 over-big`, !html.includes('over-big'), '');
  check(`${label} 超负载监督者步骤不含 flag call`, !html.includes('flag call'), '');
  check(`${label} 超负载监督者步骤显示监督者状态条`, html.includes(barCls) && html.includes('全程监督中'), '');
}

// ---------- 3. 已中断：服务端 stalled → 「已中断」，不显示「可能停滞」 ----------
const stalledTask = {
  id: 'parity-stalled', title: '长时间无更新任务', status: 'stalled', stalled: true, updatedAt: now - 4 * MIN,
  steps: [{ id: 'x', agent: '执行A', status: 'doing', title: '长步骤', startedAtMs: now - 4 * MIN, estimateMin: 5 }],
  history: [],
};
const mStalled = M.renderCard(stalledTask, now);
const qStalled = Q.taskHtml(stalledTask, { serverTime: now });
check('mobile 已中断任务显示「已中断」', mStalled.includes('已中断'), '');
check('mobile 已中断任务不含「可能停滞」', !mStalled.includes('可能停滞'), '');
check('桌面已中断任务同样显示「已中断」', qStalled.includes('已中断'), '');
check('mobile isStalledTask 识别 stalled 标志', M.isStalledTask(stalledTask, now) === true, '');
check('mobile 正常进行中任务不判已中断', M.isStalledTask(mixed, now) === false, '');

// ---------- 4. 仅监督者任务：不出现 0/0 或异常进度 ----------
const onlySup = {
  id: 'parity-only-sup', title: '纯监督任务', status: 'running',
  steps: [{ id: 'x', agent: '监督者', status: 'doing', title: '独立巡检', startedAtMs: now - 5 * MIN, estimateMin: 1 }],
  history: [],
};
const mOnlySup = M.renderCard(onlySup, now);
check('仅监督者任务不出现「0/0」', !mOnlySup.includes('0/0'), '');
check('仅监督者任务不渲染步骤计数行', !mOnlySup.includes('步骤 <b>'), '');
check('仅监督者任务显示监督者状态条', mOnlySup.includes('全程监督中'), '');

console.log(`\n自检汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
