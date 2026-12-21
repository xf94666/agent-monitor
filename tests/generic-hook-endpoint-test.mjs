#!/usr/bin/env node
// 通用 Hooks 端点测试：来源隔离临时目录 + 独立 monitor 子进程 + 动态空闲端口。
// 覆盖：/api/hooks/<source> 通用路由（未知源 400）、原始事件名与标准事件名都可用、
// 响应 event 保持原始事件名且 canonical 为标准化结果、run 文件前缀/phase/progress/status、
// 旧端点 /api/hooks/doubao-work 行为回归、敏感字段不出现在响应与 run JSON。
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOOK_SOURCES } from '../hooks/sources.mjs';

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

async function postHook(base, sourceId, payload) {
  const res = await fetch(`${base}/api/hooks/${sourceId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text, cacheControl: res.headers.get('cache-control') || '' };
}

function runFileOf(dir, taskId, sessionId, prefix) {
  const runId = prefix + crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 12);
  return { runId, file: path.join(dir, 'runs', taskId, `${runId}.json`) };
}
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function stateTask(state, id) { return (state.json.tasks || []).find((t) => t.id === id); }

const SENSITIVE = {
  prompt: 'SECRET_PROMPT',
  tool_input: { secret: 'TOOL_INPUT_SECRET' },
  tool_response: 'TOOL_RESPONSE_SECRET',
  last_assistant_message: 'SECRET_ANSWER',
};
const SENSITIVE_MARKS = ['SECRET_PROMPT', 'TOOL_INPUT_SECRET', 'TOOL_RESPONSE_SECRET', 'SECRET_ANSWER'];

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-generic-hooks-'));
  let mon;
  try {
    mon = await startMonitor(tmp);
    const base = mon.base;

    // 任务 A：project = agent-monitor（cwd 命中用）
    const A = startTask(tmp, { title: '通用 Hooks 任务 A', project: 'agent-monitor' });
    check('CLI start 创建任务 A', A.r.status === 0 && !!A.id, A.r.stdout + A.r.stderr);

    // ── 用例 1：/api/hooks/trae + 原始事件名 UserPromptSubmit ──
    const sess1 = 'generic-trae-sess-1';
    const r1 = await postHook(base, 'trae', {
      event: 'UserPromptSubmit',
      session_id: sess1,
      cwd: MONITOR_CWD,
      ...SENSITIVE,
    });
    check('用例1：200 + event 保持原始事件名 + canonical=prompt',
      r1.status === 200 && r1.json.ok === true && r1.json.event === 'UserPromptSubmit' && r1.json.canonical === 'prompt', JSON.stringify(r1.json));
    check('用例1：source=trae + matched:true + taskId', r1.json.source === 'trae' && r1.json.matched === true && r1.json.taskId === A.id, JSON.stringify(r1.json));
    const rf1 = runFileOf(tmp, A.id, sess1, 'trae-');
    check('用例1：runId 为 trae-<sha1前12>', r1.json.runId === rf1.runId && /^trae-[0-9a-f]{12}$/.test(r1.json.runId), JSON.stringify(r1.json));
    check('用例1：run 文件存在', fs.existsSync(rf1.file), rf1.file);
    const rec1 = readJsonSafe(rf1.file);
    check('用例1：run 记录 phase=Trae · 接收任务 且 status=running',
      rec1 && rec1.phase === 'Trae · 接收任务' && rec1.progress === '收到新输入' && rec1.status === 'running', JSON.stringify(rec1));
    check('用例1：run 记录 source=trae / event=prompt / agent/role',
      rec1 && rec1.source === 'trae' && rec1.event === 'prompt' && rec1.agent === 'Trae' && rec1.role === 'trae'
      && rec1.stepId === 's1' && rec1.lastError === '' && rec1.errorCount === 0, JSON.stringify(rec1));
    check('用例1：响应带 Cache-Control: no-store', r1.cacheControl === 'no-store', r1.cacheControl);
    let state = await apiGet(base, '/api/state');
    let ta = stateTask(state, A.id);
    check('用例1：state 中任务有 1 个活跃 run', ta && ta.activeRuns && ta.activeRuns.length === 1 && ta.activeRuns[0].active === true, JSON.stringify(ta && ta.activeRuns));

    // ── 用例 2：标准事件名 tool_end（不经 aliases）也能驱动同一套文案 ──
    const r2 = await postHook(base, 'trae', { event: 'tool_end', session_id: sess1, cwd: MONITOR_CWD, tool_name: 'Edit' });
    check('用例2：tool_end matched 且 canonical=tool_end',
      r2.status === 200 && r2.json.matched === true && r2.json.event === 'tool_end' && r2.json.canonical === 'tool_end', JSON.stringify(r2.json));
    const rec2 = readJsonSafe(rf1.file);
    check('用例2：phase=Trae · 工具完成 / progress=Edit 已完成',
      rec2 && rec2.phase === 'Trae · 工具完成' && rec2.progress === 'Edit 已完成' && rec2.status === 'running' && rec2.event === 'tool_end', JSON.stringify(rec2));

    // ── 用例 3：Stop（原始事件名）→ turn_end，status done ──
    const r3 = await postHook(base, 'trae', { event: 'Stop', session_id: sess1, cwd: MONITOR_CWD, ...SENSITIVE });
    check('用例3：Stop matched 且 canonical=turn_end / status=done',
      r3.status === 200 && r3.json.matched === true && r3.json.event === 'Stop' && r3.json.canonical === 'turn_end' && r3.json.status === 'done', JSON.stringify(r3.json));
    const rec3 = readJsonSafe(rf1.file);
    check('用例3：run 记录 status=done / phase=Trae · 本轮结束 / event=turn_end',
      rec3 && rec3.status === 'done' && rec3.phase === 'Trae · 本轮结束' && rec3.event === 'turn_end', JSON.stringify(rec3));
    state = await apiGet(base, '/api/state');
    ta = stateTask(state, A.id);
    check('用例3：Stop 后任务无活跃 run', ta && Array.isArray(ta.activeRuns) && ta.activeRuns.length === 0, JSON.stringify(ta && ta.activeRuns));

    // ── 用例 4：未知源 → 400 unknown source ──
    const r4 = await postHook(base, 'unknown-app', { event: 'prompt', session_id: 'sess-unknown-app' });
    check("用例4：未知 source → 400 且 error='unknown source'", r4.status === 400 && r4.json.ok === false && r4.json.error === 'unknown source', `${r4.status} ${r4.text}`);

    // ── 用例 5：trae 有 SessionStart 别名但无该标准事件映射 → 400 invalid event ──
    check('注册表前提：trae 的 SessionStart 别名映射到 session_start', HOOK_SOURCES.trae.aliases.SessionStart === 'session_start'
      && HOOK_SOURCES.trae.events.session_start == null, JSON.stringify(HOOK_SOURCES.trae.aliases));
    const r5 = await postHook(base, 'trae', { event: 'SessionStart', session_id: 'generic-trae-session-start', cwd: MONITOR_CWD });
    check("用例5：SessionStart → 400 invalid event", r5.status === 400 && r5.json.error === 'invalid event', `${r5.status} ${r5.text}`);
    check('用例5：未写入 session_start 对应的 run 文件', !fs.existsSync(runFileOf(tmp, A.id, 'generic-trae-session-start', 'trae-').file));

    // ── 用例 6：旧端点 /api/hooks/doubao-work 仍走同一路由且响应/前缀不变 ──
    const sessD = 'generic-doubao-sess-1';
    const r6 = await postHook(base, 'doubao-work', { event: 'UserPromptSubmit', session_id: sessD, cwd: MONITOR_CWD, ...SENSITIVE });
    check('用例6：豆包旧端点 200 + source=doubao-work + matched',
      r6.status === 200 && r6.json.source === 'doubao-work' && r6.json.event === 'UserPromptSubmit' && r6.json.canonical === 'prompt' && r6.json.matched === true && r6.json.taskId === A.id,
      JSON.stringify(r6.json));
    const rf6 = runFileOf(tmp, A.id, sessD, 'doubao-work-');
    check('用例6：runId 为 doubao-work-<sha1前12>', r6.json.runId === rf6.runId && /^doubao-work-[0-9a-f]{12}$/.test(r6.json.runId), JSON.stringify(r6.json));
    const rec6 = readJsonSafe(rf6.file);
    check('用例6：phase=豆包工作 · 接收任务 且 agent/role/source/event 正确',
      rec6 && rec6.phase === '豆包工作 · 接收任务' && rec6.progress === '收到新输入' && rec6.status === 'running'
      && rec6.agent === '豆包工作' && rec6.role === 'doubao-work' && rec6.source === 'doubao-work' && rec6.event === 'prompt', JSON.stringify(rec6));

    // ── 用例 7：敏感字段不出现在任何响应与 run JSON ──
    const allRunText = [rec1, rec2, rec3, rec6].map((r) => JSON.stringify(r)).join('\n');
    const allRespText = r1.text + r2.text + r3.text + r6.text;
    check('用例7：所有响应不含敏感字段值', SENSITIVE_MARKS.every((m) => !allRespText.includes(m)), allRespText.slice(0, 300));
    check('用例7：所有 run 记录不含敏感字段值', SENSITIVE_MARKS.every((m) => !allRunText.includes(m)), allRunText.slice(0, 300));
    const runRecords = [rf1.file, rf6.file].map(readJsonSafe).filter(Boolean);
    const keyLeaks = runRecords.flatMap((r) => Object.keys(r).filter((k) => Object.prototype.hasOwnProperty.call(SENSITIVE, k)));
    check('用例7：run 记录不含敏感字段名（prompt/tool_input/tool_response/last_assistant_message）',
      runRecords.length === 2 && keyLeaks.length === 0, JSON.stringify(keyLeaks));

    // ── 用例 8：通用路由的其余校验保持不变 ──
    const g8 = await fetch(base + '/api/hooks/trae', { method: 'GET' });
    check('用例8：GET → 405', g8.status === 405, String(g8.status));
    const bad8 = await fetch(base + '/api/hooks/trae', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not-json{' });
    const bad8Text = await bad8.text();
    check('用例8：坏 JSON → 400 bad json', bad8.status === 400 && bad8Text.includes('bad json'), `${bad8.status} ${bad8Text}`);
    const big = JSON.stringify({ event: 'prompt', session_id: 'generic-big', cwd: MONITOR_CWD, pad: 'x'.repeat(33000) });
    const bigRes = await fetch(base + '/api/hooks/trae', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
    const bigJson = await bigRes.json().catch(() => ({}));
    check('用例8：超过 32768 字节 → 400 payload too large', bigRes.status === 400 && bigJson.error === 'payload too large', `${bigRes.status} ${JSON.stringify(bigJson)}`);
    const r8 = await postHook(base, 'trae', { event: 'prompt' });
    check("用例8：缺 session_id → 400 invalid session_id", r8.status === 400 && r8.json.error === 'invalid session_id', `${r8.status} ${r8.text}`);
  } finally {
    stopMonitor(mon);
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n通用 Hooks 端点测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：' + (e && e.stack || e)); process.exit(1); });
