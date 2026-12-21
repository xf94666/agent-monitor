#!/usr/bin/env node
// 进度提醒与防漏收尾测试：progress guard、包装器退出提醒、monitor /api/reminders、Git hooks 接入。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function envFor(dir) {
  const env = { ...process.env, QB_AGENT_MONITOR_DIR: dir };
  delete env.AGENT_MONITOR_TASK_ID;
  delete env.AGENT_MONITOR_CONVERSATION;
  return env;
}
function runNode(script, args, dir) {
  return spawnSync(process.execPath, [script, ...args], { env: envFor(dir), encoding: 'utf8' });
}
function startTask(dir, title, steps) {
  const args = ['start', title];
  for (const s of steps) args.push('--step', s);
  const r = runNode(CLI, args, dir);
  const id = (String(r.stdout).match(/已创建任务\s+(\S+)/) || [])[1] || '';
  return { r, id };
}

// ---------- 1. guard：进行中/阻塞/完成/无任务 ----------
const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-a-'));
const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-b-'));
try {
  const { r: startA, id } = startTask(tmpA, '提醒测试任务', ['第一步', '第二步']);
  check('准备 guard 测试任务', startA.status === 0 && !!id, startA.stderr || startA.stdout);

  let g = runNode(CLI, ['guard', '--json'], tmpA);
  let j = {};
  try { j = JSON.parse(g.stdout); } catch {}
  check('guard：进行中任务退出码 2', g.status === 2, `status=${g.status} out=${g.stdout}`);
  check('guard：JSON 指明未完成步骤与建议', j.ok === false && j.taskId === id && j.pendingSteps && j.pendingSteps.length === 2 && /step s1 done/.test(j.suggestion || ''), JSON.stringify(j));

  g = runNode(CLI, ['guard'], tmpA);
  check('guard：文本提醒包含 [进度提醒] 与步骤', g.status === 2 && g.stdout.includes('[进度提醒]') && g.stdout.includes('[doing] s1') && g.stdout.includes('[pending] s2') && g.stdout.includes('建议：'), g.stdout);

  g = runNode(CLI, ['guard', '--soft'], tmpA);
  check('guard --soft：只提醒不返回非零', g.status === 0 && g.stdout.includes('[进度提醒]'), `status=${g.status}`);

  runNode(CLI, ['step', 's1', 'done', '--result', '完成第一步'], tmpA);
  g = runNode(CLI, ['guard', '--json'], tmpA);
  j = {};
  try { j = JSON.parse(g.stdout); } catch {}
  check('guard：完成一步后仍提醒剩余待做步骤', g.status === 2 && j.pendingSteps && j.pendingSteps.length === 1 && j.pendingSteps[0].id === 's2', JSON.stringify(j));

  runNode(CLI, ['step', 's2', 'done', '--result', '完成第二步'], tmpA);
  g = runNode(CLI, ['guard', '--json'], tmpA);
  j = {};
  try { j = JSON.parse(g.stdout); } catch {}
  check('guard：全部步骤完成后退出码 0', g.status === 0 && j.ok === true && j.complete === true, `status=${g.status} ${g.stdout}`);

  g = runNode(CLI, ['guard', '--quiet-ok'], tmpA);
  check('guard --quiet-ok：完成时静默退出 0', g.status === 0 && g.stdout.trim() === '', `status=${g.status} out=${JSON.stringify(g.stdout)}`);

  g = runNode(CLI, ['guard', '--json'], tmpB);
  j = {};
  try { j = JSON.parse(g.stdout); } catch {}
  check('guard：无当前任务时通过', g.status === 0 && j.ok === true && j.taskId === null, `status=${g.status} ${g.stdout}`);

  // 阻塞步骤 → waiting 任务也必须提醒
  const tmpBlocked = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-blocked-'));
  try {
    const { id: bid } = startTask(tmpBlocked, '阻塞提醒测试', ['第一步']);
    runNode(CLI, ['step', 's1', 'blocked', '--note', '等待外部条件'], tmpBlocked);
    g = runNode(CLI, ['guard', '--json'], tmpBlocked);
    j = {};
    try { j = JSON.parse(g.stdout); } catch {}
    check('guard：waiting/blocked 任务被提醒', g.status === 2 && j.taskId === bid && j.status === 'waiting' && j.pendingSteps[0].status === 'blocked', JSON.stringify(j));
  } finally { fs.rmSync(tmpBlocked, { recursive: true, force: true }); }

  // 终止任务与“指针指向不存在的任务”都应放行，避免 hook 误拦截
  const tmpEdge = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-edge-'));
  try {
    const { id: eid } = startTask(tmpEdge, '终止放行测试', ['第一步']);
    fs.writeFileSync(path.join(tmpEdge, 'terminated.json'), JSON.stringify({ tasks: { [eid]: Date.now() } }), 'utf8');
    g = runNode(CLI, ['guard', '--json'], tmpEdge);
    j = {};
    try { j = JSON.parse(g.stdout); } catch {}
    check('guard：已终止任务视为已完成并放行', g.status === 0 && j.ok === true && j.status === 'terminated' && j.complete === true, JSON.stringify(j));

    fs.writeFileSync(path.join(tmpEdge, '.current-task.json'), JSON.stringify({ lastTaskId: '20261220-0000-已不存在任务' }), 'utf8');
    g = runNode(CLI, ['guard', '--json'], tmpEdge);
    j = {};
    try { j = JSON.parse(g.stdout); } catch {}
    check('guard：当前指针指向不存在任务时放行（不误拦截 hook）', g.status === 0 && j.ok === true && j.taskId === null, `status=${g.status} ${g.stdout}`);
    g = runNode(CLI, ['guard', '--task', '20261220-0000-已不存在任务', '--json'], tmpEdge);
    check('guard：显式指定不存在任务时仍报错', g.status === 1 && /任务不存在/.test(g.stderr), `status=${g.status} ${g.stderr}`);
  } finally { fs.rmSync(tmpEdge, { recursive: true, force: true }); }
} finally {
  fs.rmSync(tmpA, { recursive: true, force: true });
  fs.rmSync(tmpB, { recursive: true, force: true });
}

// ---------- 2. 包装器退出后自动提醒 ----------
const tmpW = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-wrap-'));
try {
  const { id } = startTask(tmpW, '包装器提醒测试', ['第一步', '第二步']);
  const wrapper = path.join(ROOT, 'scripts', 'run-with-progress.mjs');
  const r = spawnSync(process.execPath, [wrapper, '--task', id, '--step', 's1', '--', process.execPath, '-e', "console.log('child-ok')"], { env: envFor(tmpW), encoding: 'utf8' });
  check('包装器：子命令成功退出 0', r.status === 0 && r.stdout.includes('child-ok'), `status=${r.status} out=${r.stdout} err=${r.stderr}`);
  check('包装器：退出后打印进度提醒（剩余步骤）', r.stdout.includes('[进度提醒]') && r.stdout.includes('s2'), r.stdout);
  const task = JSON.parse(fs.readFileSync(path.join(tmpW, 'tasks', `${id}.json`), 'utf8'));
  check('包装器：步骤 s1 自动 done、任务仍 running', task.steps[0].status === 'done' && task.status === 'running' && task.steps[1].status === 'pending', JSON.stringify({ status: task.status, steps: task.steps.map((s) => s.status) }));
} finally {
  fs.rmSync(tmpW, { recursive: true, force: true });
}

// ---------- 3. monitor /api/reminders ----------
const tmpM = fs.mkdtempSync(path.join(os.tmpdir(), 'am-reminder-mon-'));
const port = 19381;
let mon = null;
async function waitFor(fn, tries = 60, gap = 100) {
  for (let i = 0; i < tries; i++) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(gap);
  }
  return null;
}
try {
  const { id } = startTask(tmpM, '接口提醒测试', ['第一步', '第二步']);
  mon = spawn(process.execPath, [path.join(ROOT, 'monitor.mjs')], { env: { ...envFor(tmpM), QB_MONITOR_PORT: String(port), QB_MONITOR_NO_WINDOW: '1' }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const ready = await waitFor(async () => (await fetch(base + '/api/health')).ok);
  check('monitor：测试服务启动', !!ready);
  let body = await (await fetch(base + '/api/reminders')).json();
  check('monitor /api/reminders：返回当前任务提醒', body.ok === true && body.currentTaskId === id && body.count === 1 && body.reminders[0].taskId === id && body.reminders[0].pendingSteps.length === 2, JSON.stringify(body));
  check('monitor /api/reminders：提醒含 message 与 suggestion', /\[进度提醒\]/.test(body.reminders[0].message) && /step s1 done/.test(body.reminders[0].suggestion), JSON.stringify(body.reminders[0]));

  runNode(CLI, ['step', 's1', 'done'], tmpM);
  runNode(CLI, ['step', 's2', 'done'], tmpM);
  body = await (await fetch(base + '/api/reminders')).json();
  check('monitor /api/reminders：任务完成后提醒清空', body.ok === true && body.count === 0 && body.reminders.length === 0, JSON.stringify(body));

  // waiting + blocked 也应出现在接口提醒里
  const { id: id2 } = startTask(tmpM, '接口阻塞提醒', ['第一步']);
  runNode(CLI, ['step', 's1', 'blocked', '--note', '等待确认'], tmpM);
  body = await (await fetch(base + '/api/reminders')).json();
  check('monitor /api/reminders：waiting/blocked 任务返回 warn', body.count === 1 && body.reminders[0].taskId === id2 && body.reminders[0].status === 'waiting' && body.reminders[0].severity === 'warn', JSON.stringify(body));
} finally {
  try { if (mon) mon.kill(); } catch {}
  await sleep(150);
  try { fs.rmSync(tmpM, { recursive: true, force: true }); } catch {}
}

// ---------- 4. Git hooks 接入静态校验 ----------
const preCommit = fs.readFileSync(path.join(ROOT, '.githooks', 'pre-commit'), 'utf8');
const prePush = fs.readFileSync(path.join(ROOT, '.githooks', 'pre-push'), 'utf8');
check('pre-commit 调用 progress guard 且放行 merge/rebase', preCommit.includes('progress.mjs guard --hook --quiet-ok') && preCommit.includes('MERGE_HEAD') && preCommit.includes('REBASE_HEAD'));
check('pre-push 调用 progress guard', prePush.includes('progress.mjs guard --hook --quiet-ok'));

console.log(`\n进度提醒测试汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);