#!/usr/bin/env node
// 契约 7.2：多代理 / 心跳老化恢复 / 桌面 + 手机渲染 / 云端 lastSeenAt 语义 端到端自检。
//  1. 真实 progress CLI + 真实 monitor.mjs（动态空闲端口、小阈值环境变量）：
//     /api/state 的 agents/activeRuns/lastActivityAt/noProgress/staleCount；
//     旧任务文件 mtime + 新心跳不算无进展/过期；心跳老化 → noProgress/stalled，再次 heartbeat 恢复。
//  2. 桌面 index.html（VM 渲染，参考 time-consistency-test.mjs）：多代理名/phase/参与代理/
//     最后活动/台账更新；旧 updatedAt + 新 lastActivityAt 不报 45 秒无活动；participating 全量；
//     已完成任务 doneRowHtml 含代理名。
//  3. 手机 mobile.html（VM 渲染，参考 mobile-clock-test.mjs，DOM stub 支撑 renderCard/
//     renderOverview/renderTaskDetail）：折叠卡/概览/详情多代理、最后活动/台账更新；
//     syncText 旧 syncedAt + 新 lastSeenAt 显示“电脑端在线 · 最近在线”与“数据最后变化于”，不含“数据同步于”。
//  4. 真实 monitor → 真实 cloud.mjs（假 auth-center 校验）：心跳使 lastSeenAt>syncedAt 且
//     syncedAt 保持旧值，再喂给 syncText 验证。
// 运行：node tests/multi-agent-display-test.mjs
// 说明：当前实现未完成时对应断言会失败，属预期；不放宽断言迁就旧实现。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const MONITOR = path.join(ROOT, 'monitor.mjs');
const CLOUD = path.join(ROOT, 'cloud.mjs');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('FAIL  ' + name + ' — ' + detail); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitFor(fn, timeoutMs = 15000, step = 200) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(step);
  }
  throw new Error('等待超时' + (lastErr ? '：' + lastErr.message : ''));
}

// ───────────────────────── 第 1 部分：真实 CLI + 真实 monitor ─────────────────────────
async function runRealMonitor() {
  const monitorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ma-monitor-'));
  const monitorPort = await freePort();

  function cliEnv(extra = {}) {
    const e = { ...process.env, QB_AGENT_MONITOR_DIR: monitorDir, ...extra };
    delete e.AGENT_MONITOR_TASK_ID; delete e.AGENT_MONITOR_STEP_ID; delete e.AGENT_MONITOR_AGENT;
    return e;
  }
  function runCli(args, extra = {}) {
    const r = spawnSync(process.execPath, [CLI, ...args], { env: cliEnv(extra), encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  const monitorProc = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: monitorDir,
      QB_MONITOR_PORT: String(monitorPort),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_NO_PROGRESS_MS: '400',
      QB_MONITOR_STALL_MS: '1500',
    },
    stdio: 'ignore',
  });

  const stateUrl = `http://127.0.0.1:${monitorPort}/api/state`;
  const fetchState = async () => (await fetch(stateUrl)).json();

  try {
    // 用真实 CLI 建任务、分配代理、加子步骤、写心跳。
    const r0 = runCli(['start', '多代理监控任务', '--step', '步骤A', '--step', '步骤B']);
    check('CLI start 创建任务退出 0', r0.status === 0, r0.stdout + r0.stderr);
    const taskId = (r0.stdout.match(/已创建任务\s+(\S+)/) || [])[1] || '';
    check('CLI start 解析出任务 id', !!taskId, r0.stdout);
    const taskFile = path.join(monitorDir, 'tasks', `${taskId}.json`);

    const r1 = runCli(['step', 's1', 'doing', '--agent', '执行子代理A']);
    check('CLI step --agent 退出 0', r1.status === 0, r1.stdout + r1.stderr);

    const r2 = runCli(['add-step', 's1.a', '子步骤A', '--parent', 's1', '--agent', '执行子代理B', '--status', 'doing']);
    check('CLI add-step 退出 0', r2.status === 0, r2.stdout + r2.stderr);

    const taskBeforeHb = fs.existsSync(taskFile) ? fs.readFileSync(taskFile, 'utf8') : '';
    const taskMtimeBeforeHb = fs.existsSync(taskFile) ? fs.statSync(taskFile).mtimeMs : 0;
    const r3 = runCli(['heartbeat', '--run', 'run-a', '--step', 's1.a', '--agent', '执行子代理B', '--phase', '扫描文件']);
    check('CLI heartbeat 退出 0', r3.status === 0, r3.stdout + r3.stderr);
    const runFile = path.join(monitorDir, 'runs', taskId, 'run-a.json');
    check('心跳 run 文件存在', fs.existsSync(runFile));
    check('heartbeat 不修改 tasks 文件', fs.readFileSync(taskFile, 'utf8') === taskBeforeHb);
    const runMtime = fs.existsSync(runFile) ? fs.statSync(runFile).mtimeMs : 0;

    // 等 monitor 归一化出任务。
    const state = await waitFor(async () => {
      const s = await fetchState();
      return s.tasks.find((t) => t.id === taskId) ? s : null;
    }, 10000, 200);
    const t = state.tasks.find((x) => x.id === taskId);

    // agents：主代理 + 两个执行子代理。
    const agentNames = (t.agents || []).map((a) => a.name);
    check('/api/state agents 含主代理', agentNames.includes('主代理'), JSON.stringify(agentNames));
    check('/api/state agents 含执行子代理A', agentNames.includes('执行子代理A'), JSON.stringify(agentNames));
    check('/api/state agents 含执行子代理B', agentNames.includes('执行子代理B'), JSON.stringify(agentNames));

    // activeRuns：活跃心跳带 phase/stepId/agent。
    const activeRuns = Array.isArray(t.activeRuns) ? t.activeRuns : [];
    const runA = activeRuns.find((r) => r.stepId === 's1.a' && r.agent === '执行子代理B');
    check('/api/state activeRuns 含活跃 run（s1.a / 执行子代理B）', !!runA, JSON.stringify(activeRuns));
    if (runA) {
      check('活跃 run 带 phase=扫描文件', runA.phase === '扫描文件', JSON.stringify(runA));
      check('活跃 run active=true', runA.active === true, JSON.stringify(runA));
    }

    // lastActivityAt = max(任务文件 mtime, runs mtime)：≥ run mtime，且 > 旧任务文件 mtime。
    check('lastActivityAt ≥ 心跳 run mtime', Number(t.lastActivityAt) >= runMtime, `lastActivityAt=${t.lastActivityAt} runMtime=${runMtime}`);
    check('lastActivityAt > 旧任务文件 mtime（新心跳刷新最后活动）', Number(t.lastActivityAt) > taskMtimeBeforeHb, `lastActivityAt=${t.lastActivityAt} taskMtime=${taskMtimeBeforeHb}`);

    // 旧任务文件 mtime + 新心跳：不算无进展、不算过期。
    check('有新心跳时 noProgress=false', t.noProgress === false, `noProgress=${t.noProgress}`);
    check('有新心跳时 staleCount=0', state.staleCount === 0, `staleCount=${state.staleCount}`);

    // 心跳老化：超过 NO_PROGRESS_MS → noProgress=true；超过 STALL_MS → stalled。
    await sleep(600);
    const aging1 = await fetchState();
    const ta1 = aging1.tasks.find((x) => x.id === taskId);
    check('心跳老化后 noProgress=true', !!ta1 && ta1.noProgress === true, `noProgress=${ta1 && ta1.noProgress}`);
    await sleep(1100);
    const aging2 = await fetchState();
    const ta2 = aging2.tasks.find((x) => x.id === taskId);
    check('心跳老化后任务 stalled', !!ta2 && ta2.status === 'stalled', `status=${ta2 && ta2.status}`);

    // 再次 heartbeat：恢复 running、noProgress=false。
    const r4 = runCli(['heartbeat', '--run', 'run-a', '--step', 's1.a', '--agent', '执行子代理B', '--phase', '扫描文件 · 恢复']);
    check('恢复 heartbeat 退出 0', r4.status === 0, r4.stdout + r4.stderr);
    await waitFor(async () => {
      const s = await fetchState();
      const x = s.tasks.find((z) => z.id === taskId);
      return x && x.status !== 'stalled' && x.noProgress === false ? s : null;
    }, 8000, 200);
    const restored = await fetchState();
    const tr = restored.tasks.find((x) => x.id === taskId);
    check('再次心跳后任务恢复 running', !!tr && tr.status === 'running', `status=${tr && tr.status}`);
    check('再次心跳后 noProgress=false', !!tr && tr.noProgress === false, `noProgress=${tr && tr.noProgress}`);

    return { monitorProc, monitorDir, taskId };
  } catch (e) {
    monitorProc.kill();
    fs.rmSync(monitorDir, { recursive: true, force: true });
    throw e;
  }
}

// ───────────────────────── 第 2 部分：桌面 index.html VM 渲染 ─────────────────────────
function makeStep(id, status, o = {}) {
  return {
    id, title: o.title || id, agent: o.agent || '主代理', status,
    estimateMin: o.estimateMin === undefined ? null : o.estimateMin,
    estimateLowMin: null,
    estimateHighMin: o.estimateHighMin === undefined ? null : o.estimateHighMin,
    estimateBasis: o.estimateBasis || 'formula',
    estimateConfidence: o.estimateConfidence || 'medium',
    estimateBackfill: false,
    actualMin: o.actualMin === undefined ? null : o.actualMin,
    startedAtMs: o.startedAtMs === undefined ? null : o.startedAtMs,
    doneAtMs: o.doneAtMs === undefined ? null : o.doneAtMs,
    tags: o.tags || ['frontend'], parent: '', isNew: false,
  };
}

function loadDesktop() {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error('index.html 未找到内联 script');
  function makeEl(id) {
    return {
      id, innerHTML: '', textContent: '', className: '', disabled: false,
      dataset: {}, style: {},
      classList: { toggle() {}, add() {}, remove() {} },
      addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
    };
  }
  const els = new Map();
  const doc = {
    body: { dataset: {} }, hidden: false,
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    querySelectorAll() { return []; }, addEventListener() {},
  };
  const sandbox = {
    console, document: doc,
    localStorage: { getItem: () => 'light', setItem() {} },
    navigator: { sendBeacon() {} },
    fetch: async () => ({ ok: true, json: async () => ({ tasks: [], errors: [], serverTime: Date.now() }) }),
    addEventListener() {},
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    AbortController, Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
    isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(m[1], sandbox, { filename: 'index.html' });
  return sandbox;
}

function desktopChecks() {
  const sandbox = loadDesktop();
  const Q = sandbox.__qbRemain;
  check('桌面 __qbRemain 已暴露', !!Q && typeof Q.taskHtml === 'function' && typeof Q.collectWork === 'function',
    `taskHtml=${typeof Q && Q.taskHtml} collectWork=${typeof Q && Q.collectWork}`);
  if (!Q) return;

  const now = Date.now();
  const oldMs = now - 3 * 60000; // 旧台账 / 旧快照时间
  const tDesk = {
    id: 'desk-ma', title: '桌面多代理任务', project: 'P', conversation: '', status: 'running', summary: '',
    percent: 40, activeMs: 120000, remainingMin: 10, estimateMin: 10,
    updatedAt: oldMs, fileMtime: oldMs, lastActivityAt: now,
    history: [{ text: '任务开始' }],
    steps: [
      makeStep('x1', 'done', { agent: '主代理', estimateMin: 3 }),
      makeStep('a1', 'doing', { agent: '执行子代理A', estimateMin: 3, startedAtMs: now - 5000 }),
      makeStep('b1', 'doing', { agent: '执行子代理B', estimateMin: 4, startedAtMs: now - 5000 }),
    ],
    agents: [
      { name: '主代理', status: 'completed' },
      { name: '执行子代理A', status: 'running', phase: '扫描文件' },
      { name: '执行子代理B', status: 'running', phase: '编写报告' },
    ],
    activeRuns: [
      { runId: 'r-a', stepId: 'a1', agent: '执行子代理A', role: 'executor', phase: '扫描文件', progress: '', status: 'running', active: true, updatedAtMs: now, updatedAt: '刚刚' },
    ],
  };

  const html = Q.taskHtml(tDesk, { serverTime: now });
  check('桌面卡片含执行子代理A', html.includes('执行子代理A'));
  check('桌面卡片含执行子代理B', html.includes('执行子代理B'));
  check('桌面卡片含活跃 run 阶段“扫描文件”', html.includes('扫描文件'));
  check('桌面卡片含“参与代理”区块', html.includes('参与代理'));
  check('桌面卡片含“最后活动”', html.includes('最后活动'));
  check('桌面卡片含“台账更新”', html.includes('台账更新'));
  check('旧 updatedAt + 新 lastActivityAt 不报“超过 45 秒无活动”', !html.includes('超过 45 秒无活动'));

  const work = Q.collectWork(tDesk);
  const participatingNames = (work.participating || []).map((a) => a.name);
  check('collectWork.participating 含主代理', participatingNames.includes('主代理'), JSON.stringify(participatingNames));
  check('collectWork.participating 含执行子代理A', participatingNames.includes('执行子代理A'), JSON.stringify(participatingNames));
  check('collectWork.participating 含执行子代理B', participatingNames.includes('执行子代理B'), JSON.stringify(participatingNames));

  // 已完成任务 doneRowHtml 追加代理名列表。
  const tDone = {
    id: 'desk-done', title: '已完成多代理任务', project: 'P', conversation: '', status: 'completed', summary: '',
    percent: 100, activeMs: 7 * 60000, actualMin: 7, remainingMin: 0, estimateMin: 7,
    updatedAt: now, fileMtime: now, lastActivityAt: now, completedAt: '10:07',
    history: [],
    steps: [
      makeStep('d1', 'done', { agent: '执行子代理A', estimateMin: 3, actualMin: 3 }),
      makeStep('d2', 'done', { agent: '执行子代理B', estimateMin: 4, actualMin: 4 }),
    ],
    agents: [{ name: '执行子代理A', status: 'completed' }, { name: '执行子代理B', status: 'completed' }],
  };
  check('桌面 __qbRemain 导出 doneRowHtml', typeof Q.doneRowHtml === 'function');
  let doneRow = '';
  try {
    doneRow = typeof Q.doneRowHtml === 'function' ? Q.doneRowHtml(tDone) : '';
  } catch (e) { doneRow = ''; }
  check('doneRowHtml 已生成已完成行', !!doneRow, typeof doneRow === 'string' ? doneRow.slice(0, 120) : '');
  check('已完成行含执行子代理A', doneRow.includes('执行子代理A'));
  check('已完成行含执行子代理B', doneRow.includes('执行子代理B'));
}

// ───────────────────────── 第 3 部分：手机 mobile.html VM 渲染 ─────────────────────────
function loadMobile() {
  const html = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error('mobile.html 未找到内联 script');
  function makeEl(id) {
    return {
      id, innerHTML: '', textContent: '', value: '', hidden: false, disabled: false, dataset: {}, style: {}, className: '',
      classList: { toggle() {}, add() {}, remove() {} }, addEventListener() {}, closest() { return null; },
      getAttribute(name) { const k = String(name).replace(/^data-/, ''); return this.dataset[k] != null ? this.dataset[k] : null; },
      querySelector() { return null; }, querySelectorAll() { return []; },
    };
  }
  const els = new Map();
  const doc = {
    body: { dataset: {} }, hidden: false,
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    querySelector: () => makeEl('q'), querySelectorAll: () => [], addEventListener: () => {},
  };
  const sandbox = {
    console, document: doc,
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
  vm.runInContext(m[1], sandbox, { filename: 'mobile.html' });
  return { sandbox, doc };
}

function mobileChecks() {
  const { sandbox, doc } = loadMobile();
  const M = sandbox.__amMobile;
  check('手机 __amMobile 已暴露 renderCard/renderOverview/renderTaskDetail',
    !!M && typeof M.renderCard === 'function' && typeof M.renderOverview === 'function' && typeof M.renderTaskDetail === 'function',
    `renderCard=${typeof M && M.renderCard} renderOverview=${typeof M && M.renderOverview} renderTaskDetail=${typeof M && M.renderTaskDetail}`);
  if (!M) return;

  const now = Date.now();
  const oldMs = now - 3 * 60000;
  const tMob = {
    id: 'mob-ma', title: '手机多代理任务', project: 'P', conversation: '', status: 'running', summary: '',
    percent: 40, activeMs: 120000, remainingMin: 10, updatedAt: oldMs, fileMtime: oldMs, lastActivityAt: now,
    history: [],
    steps: [
      makeStep('x1', 'done', { agent: '主代理', estimateMin: 3 }),
      makeStep('a1', 'doing', { agent: '执行子代理A', estimateMin: 3, startedAtMs: now - 5000 }),
      makeStep('b1', 'doing', { agent: '执行子代理B', estimateMin: 4, startedAtMs: now - 5000 }),
    ],
    agents: [
      { name: '主代理', status: 'completed' },
      { name: '执行子代理A', status: 'running', phase: '扫描文件' },
      { name: '执行子代理B', status: 'running', phase: '编写报告' },
    ],
    activeRuns: [
      { runId: 'r-a', stepId: 'a1', agent: '执行子代理A', role: 'executor', phase: '扫描文件', progress: '', status: 'running', active: true, updatedAtMs: now, updatedAt: '刚刚' },
    ],
  };

  // 折叠卡
  const card = M.renderCard(tMob, now);
  check('手机折叠卡含执行子代理A', card.includes('执行子代理A'));
  check('手机折叠卡含执行子代理B', card.includes('执行子代理B'));
  check('手机折叠卡含阶段“扫描文件”', card.includes('扫描文件'));
  check('手机折叠卡含“最后活动”', card.includes('最后活动'));
  check('手机折叠卡含“台账更新”', card.includes('台账更新'));

  // 概览卡
  M.renderOverview(tMob, now, now, [tMob], 'mob-ma');
  const ovHtml = doc.getElementById('overview').innerHTML || '';
  check('手机概览含执行子代理A', ovHtml.includes('执行子代理A'));
  check('手机概览含执行子代理B', ovHtml.includes('执行子代理B'));

  // 详情
  M.renderTaskDetail(tMob, now, now, [tMob], 'mob-ma');
  const detailHtml = doc.getElementById('detail').innerHTML || '';
  check('手机详情含执行子代理A', detailHtml.includes('执行子代理A'));
  check('手机详情含执行子代理B', detailHtml.includes('执行子代理B'));
  check('手机详情含阶段“扫描文件”', detailHtml.includes('扫描文件'));
  check('手机详情含“参与代理”', detailHtml.includes('参与代理'));
  check('手机详情含“最后活动”', detailHtml.includes('最后活动'));
  check('手机详情含“台账更新”', detailHtml.includes('台账更新'));

  // taskAgents 导出
  check('__amMobile 导出 taskAgents', typeof M.taskAgents === 'function');
  if (typeof M.taskAgents === 'function') {
    const ag = M.taskAgents(tMob);
    const names = ag.map((a) => a.name);
    check('taskAgents 返回主代理', names.includes('主代理'), JSON.stringify(names));
    check('taskAgents 返回执行子代理A', names.includes('执行子代理A'), JSON.stringify(names));
    check('taskAgents 返回执行子代理B', names.includes('执行子代理B'), JSON.stringify(names));
  }

  // syncText：旧 syncedAt + 新 lastSeenAt。
  check('__amMobile 导出 syncText', typeof M.syncText === 'function');
  if (typeof M.syncText === 'function') {
    const res = M.syncText({ syncedAt: oldMs, lastSeenAt: now, user: { name: 'u' } }, now);
    check('sync 文案含“电脑端在线 · 最近在线”', String(res.sync || '').includes('电脑端在线 · 最近在线'), JSON.stringify(res));
    check('who 文案含“数据最后变化于”', String(res.who || '').includes('数据最后变化于'), JSON.stringify(res));
    check('sync/who 不含“数据同步于”', !String(res.sync || '').includes('数据同步于') && !String(res.who || '').includes('数据同步于'), JSON.stringify(res));
  }

  return { M, sandbox };
}

// ───────────────────────── 第 4 部分：真实 monitor → 真实 cloud（旧 syncedAt / 新 lastSeenAt）─────────────────────────
async function runCloudScenario(mobile) {
  const KEY = 'multi-agent-key';
  const TOKEN = 'multi-agent-token';
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ma-cloud-'));
  const monitorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ma-cloud-mon-'));

  const authServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/v1/verify' && body.token === TOKEN && body.app === 'agent-monitor') {
        return json(200, { ok: true, user: { id: 'u-ma', name: '多代理验收用户', role: 'admin', mustChangePassword: false } });
      }
      return json(401, { ok: false, error: 'invalid token' });
    });
  });
  await new Promise((r) => authServer.listen(0, '127.0.0.1', r));
  const authPort = authServer.address().port;
  const cloudPort = await freePort();
  const monitorPort = await freePort();
  const cloudBase = `http://127.0.0.1:${cloudPort}`;

  const cloudProc = spawn(process.execPath, [CLOUD], {
    env: {
      ...process.env,
      MONITOR_CLOUD_HOST: '127.0.0.1',
      MONITOR_CLOUD_PORT: String(cloudPort),
      MONITOR_CLOUD_DATA: cloudDir,
      MONITOR_SYNC_KEY: KEY,
      MONITOR_AUTH_URL: `http://127.0.0.1:${authPort}`,
      MONITOR_APP_ID: 'agent-monitor',
    },
    stdio: 'ignore',
  });
  const monitorProc = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: monitorDir,
      QB_MONITOR_PORT: String(monitorPort),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_PUSH_URL: cloudBase + '/api/v1/ingest',
      QB_MONITOR_PUSH_KEY: KEY,
    },
    stdio: 'ignore',
  });

  try {
    await waitFor(async () => (await fetch(cloudBase + '/api/v1/health')).ok, 8000, 100);

    const getState = async () => {
      const r = await fetch(cloudBase + '/api/v1/state', { headers: { Authorization: `Bearer ${TOKEN}` } });
      if (!r.ok) throw new Error('cloud state HTTP ' + r.status);
      return r.json();
    };

    // 首轮 ingest 后记录旧 syncedAt（receivedAt）。
    const state0 = await waitFor(async () => {
      const s = await getState();
      return s.syncedAt ? s : null;
    }, 10000, 200);
    const syncedAt0 = state0.syncedAt;

    // 等待 monitor 发心跳（monitor 推送周期 2s，无变化时 ≥3s 才发轻量心跳）：
    // 心跳只刷新 lastSeenAt，不改 syncedAt。
    await sleep(4000);
    const state1 = await getState();
    check('云端 lastSeenAt > 旧 syncedAt（心跳在线）', Number(state1.lastSeenAt) > Number(syncedAt0),
      `lastSeenAt=${state1.lastSeenAt} syncedAt=${syncedAt0}`);
    check('云端 syncedAt 保持旧值（未被心跳改写）', Number(state1.syncedAt) === Number(syncedAt0),
      `syncedAt=${state1.syncedAt} syncedAt0=${syncedAt0}`);

    // 把云端响应喂给手机 syncText 渲染。
    const { M } = mobile;
    if (M && typeof M.syncText === 'function') {
      const res = M.syncText(state1, Date.now());
      check('云端心跳场景 sync 含“电脑端在线 · 最近在线 刚刚”', String(res.sync || '').includes('电脑端在线 · 最近在线 刚刚'), JSON.stringify(res));
      check('云端心跳场景 who 含“数据最后变化于”', String(res.who || '').includes('数据最后变化于'), JSON.stringify(res));
      check('云端心跳场景不含“数据同步于”', !String(res.sync || '').includes('数据同步于') && !String(res.who || '').includes('数据同步于'), JSON.stringify(res));
    }
  } finally {
    monitorProc.kill();
    cloudProc.kill();
    authServer.close();
    await sleep(300);
    fs.rmSync(cloudDir, { recursive: true, force: true });
    fs.rmSync(monitorDir, { recursive: true, force: true });
  }
}

async function main() {
  let real = null;
  try {
    real = await runRealMonitor();
  } catch (e) {
    console.error('真实 monitor 场景异常：', e);
  }
  try {
    desktopChecks();
    const mobile = mobileChecks();
    await runCloudScenario(mobile);
  } finally {
    if (real && real.monitorProc) { real.monitorProc.kill(); fs.rmSync(real.monitorDir, { recursive: true, force: true }); }
  }

  console.log(`\n多代理显示契约自检汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
  // 显式退出：避免 fetch keep-alive 子进程句柄拖住事件循环。
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('\n多代理显示契约测试异常：', e); process.exit(1); });
