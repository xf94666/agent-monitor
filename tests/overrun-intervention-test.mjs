#!/usr/bin/env node
// 超预估分级 / 明显超预估提示 / 3 分钟已中断兜底（含 runs 心跳续命）自检。
// 运行：node tests/overrun-intervention-test.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

// ---------- 1. 前端 helper：阈值 + 红色超预估徽标 ----------
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) throw new Error('index.html 中未找到内联 script');
function makeEl(id) {
  return { id, innerHTML: '', textContent: '', className: '', disabled: false, dataset: {}, style: {}, classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; } };
}
const els = new Map();
const doc = { body: { dataset: {} }, hidden: false, getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); }, querySelectorAll() { return []; }, addEventListener() {} };
const sandbox = {
  console, document: doc, localStorage: { getItem: () => 'light', setItem() {} }, navigator: { sendBeacon() {} },
  fetch: async () => ({ ok: true, json: async () => ({ tasks: [], errors: [], serverTime: Date.now() }) }),
  addEventListener() {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, AbortController,
  Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(m[1], sandbox, { filename: 'index.html' });
const Q = sandbox.__qbRemain;

// 黄：刚超预估；红：超预估 ≥4 分钟，或已用 ≥1.5×预估（先到哪个算哪个）
check('黄：预估 10 分、已做 11 分 → over（未红）', Q.stepOverClass(11 * MIN, 10) === 'over', Q.stepOverClass(11 * MIN, 10));
check('黄（+4 分钟线前）：预估 10 分、已做 13 分 59 秒 → over', Q.stepOverClass(13 * MIN + 59000, 10) === 'over', Q.stepOverClass(13 * MIN + 59000, 10));
check('红（+4 分钟线）：预估 10 分、已做 14 分 → over over-big', Q.stepOverClass(14 * MIN, 10) === 'over over-big', Q.stepOverClass(14 * MIN, 10));
check('红（1.5 倍线）：预估 2 分、已做 3 分 → over over-big', Q.stepOverClass(3 * MIN, 2) === 'over over-big', Q.stepOverClass(3 * MIN, 2));
check('黄（1.5 倍线前）：预估 2 分、已做 2 分 59 秒 → over', Q.stepOverClass(2 * MIN + 59000, 2) === 'over', Q.stepOverClass(2 * MIN + 59000, 2));
check('未超预估不标色：预估 5 分、已做 5 分 → 空', Q.stepOverClass(5 * MIN, 5) === '', Q.stepOverClass(5 * MIN, 5));
check('卡面底色同步：红 → step-over over-big', Q.cardOverClass(3 * MIN, 2) === 'step-over over-big', Q.cardOverClass(3 * MIN, 2));
const ovSlight = Q.overrunInfo(11, 10), ovBig = Q.overrunInfo(14, 10);
check('已完成分级：+1 分黄（slight/over），+4 分红（big/over-big）', ovSlight && ovSlight.cls === 'over' && ovBig && ovBig.cls === 'over-big', JSON.stringify({ ovSlight, ovBig }));

const redHtml = Q.listItemHtml({ text: '构建安装包', startedAtMs: Date.now() - 3 * MIN, estimateMin: 2, estimateBasis: 'formula', estimateConfidence: 'high' }, { kind: 'doing' });
const yellowHtml = Q.listItemHtml({ text: '构建安装包', startedAtMs: Date.now() - 2 * MIN - 30000, estimateMin: 2, estimateBasis: 'formula', estimateConfidence: 'high' }, { kind: 'doing' });
check('红色进行中条目带「明显超预估」徽标', redHtml.includes('flag call') && redHtml.includes('明显超预估'), redHtml.slice(0, 220));
check('红色进行中条目不含旧角色字样', !redHtml.includes('监督者'), redHtml.slice(0, 220));
check('黄色进行中条目不带超预估徽标', yellowHtml.includes('over') && !yellowHtml.includes('明显超预估'), yellowHtml.slice(0, 220));

// ---------- 1b. 历史旧角色步骤：显示层彻底过滤、不计入进度与时间 ----------
const supTask = {
  id: 'sup-case', title: '历史任务', project: 'test', conversation: '', status: 'running', activeMs: 120000, createdAtMs: Date.now() - 2 * MIN,
  steps: [
    { id: 's1', title: '等待中的实现', agent: '执行A', status: 'pending', estimateMin: 5, estimateBasis: 'formula', estimateConfidence: 'high' },
    { id: 's2', title: '旧巡检记录', agent: '监督者', status: 'doing', startedAtMs: Date.now() - 10 * MIN, estimateMin: 2, estimateBasis: 'formula', estimateConfidence: 'high' },
  ],
  history: [],
};
const supWork = Q.collectWork(supTask);
check('旧角色步骤不进入 done/doing/待做三列列表', supWork.doing.length === 0 && supWork.done.length === 0 && supWork.waitItems.length === 1, JSON.stringify({ doing: supWork.doing.length, done: supWork.done.length, wait: supWork.waitItems.length }));
check('collectWork 不再返回旧角色状态集合', !('supervisors' in supWork), JSON.stringify(Object.keys(supWork)));
check('旧角色不计入 work.leaves 与 totalSteps', supWork.leaves.length === 1 && supWork.totalSteps === 1 && !supWork.leaves.some(Q.isSupervisorStep), JSON.stringify({ leaves: supWork.leaves.length, totalSteps: supWork.totalSteps }));
const supModel = Q.computeTimeModel(supTask, supWork, Date.now(), Date.now());
check('旧角色不拉长剩余时间（只剩执行A的 5 分钟）', Math.round(supModel.remainingMs / 60000) === 5, String(supModel.remainingMs));
const supTaskHtml = Q.taskHtml(supTask, { serverTime: Date.now() });
check('任务卡不显示旧角色状态条/记录', !supTaskHtml.includes('监督者') && !supTaskHtml.includes('supervisor-bar') && !supTaskHtml.includes('全程监督中') && !supTaskHtml.includes('需监督者介入'), supTaskHtml.slice(0, 500));
const legacyItemHtml = Q.listItemHtml({ text: '旧巡检记录', agent: '监督者', startedAtMs: Date.now() - 10 * MIN, estimateMin: 1 }, { kind: 'doing', agent: '监督者' });
check('单独渲染旧角色条目返回空', legacyItemHtml === '', legacyItemHtml.slice(0, 260));

// ---------- 2. 服务端：3 分钟已中断 + runs 活跃心跳续命 ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-monitor-overrun-'));
const tasksDir = path.join(tmp, 'tasks');
const runsDir = path.join(tmp, 'runs', 'task-stall');
fs.mkdirSync(tasksDir, { recursive: true });
fs.mkdirSync(runsDir, { recursive: true });
const taskFile = path.join(tasksDir, 'task-stall.json');
fs.writeFileSync(taskFile, JSON.stringify({
  title: '长步骤任务', project: 'test', status: 'running', summary: '',
  steps: [{ id: 's1', title: '长步骤', agent: '执行A', status: 'doing', tags: ['dev'], scope: 'small', complexity: 1 }],
  history: [],
}));
const oldDate = new Date(Date.now() - 4 * MIN);
fs.utimesSync(taskFile, oldDate, oldDate);
const port = 19341;
const srv = spawn(process.execPath, [path.join(ROOT, 'monitor.mjs')], {
  env: { ...process.env, QB_AGENT_MONITOR_DIR: tmp, QB_MONITOR_PORT: String(port), QB_MONITOR_STALL_MS: String(10 * MIN) },
  stdio: 'ignore',
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function getTask() {
  const r = await fetch(`http://127.0.0.1:${port}/api/state`);
  const data = await r.json();
  return (data.tasks || []).find((t) => t.id === 'task-stall');
}
try {
  let ready = false;
  for (let i = 0; i < 60; i++) { try { await getTask(); ready = true; break; } catch {} await sleep(150); }
  check('监控服务已启动（临时数据目录）', ready);
  let t = await getTask();
  check('4 分钟无更新且无 runs 心跳 → 长时间无进展，不直接判已中断', t && t.status === 'running' && t.stalled === false && t.noProgress === true, JSON.stringify({ status: t && t.status, stalled: t && t.stalled, noProgress: t && t.noProgress }));

  const hbFile = path.join(runsDir, 'exec-a.json');
  fs.writeFileSync(hbFile, JSON.stringify({ taskId: 'task-stall', runId: 'exec-a', status: 'running', phase: '长步骤' }));
  t = await getTask();
  check('有活跃 running 心跳 → 保持 running 且无长时间无进展提示', t && t.status === 'running' && t.stalled === false && t.noProgress === false, JSON.stringify({ status: t && t.status, noProgress: t && t.noProgress }));

  fs.utimesSync(hbFile, oldDate, oldDate);
  t = await getTask();
  check('running 心跳也过期 4 分钟 → 长时间无进展但仍保持 running', t && t.status === 'running' && t.stalled === false && t.noProgress === true, JSON.stringify({ status: t && t.status, noProgress: t && t.noProgress }));

  fs.utimesSync(hbFile, new Date(), new Date());
  fs.writeFileSync(hbFile, JSON.stringify({ taskId: 'task-stall', runId: 'exec-a', status: 'done', phase: '完成' }));
  t = await getTask();
  check('已结束 (done) 心跳不续命 → 仍只提示长时间无进展', t && t.status === 'running' && t.stalled === false && t.noProgress === true, JSON.stringify({ status: t && t.status, noProgress: t && t.noProgress }));

  const veryOld = new Date(Date.now() - 11 * MIN);
  fs.utimesSync(taskFile, veryOld, veryOld);
  t = await getTask();
  check('超过 10 分钟无更新且无活跃心跳 → 兜底判已中断 (stalled)', t && t.status === 'stalled' && t.stalled === true, JSON.stringify({ status: t && t.status, stalled: t && t.stalled }));

  fs.utimesSync(taskFile, new Date(), new Date());
  t = await getTask();
  check('任务重新写入后自动恢复 running 且无无进展提示', t && t.status === 'running' && t.stalled === false && t.noProgress === false, JSON.stringify({ status: t && t.status, noProgress: t && t.noProgress }));
} finally {
  try { srv.kill(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n自检汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);