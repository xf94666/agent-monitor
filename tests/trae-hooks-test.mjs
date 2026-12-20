#!/usr/bin/env node
// Trae CN 原生 Hooks 活动上报接口测试：隔离临时目录 + 独立 monitor 子进程 + 动态空闲端口。
// 覆盖：cwd/workspace_roots 命中落盘、事件映射（PreToolUse/PostToolUse/Stop）、Stop 后不再活跃、
// 未命中不落盘、参数校验、同会话切换任务时旧 run 关闭、以及豆包工作端点回归。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const MONITOR = path.join(ROOT, 'monitor.mjs');
const MONITOR_CWD = 'D:\\Code\\Project\\vibe\\agent-monitor';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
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

function envFor(dir, port) {
  const e = { ...process.env, QB_AGENT_MONITOR_DIR: dir, QB_MONITOR_NO_WINDOW: '1' };
  if (port) e.QB_MONITOR_PORT = String(port);
  e.QB_MONITOR_NO_PROGRESS_MS = '300';
  e.QB_MONITOR_STALL_MS = '700';
  delete e.AGENT_MONITOR_TASK_ID;
  delete e.AGENT_MONITOR_CONVERSATION;
  delete e.AGENT_MONITOR_STEP_ID;
  delete e.AGENT_MONITOR_PORT;
  return e;
}

function runCli(args, dir) {
  return spawnSync(process.execPath, [CLI, ...args], { env: envFor(dir), encoding: 'utf8' });
}

function startTask(dir, { title, project, conversation, step = '第一步' } = {}) {
  const args = ['start', title, '--step', step];
  if (project) args.push('--project', project);
  if (conversation) args.push('--conversation', conversation);
  const r = runCli(args, dir);
  const id = (String(r.stdout).match(/已创建任务\s+(\S+)/) || [])[1] || '';
  return { r, id };
}

async function startMonitor(dir) {
  const port = await freePort();
  const mon = spawn(process.execPath, [MONITOR], { env: envFor(dir, port), stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => (await fetch(base + '/api/health')).ok);
  return { mon, base, dir };
}
function stopMonitor(m) { try { m && m.mon && m.mon.kill(); } catch {} }

async function apiGet(base, p) {
  const res = await fetch(base + p);
  return { status: res.status, json: await res.json() };
}

const TRAE_PATH = '/api/hooks/trae';
const DOUBAO_PATH = '/api/hooks/doubao-work';

async function postHook(base, payload, hookPath = TRAE_PATH) {
  const res = await fetch(base + hookPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, cacheControl: res.headers.get('cache-control') || '' };
}

function runFileOf(dir, taskId, sessionId, prefix = 'trae-') {
  const runId = prefix + crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 12);
  return { runId, file: path.join(dir, 'runs', taskId, `${runId}.json`) };
}
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function stateTask(state, id) { return (state.json.tasks || []).find((t) => t.id === id); }
function allRunFiles(dir) {
  const runsDir = path.join(dir, 'runs');
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir).flatMap((d) => {
    try { return fs.readdirSync(path.join(runsDir, d)).map((f) => path.join(d, f)); } catch { return []; }
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trae-hooks-'));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trae-hooks-empty-'));
  let mon, mon2;
  try {
    mon = await startMonitor(tmp);
    const base = mon.base;

    // 任务 A：project = agent-monitor（cwd 命中用）
    const A = startTask(tmp, { title: 'Trae Hooks 任务 A', project: 'agent-monitor' });
    check('CLI start 创建任务 A', A.r.status === 0 && !!A.id, A.r.stdout + A.r.stderr);

    // ── 用例 1：cwd 命中，写入 runs 心跳，敏感字段不落盘 ──
    const sess1 = 'trae-sess-1';
    const r1 = await postHook(base, {
      event: 'UserPromptSubmit',
      session_id: sess1,
      cwd: MONITOR_CWD,
      prompt: 'SECRET_PROMPT',
      tool_input: { secret: 'TOOL_INPUT_SECRET' },
      tool_response: 'TOOL_RESPONSE_SECRET',
      last_assistant_message: 'SECRET_ANSWER',
    });
    check('用例1：200 + matched:true + taskId', r1.status === 200 && r1.json.ok === true && r1.json.matched === true && r1.json.taskId === A.id, JSON.stringify(r1.json));
    check('用例1：响应 source=trae 且 status=running', r1.json.source === 'trae' && r1.json.status === 'running', JSON.stringify(r1.json));
    const rf1 = runFileOf(tmp, A.id, sess1);
    check('用例1：runId 为 trae-<sha1前12>', r1.json.runId === rf1.runId && /^trae-[0-9a-f]{12}$/.test(r1.json.runId), JSON.stringify(r1.json));
    check('用例1：run 文件存在', fs.existsSync(rf1.file), rf1.file);
    const rec1 = readJsonSafe(rf1.file);
    check('用例1：run 记录 agent/role/stepId/phase/progress/status',
      rec1 && rec1.agent === 'Trae' && rec1.role === 'trae' && rec1.stepId === 's1'
      && rec1.phase === 'Trae · 接收任务' && rec1.progress === '收到新输入' && rec1.status === 'running'
      && rec1.lastError === '' && rec1.errorCount === 0,
      JSON.stringify(rec1));
    check('用例1：run 文件不含敏感内容', rec1 && !JSON.stringify(rec1).includes('SECRET_PROMPT') && !JSON.stringify(rec1).includes('TOOL_INPUT_SECRET') && !JSON.stringify(rec1).includes('TOOL_RESPONSE_SECRET') && !JSON.stringify(rec1).includes('SECRET_ANSWER'), JSON.stringify(rec1));
    check('用例1：响应文本不含敏感内容', !r1.text.includes('SECRET_PROMPT') && !r1.text.includes('TOOL_INPUT_SECRET') && !r1.text.includes('SECRET_ANSWER'), r1.text);
    check('用例1：响应带 Cache-Control: no-store', r1.cacheControl === 'no-store', r1.cacheControl);

    let state = await apiGet(base, '/api/state');
    let ta = stateTask(state, A.id);
    check('用例1：state 中任务有 1 个活跃 run', ta && ta.activeRuns && ta.activeRuns.length === 1 && ta.activeRuns[0].active === true, JSON.stringify(ta && ta.activeRuns));
    check('用例1：agents 含 Trae', ((ta && ta.agents) || []).some((a) => a.name === 'Trae'), JSON.stringify(((ta && ta.agents) || []).map((a) => a.name)));

    // ── 用例 2：PreToolUse / PostToolUse 的 progress 带工具名 ──
    const r2a = await postHook(base, { event: 'PreToolUse', session_id: sess1, cwd: MONITOR_CWD, tool_name: 'read_file' });
    check('用例2：PreToolUse matched running', r2a.status === 200 && r2a.json.matched === true && r2a.json.status === 'running', JSON.stringify(r2a.json));
    const rec2a = readJsonSafe(rf1.file);
    check('用例2：PreToolUse phase/progress 含工具名', rec2a && rec2a.phase === 'Trae · 调用工具' && rec2a.progress === '调用 read_file', JSON.stringify(rec2a));

    const r2b = await postHook(base, { event: 'PostToolUse', session_id: sess1, cwd: MONITOR_CWD, tool_name: 'grep' });
    check('用例2：PostToolUse matched running', r2b.status === 200 && r2b.json.matched === true && r2b.json.status === 'running', JSON.stringify(r2b.json));
    const rec2b = readJsonSafe(rf1.file);
    check('用例2：PostToolUse phase/progress 含「已完成」', rec2b && rec2b.phase === 'Trae · 工具完成' && rec2b.progress === 'grep 已完成', JSON.stringify(rec2b));

    const r2c = await postHook(base, { event: 'PostToolUse', session_id: sess1, cwd: MONITOR_CWD });
    const rec2c = readJsonSafe(rf1.file);
    check('用例2：无 tool_name 时 progress 回退为「工具已完成」', r2c.json.matched === true && rec2c && rec2c.progress === '工具已完成', JSON.stringify(rec2c));

    // ── 用例 3：Stop 后 run status=done，且任务不再有活跃 run ──
    const r3 = await postHook(base, { event: 'Stop', session_id: sess1, cwd: MONITOR_CWD, last_assistant_message: 'SECRET_ANSWER' });
    check('用例3：Stop matched 且 status done', r3.status === 200 && r3.json.matched === true && r3.json.status === 'done', JSON.stringify(r3.json));
    const rec3 = readJsonSafe(rf1.file);
    check('用例3：run 记录 status done / phase 本轮结束', rec3 && rec3.status === 'done' && rec3.phase === 'Trae · 本轮结束' && rec3.progress === '本轮结束', JSON.stringify(rec3));
    check('用例3：Stop 响应与 run 不含敏感内容', !r3.text.includes('SECRET_ANSWER') && !JSON.stringify(rec3).includes('SECRET_ANSWER'), r3.text);
    state = await apiGet(base, '/api/state');
    ta = stateTask(state, A.id);
    check('用例3：Stop 后任务无活跃 run', ta && Array.isArray(ta.activeRuns) && ta.activeRuns.length === 0, JSON.stringify(ta && ta.activeRuns));

    // ── 用例 3b：cwd 缺省时回退 workspace_roots[0] ──
    const sessWs = 'trae-sess-ws';
    const r3b = await postHook(base, { event: 'UserPromptSubmit', session_id: sessWs, workspace_roots: [MONITOR_CWD] });
    check('用例3b：workspace_roots 回退命中 A', r3b.status === 200 && r3b.json.matched === true && r3b.json.taskId === A.id, JSON.stringify(r3b.json));
    const rec3b = readJsonSafe(runFileOf(tmp, A.id, sessWs).file);
    check('用例3b：回退命中的 run 已写入', rec3b && rec3b.status === 'running' && rec3b.phase === 'Trae · 接收任务', JSON.stringify(rec3b));
    await postHook(base, { event: 'Stop', session_id: sessWs, workspace_roots: [MONITOR_CWD] });

    // ── 用例 4：未命中（陌生 cwd / 无会话关联 / 无任务指针）返回 matched:false 且不落盘 ──
    mon2 = await startMonitor(tmp2);
    const r4 = await postHook(mon2.base, { event: 'UserPromptSubmit', session_id: 'trae-sess-unknown', cwd: 'D:\\Code\\Project\\vibe\\some-other', prompt: 'SECRET_PROMPT' });
    check('用例4：未命中 matched:false', r4.status === 200 && r4.json.ok === true && r4.json.source === 'trae' && r4.json.matched === false, JSON.stringify(r4.json));
    check('用例4：未产生 run 文件', allRunFiles(tmp2).length === 0, JSON.stringify(allRunFiles(tmp2)));
    check('用例4：未产生任务文件', !fs.existsSync(path.join(tmp2, 'tasks')) || fs.readdirSync(path.join(tmp2, 'tasks')).length === 0);

    // ── 用例 5：参数校验 ──
    const g5 = await fetch(base + TRAE_PATH, { method: 'GET' });
    check('用例5：GET → 405', g5.status === 405, String(g5.status));
    const bad5 = await fetch(base + TRAE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not-json{' });
    const bad5Text = await bad5.text();
    check('用例5：坏 JSON → 400 bad json', bad5.status === 400 && bad5Text.includes('bad json'), `${bad5.status} ${bad5Text}`);
    const arr5 = await fetch(base + TRAE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '[1,2,3]' });
    check('用例5：非对象 body → 400', arr5.status === 400, String(arr5.status));
    let r5 = await postHook(base, { event: 'NotAnEvent', session_id: 'trae-sess-x' });
    check('用例5：未知 event → 400 invalid event', r5.status === 400 && r5.json.error === 'invalid event', JSON.stringify(r5.json));
    r5 = await postHook(base, { event: 'UserPromptSubmit' });
    check('用例5：缺 session_id → 400 invalid session_id', r5.status === 400 && r5.json.error === 'invalid session_id', JSON.stringify(r5.json));
    r5 = await postHook(base, { event: 'UserPromptSubmit', session_id: 'x'.repeat(201) });
    check('用例5：session_id 超 200 → 400', r5.status === 400 && r5.json.error === 'invalid session_id', JSON.stringify(r5.json));
    // 指针兜底只对活跃任务生效：测试环境 STALL_MS=700，先刷新台账 mtime，避免任务被判 stalled 造成时序性失败。
    fs.utimesSync(path.join(tmp, 'tasks', `${A.id}.json`), new Date(), new Date());
    r5 = await postHook(base, { hook_event_name: 'PreToolUse', session_id: 'trae-sess-alias', cwd: 'D:\\Code\\Project\\vibe\\some-other', tool_name: 'x'.repeat(130) });
    const recAlias = readJsonSafe(runFileOf(tmp, A.id, 'trae-sess-alias').file);
    check('用例5：hook_event_name 别名可用且 tool_name 截断（当前任务指针兜底命中 A）',
      r5.status === 200 && r5.json.event === 'PreToolUse' && r5.json.matched === true && r5.json.taskId === A.id
      && recAlias && recAlias.progress === '调用 ' + 'x'.repeat(119) + '…', JSON.stringify(r5.json) + ' ' + JSON.stringify(recAlias));
    r5 = await postHook(mon2.base, { hook_event_name: 'PreToolUse', session_id: 'trae-sess-alias2', cwd: 'D:\\Code\\Project\\vibe\\some-other', tool_name: 'Read' });
    check('用例5：无任务时 hook_event_name 别名未命中返回 matched:false', r5.status === 200 && r5.json.event === 'PreToolUse' && r5.json.matched === false, JSON.stringify(r5.json));
    const big = JSON.stringify({ event: 'UserPromptSubmit', session_id: sess1, cwd: MONITOR_CWD, pad: 'x'.repeat(33000) });
    const bigRes = await fetch(base + TRAE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
    const bigJson = await bigRes.json().catch(() => ({}));
    check('用例5：超过 32768 字节 → 400 payload too large', bigRes.status === 400 && bigJson.error === 'payload too large', `${bigRes.status} ${JSON.stringify(bigJson)}`);

    // ── 用例 6：同 session 切换到另一任务，旧任务下的活跃 trae run 被关闭 ──
    const sess6 = 'trae-sess-switch';
    const r6a = await postHook(base, { event: 'UserPromptSubmit', session_id: sess6, cwd: MONITOR_CWD });
    check('用例6：会话先命中 A', r6a.status === 200 && r6a.json.matched === true && r6a.json.taskId === A.id, JSON.stringify(r6a.json));
    const rf6A = runFileOf(tmp, A.id, sess6);
    check('用例6：A 上活跃 run 已写入', readJsonSafe(rf6A.file)?.status === 'running', JSON.stringify(readJsonSafe(rf6A.file)));

    const B = startTask(tmp, { title: 'Trae Hooks 任务 B', project: 'other-project' });
    check('CLI start 创建任务 B', B.r.status === 0 && !!B.id, B.r.stdout + B.r.stderr);

    const r6b = await postHook(base, { event: 'UserPromptSubmit', session_id: sess6, cwd: 'D:\\Code\\Project\\vibe\\other-project' });
    check('用例6：同一 session 切换命中 B', r6b.status === 200 && r6b.json.matched === true && r6b.json.taskId === B.id, JSON.stringify(r6b.json));
    const rec6B = readJsonSafe(runFileOf(tmp, B.id, sess6).file);
    check('用例6：B 上活跃 run 已写入（agent Trae/role trae）', rec6B && rec6B.status === 'running' && rec6B.agent === 'Trae' && rec6B.role === 'trae', JSON.stringify(rec6B));
    const rec6A1 = readJsonSafe(rf6A.file);
    check('用例6：A 旧 run 被置 done 且 phase 为 Trae · 会话已切换', rec6A1 && rec6A1.status === 'done' && rec6A1.phase === 'Trae · 会话已切换', JSON.stringify(rec6A1));

    // ── 用例 7：豆包工作端点回归（行为与新增前一致） ──
    const sessD = 'doubao-sess-regress';
    const r7 = await postHook(base, { event: 'UserPromptSubmit', session_id: sessD, cwd: MONITOR_CWD, prompt: 'SECRET_PROMPT' }, DOUBAO_PATH);
    const rfD = runFileOf(tmp, A.id, sessD, 'doubao-work-');
    check('用例7：豆包端点仍生成 doubao-work-<sha1> runId', r7.status === 200 && r7.json.source === 'doubao-work' && r7.json.matched === true && r7.json.runId === rfD.runId && r7.json.taskId === A.id, JSON.stringify(r7.json));
    const recD = readJsonSafe(rfD.file);
    check('用例7：豆包 run 记录 agent/role/phase 不变', recD && recD.agent === '豆包工作' && recD.role === 'doubao-work' && recD.phase === '豆包工作 · 接收任务' && recD.status === 'running', JSON.stringify(recD));
    check('用例7：豆包链路仍不落盘敏感字段', recD && !JSON.stringify(recD).includes('SECRET_PROMPT'), JSON.stringify(recD));
  } finally {
    stopMonitor(mon2);
    stopMonitor(mon);
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nTrae Hooks 测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：' + (e && e.stack || e)); process.exit(1); });
