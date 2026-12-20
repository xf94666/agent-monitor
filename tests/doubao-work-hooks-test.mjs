#!/usr/bin/env node
// 豆包工作 Hooks 活动上报接口测试：隔离临时目录 + 独立 monitor 子进程 + 动态空闲端口。
// 覆盖：cwd 命中落盘、活跃 run 续命、Stop 后 done run 不再续命、未命中、参数校验、会话切换防残留。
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
function stopMonitor(m) { try { m.mon.kill(); } catch {} }

async function apiGet(base, p) {
  const res = await fetch(base + p);
  return { status: res.status, json: await res.json() };
}
async function postHook(base, payload) {
  const res = await fetch(base + '/api/hooks/doubao-work', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

function runFileOf(dir, taskId, sessionId) {
  const runId = 'doubao-work-' + crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 12);
  return { runId, file: path.join(dir, 'runs', taskId, `${runId}.json`) };
}
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}
function stateTask(state, id) { return state.json.tasks.find((t) => t.id === id); }

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-doubao-hooks-'));
  let mon;
  try {
    mon = await startMonitor(tmp);
    const base = mon.base;

    // 任务 A：project = agent-monitor（cwd 命中用）
    const A = startTask(tmp, { title: 'Hooks 测试任务 A', project: 'agent-monitor' });
    check('CLI start 创建任务 A', A.r.status === 0 && !!A.id, A.r.stdout + A.r.stderr);
    const taskFileA = path.join(tmp, 'tasks', `${A.id}.json`);

    // ── 用例 1：cwd 命中，活动写入 runs 心跳，敏感字段不落盘 ──
    const sess1 = 'sess-case1';
    const r1 = await postHook(base, {
      source: 'doubao-work',
      event: 'UserPromptSubmit',
      session_id: sess1,
      cwd: 'D:\\Code\\Project\\vibe\\agent-monitor',
      prompt: 'SECRET_PROMPT',
      tool_input: { secret: 'TOOL_INPUT_SECRET' },
    });
    check('用例1：响应 200 且 matched:true', r1.status === 200 && r1.json.ok === true && r1.json.matched === true && r1.json.taskId === A.id, JSON.stringify(r1.json));
    check('用例1：响应含 runId 且 status running', !!r1.json.runId && r1.json.status === 'running', JSON.stringify(r1.json));
    const rf1 = runFileOf(tmp, A.id, sess1);
    check('用例1：run 文件存在', fs.existsSync(rf1.file), rf1.file);
    const rec1 = readJsonSafe(rf1.file);
    check('用例1：run 记录 agent/role/status/phase', rec1 && rec1.agent === '豆包工作' && rec1.role === 'doubao-work' && rec1.status === 'running' && rec1.phase === '豆包工作 · 接收任务', JSON.stringify(rec1));
    check('用例1：run 文件不含敏感内容', rec1 && !JSON.stringify(rec1).includes('SECRET_PROMPT') && !JSON.stringify(rec1).includes('TOOL_INPUT_SECRET'), rf1.file);
    check('用例1：响应文本不含敏感内容', !r1.text.includes('SECRET_PROMPT') && !r1.text.includes('TOOL_INPUT_SECRET'), r1.text);

    let state = await apiGet(base, '/api/state');
    let ta = stateTask(state, A.id);
    check('用例1：state 中任务有 1 个活跃 run', ta && ta.activeRuns && ta.activeRuns.length === 1 && ta.activeRuns[0].active === true, JSON.stringify(ta && ta.activeRuns));
    const agentsA = (ta && ta.agents) || [];
    check('用例1：agents 含 豆包工作', agentsA.some((a) => a.name === '豆包工作'), JSON.stringify(agentsA.map((a) => a.name)));

    // ── 用例 2：台账与活跃 run mtime 改旧后，下一次心跳续命 ──
    const old = new Date(Date.now() - 10_000);
    fs.utimesSync(taskFileA, old, old);
    fs.utimesSync(rf1.file, old, old);
    state = await apiGet(base, '/api/state');
    let ta2 = stateTask(state, A.id);
    check('用例2：改旧后 noProgress/stalled 触发', ta2.noProgress === true && ta2.stalled === true, JSON.stringify({ noProgress: ta2.noProgress, stalled: ta2.stalled, status: ta2.status }));

    const r2 = await postHook(base, { event: 'PreToolUse', session_id: sess1, cwd: 'D:\\Code\\Project\\vibe\\agent-monitor', tool_name: 'read_file' });
    check('用例2：PreToolUse matched running', r2.status === 200 && r2.json.matched === true && r2.json.status === 'running', JSON.stringify(r2.json));
    const rec2 = readJsonSafe(rf1.file);
    check('用例2：phase/progress 为调用工具', rec2.phase === '豆包工作 · 调用工具' && rec2.progress === '调用 read_file', JSON.stringify(rec2));
    state = await apiGet(base, '/api/state');
    ta2 = stateTask(state, A.id);
    check('用例2：续命后 noProgress=false 且不再 stalled', ta2.noProgress === false && ta2.status !== 'stalled', JSON.stringify({ noProgress: ta2.noProgress, status: ta2.status }));

    // ── 用例 3：Stop 后 done run 不再续命 ──
    const r3a = await postHook(base, { event: 'PostToolUse', session_id: sess1, cwd: 'D:\\Code\\Project\\vibe\\agent-monitor', tool_name: 'read_file' });
    check('用例3：PostToolUse matched', r3a.status === 200 && r3a.json.matched === true, JSON.stringify(r3a.json));
    const r3b = await postHook(base, { event: 'Stop', session_id: sess1, cwd: 'D:\\Code\\Project\\vibe\\agent-monitor', last_assistant_message: 'SECRET_ANSWER' });
    check('用例3：Stop matched 且 status done', r3b.status === 200 && r3b.json.matched === true && r3b.json.status === 'done', JSON.stringify(r3b.json));
    const rec3 = readJsonSafe(rf1.file);
    check('用例3：run 状态 done、phase 本轮结束', rec3.status === 'done' && rec3.phase === '豆包工作 · 本轮结束' && rec3.progress === '本轮结束', JSON.stringify(rec3));
    check('用例3：run 文件不含 SECRET_ANSWER', !JSON.stringify(rec3).includes('SECRET_ANSWER'), rf1.file);
    check('用例3：响应不含 SECRET_ANSWER', !r3b.text.includes('SECRET_ANSWER'), r3b.text);

    fs.utimesSync(taskFileA, old, old);
    state = await apiGet(base, '/api/state');
    const ta3 = stateTask(state, A.id);
    check('用例3：done run 不再续命，noProgress/stalled 触发', ta3.noProgress === true && ta3.stalled === true && ta3.activeRuns.length === 0, JSON.stringify({ noProgress: ta3.noProgress, stalled: ta3.stalled, activeRuns: ta3.activeRuns.length }));

    // ── 用例 3b：真实插件上报脚本 → 真实 monitor 接口（联合契约验证） ──
    const pluginScript = path.join(ROOT, 'doubao-work-plugin', 'com.doubao', 'hooks', 'scripts', 'report-activity.mjs');
    const port = new URL(base).port;
    const runPlugin = (payload) => spawnSync(process.execPath, [pluginScript], {
      env: { ...process.env, AGENT_MONITOR_PORT: port },
      input: JSON.stringify(payload),
      encoding: 'utf8',
      timeout: 10000,
    });
    const sess7 = 'sess-plugin-e2e';
    const p7a = runPlugin({
      session_id: sess7, hook_event_name: 'UserPromptSubmit', cwd: 'D:\\Code\\Project\\vibe\\agent-monitor',
      prompt: 'SECRET_PLUGIN_PROMPT', tool_input: { secret: 'PLUGIN_TOOL_SECRET' },
    });
    check('用例3b：插件脚本 exit 0 且 stdout 为空', p7a.status === 0 && p7a.stdout === '', `status=${p7a.status} stdout=${p7a.stdout}`);
    const rf7 = runFileOf(tmp, A.id, sess7);
    let rec7 = readJsonSafe(rf7.file);
    check('用例3b：插件上报已写入 A 的 runs 心跳', rec7 && rec7.status === 'running' && rec7.phase === '豆包工作 · 接收任务' && rec7.agent === '豆包工作', JSON.stringify(rec7));
    check('用例3b：插件链路不落盘敏感字段', rec7 && !JSON.stringify(rec7).includes('SECRET_PLUGIN_PROMPT') && !JSON.stringify(rec7).includes('PLUGIN_TOOL_SECRET'), JSON.stringify(rec7));
    const p7b = runPlugin({ session_id: sess7, hook_event_name: 'Stop', cwd: 'D:\\Code\\Project\\vibe\\agent-monitor', last_assistant_message: 'SECRET_PLUGIN_LAST' });
    check('用例3b：插件 Stop 脚本 exit 0 且 stdout 为空', p7b.status === 0 && p7b.stdout === '', `status=${p7b.status} stdout=${p7b.stdout}`);
    rec7 = readJsonSafe(rf7.file);
    check('用例3b：插件 Stop 后 run 置 done 且不含隐私', rec7 && rec7.status === 'done' && !JSON.stringify(rec7).includes('SECRET_PLUGIN_LAST'), JSON.stringify(rec7));

    // ── 用例 4：未命中任务返回 matched:false，不产生 run/task 文件（独立空目录 monitor） ──
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'am-doubao-hooks-empty-'));
    const mon2 = await startMonitor(tmp2);
    try {
      const r4 = await postHook(mon2.base, { event: 'UserPromptSubmit', session_id: 'sess-unknown', cwd: 'D:\\Code\\Project\\vibe\\some-other', prompt: 'x' });
      check('用例4：未命中 matched:false', r4.status === 200 && r4.json.ok === true && r4.json.matched === false, JSON.stringify(r4.json));
      const runsDir = path.join(tmp2, 'runs');
      const runFiles = fs.existsSync(runsDir) ? fs.readdirSync(runsDir).flatMap((d) => fs.readdirSync(path.join(runsDir, d))) : [];
      check('用例4：未产生 run 文件', runFiles.length === 0, JSON.stringify(runFiles));
      check('用例4：未产生任务文件', fs.readdirSync(path.join(tmp2, 'tasks')).length === 0);
    } finally {
      stopMonitor(mon2);
      try { fs.rmSync(tmp2, { recursive: true, force: true }); } catch {}
    }

    // ── 用例 5：参数校验 ──
    let r5 = await postHook(base, { event: 'UserPromptSubmit' });
    check('用例5：缺 session_id → 400', r5.status === 400 && r5.json.ok === false, JSON.stringify(r5.json));
    r5 = await postHook(base, { event: 'NotAnEvent', session_id: 'sess-x' });
    check('用例5：未知 event → 400', r5.status === 400 && r5.json.error === 'invalid event', JSON.stringify(r5.json));
    const g5 = await fetch(base + '/api/hooks/doubao-work', { method: 'GET' });
    check('用例5：GET → 405', g5.status === 405, String(g5.status));
    const bad = await fetch(base + '/api/hooks/doubao-work', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: 'not-json{' });
    const badText = await bad.text();
    check('用例5：坏 JSON → 400', bad.status === 400, `${bad.status} ${badText}`);
    const r5b = await postHook(base, {
      event: 'UserPromptSubmit',
      session_id: sess1,
      cwd: 'D:\\Code\\Project\\vibe\\agent-monitor',
      tool_name: 'x'.repeat(130),
      prompt: 'SECRET_PROMPT',
      tool_response: 'TOOL_RESPONSE_SECRET',
      last_assistant_message: 'SECRET_ANSWER',
    });
    check('用例5：额外敏感字段被忽略仍 matched', r5b.status === 200 && r5b.json.matched === true, JSON.stringify(r5b.json));
    const rec5 = readJsonSafe(rf1.file);
    check('用例5：run 记录不含敏感内容', !JSON.stringify(rec5).includes('SECRET_PROMPT') && !JSON.stringify(rec5).includes('TOOL_RESPONSE_SECRET') && !JSON.stringify(rec5).includes('SECRET_ANSWER'), JSON.stringify(rec5));

    // ── 用例 6：会话切换：同一 session 切到任务 B，A 旧 run 置 done ──
    const sess6 = 'sess-switch-1';
    const r6a = await postHook(base, { event: 'UserPromptSubmit', session_id: sess6, cwd: 'D:\\Code\\Project\\vibe\\agent-monitor' });
    check('用例6：会话先命中 A', r6a.status === 200 && r6a.json.matched === true && r6a.json.taskId === A.id, JSON.stringify(r6a.json));
    const rf6A = runFileOf(tmp, A.id, sess6);
    const rec6A0 = readJsonSafe(rf6A.file);
    check('用例6：A 上活跃 run 已写入', rec6A0 && rec6A0.status === 'running', JSON.stringify(rec6A0));

    const B = startTask(tmp, { title: 'Hooks 测试任务 B', project: 'other-project' });
    check('CLI start 创建任务 B', B.r.status === 0 && !!B.id, B.r.stdout + B.r.stderr);

    const r6b = await postHook(base, { event: 'UserPromptSubmit', session_id: sess6, cwd: 'D:\\Code\\Project\\vibe\\other-project' });
    check('用例6：同一 session 切换命中 B', r6b.status === 200 && r6b.json.matched === true && r6b.json.taskId === B.id, JSON.stringify(r6b.json));
    const rf6B = runFileOf(tmp, B.id, sess6);
    const rec6B = readJsonSafe(rf6B.file);
    check('用例6：B 上活跃 run 已写入', rec6B && rec6B.status === 'running' && rec6B.agent === '豆包工作', JSON.stringify(rec6B));
    const rec6A1 = readJsonSafe(rf6A.file);
    check('用例6：A 旧 run 被置 done（会话已切换）', rec6A1 && rec6A1.status === 'done' && rec6A1.phase === '豆包工作 · 会话已切换', JSON.stringify(rec6A1));

    // ── 用例 7：匹配优先级分支（task_id / conversation / byConversation / terminated 排除）与 Stop 后再激活 ──
    const C = startTask(tmp, { title: 'Hooks 任务 C', project: 'conv-project', conversation: 'sess-conv-1' });
    check('CLI start 创建任务 C（带 conversation）', C.r.status === 0 && !!C.id, C.r.stdout + C.r.stderr);
    let r7 = await postHook(base, { event: 'UserPromptSubmit', session_id: 'sess-conv-1', cwd: 'C:\\Users\\lenovo\\Doubao\\chats\\new-chat' });
    check('用例7：session_id 匹配 task.conversation 且优先于 cwd', r7.json.matched === true && r7.json.taskId === C.id, JSON.stringify(r7.json));
    check('用例7：conversation 命中写入 C 的 run', readJsonSafe(runFileOf(tmp, C.id, 'sess-conv-1').file)?.status === 'running');

    // byConversation 指针分支：临时目录的 .current-task.json 中追加仅由指针映射的 session
    const pointerFile = path.join(tmp, '.current-task.json');
    const pointerRaw = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    pointerRaw.byConversation = { ...(pointerRaw.byConversation || {}), 'sess-pointer-only': C.id };
    fs.writeFileSync(pointerFile, JSON.stringify(pointerRaw, null, 2), 'utf8');
    r7 = await postHook(base, { event: 'PreToolUse', session_id: 'sess-pointer-only', cwd: 'C:\\no-project-match', tool_name: 'Read' });
    check('用例7：pointer.byConversation 兜底匹配 C', r7.json.matched === true && r7.json.taskId === C.id, JSON.stringify(r7.json));

    const F = startTask(tmp, { title: 'Hooks 任务 F', project: 'explicit-proj' });
    check('CLI start 创建任务 F', F.r.status === 0 && !!F.id, F.r.stdout + F.r.stderr);
    r7 = await postHook(base, { event: 'UserPromptSubmit', task_id: F.id, session_id: 'sess-taskid-1', cwd: 'D:\\Code\\Project\\vibe\\agent-monitor' });
    check('用例7：task_id 优先于 cwd 命中 F', r7.json.matched === true && r7.json.taskId === F.id, JSON.stringify(r7.json));

    const G = startTask(tmp, { title: 'Hooks 待终止任务 G', project: 'terminated-proj' });
    check('CLI start 创建任务 G', G.r.status === 0 && !!G.id, G.r.stdout + G.r.stderr);
    const termRes = await fetch(base + '/api/terminate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: G.id }) });
    check('用例7：终止任务 G 成功', termRes.ok, String(termRes.status));
    r7 = await postHook(base, { event: 'UserPromptSubmit', session_id: 'sess-term-1', cwd: 'D:\\Code\\Project\\vibe\\terminated-proj' });
    check('用例7：terminated 任务被排除（不命中）', r7.json.matched === false, JSON.stringify(r7.json));

    const sessRe = 'sess-reactivate-1';
    r7 = await postHook(base, { event: 'UserPromptSubmit', session_id: sessRe, cwd: 'D:\\Code\\Project\\vibe\\other-project' });
    check('用例7：再激活前先命中 B 并 running', r7.json.matched === true && r7.json.taskId === B.id && r7.json.status === 'running', JSON.stringify(r7.json));
    const stopRe = await postHook(base, { event: 'Stop', session_id: sessRe, cwd: 'D:\\Code\\Project\\vibe\\other-project' });
    check('用例7：Stop 后 done', stopRe.json.status === 'done', JSON.stringify(stopRe.json));
    const againRe = await postHook(base, { event: 'UserPromptSubmit', session_id: sessRe, cwd: 'D:\\Code\\Project\\vibe\\other-project' });
    const recRe = readJsonSafe(runFileOf(tmp, B.id, sessRe).file);
    check('用例7：Stop 后新 UserPromptSubmit 重新激活为 running', againRe.json.status === 'running' && recRe && recRe.status === 'running' && recRe.phase === '豆包工作 · 接收任务', JSON.stringify(recRe));

    // ── 用例 8：超限 body 拒绝 ──
    const big = JSON.stringify({ event: 'UserPromptSubmit', session_id: 'sess-big', cwd: 'D:\\Code\\Project\\vibe\\other-project', pad: 'x'.repeat(33000) });
    const bigRes = await fetch(base + '/api/hooks/doubao-work', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: big });
    const bigJson = await bigRes.json().catch(() => ({}));
    check('用例8：超过 32768 字节 → 400 payload too large', bigRes.status === 400 && bigJson.error === 'payload too large', `${bigRes.status} ${JSON.stringify(bigJson)}`);
  } finally {
    stopMonitor(mon);
    await sleep(150);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n豆包工作 Hooks 测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('测试异常：' + (e && e.stack || e)); process.exit(1); });
