#!/usr/bin/env node
// 统一的进度 CLI：AI 只调命令，不手写任务 JSON。
// 负责自动生成任务/步骤、维护当前任务指针、校验状态流转；不写任何时间字段或 estimateMin。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.QB_AGENT_MONITOR_DIR ? path.resolve(process.env.QB_AGENT_MONITOR_DIR) : REPO;
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const POINTER_FILE = path.join(DATA_DIR, '.current-task.json');
const STEP_STATUSES = new Set(['pending', 'doing', 'done', 'blocked']);
const TASK_STATUSES = new Set(['planning', 'running', 'waiting', 'completing', 'completed', 'error']);

function fail(message) {
  console.error(`progress 失败：${message}`);
  process.exit(1);
}

function safeName(name, label) {
  const s = String(name || '').trim();
  if (!s || s === '.' || s === '..' || /[\\/:*?"<>|\0-\x1f]/.test(s)) {
    throw new Error(`${label} 非法：${name || '(空)'}`);
  }
  return s;
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function truncate(s, n = 180) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function pad2(n) { return String(n).padStart(2, '0'); }

function makeTaskId(title) {
  const d = new Date();
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}`;
  let slug = String(title || '任务')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[\\/:*?"<>|\0-\x1f]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 28);
  if (!slug) slug = 'task';
  const base = `${stamp}-${slug}`;
  let id = base;
  let n = 2;
  while (fs.existsSync(path.join(TASKS_DIR, `${id}.json`))) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

function parseArgs(argv) {
  const out = { _: [], step: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    const eq = a.indexOf('=');
    let key;
    let val;
    if (eq >= 0) {
      key = a.slice(2, eq);
      val = a.slice(eq + 1);
    } else {
      key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { val = next; i++; }
      else val = true;
    }
    if (key === 'step') out.step.push(String(val));
    else if (['replace', 'help', 'json', 'soft', 'quiet-ok', 'hook'].includes(key)) out.flags[key] = val !== 'false';
    else out[key] = val;
  }
  return out;
}

function loadPointer() {
  const p = readJson(POINTER_FILE, null);
  if (!p || typeof p !== 'object') return { lastTaskId: '', byConversation: {} };
  return {
    lastTaskId: String(p.lastTaskId || ''),
    byConversation: p.byConversation && typeof p.byConversation === 'object' ? p.byConversation : {},
  };
}

function pointerKey(args) {
  return String(args.conversation || process.env.AGENT_MONITOR_CONVERSATION || '').trim();
}

function setPointer(taskId, args) {
  const p = loadPointer();
  p.lastTaskId = taskId;
  const key = pointerKey(args);
  if (key) p.byConversation[key] = taskId;
  writeJsonAtomic(POINTER_FILE, p);
}

function taskFileOf(taskId) {
  return path.join(TASKS_DIR, `${safeName(taskId, 'taskId')}.json`);
}

function resolveTaskId(args) {
  if (args.task) return safeName(args.task, 'taskId');
  if (process.env.AGENT_MONITOR_TASK_ID) return safeName(process.env.AGENT_MONITOR_TASK_ID, 'taskId');
  const p = loadPointer();
  const key = pointerKey(args);
  if (key && p.byConversation[key]) return safeName(p.byConversation[key], 'taskId');
  if (p.lastTaskId) return safeName(p.lastTaskId, 'taskId');
  throw new Error('没有当前任务：先执行 start，或显式传 --task <taskId>');
}

function loadTask(args) {
  const id = resolveTaskId(args);
  const file = taskFileOf(id);
  const task = readJson(file, null);
  if (!task || !Array.isArray(task.steps)) throw new Error(`任务不存在或格式错误：${file}`);
  return { id, file, task };
}

function pushHistory(task, text) {
  const history = Array.isArray(task.history) ? task.history : [];
  history.push({ text: String(text) });
  task.history = history.slice(-8);
}

function cmdStart(args) {
  const title = String(args._[1] || '').trim();
  if (!title) return fail('用法：progress start "任务标题" --step "步骤1" [--step "步骤2" ...]');
  const taskId = args.id ? safeName(String(args.id), 'taskId') : makeTaskId(title);
  const file = taskFileOf(taskId);
  if (fs.existsSync(file)) return fail(`任务已存在：${taskId}`);
  const stepTitles = args.step.length ? args.step : ['执行任务'];
  if (stepTitles.some((s) => !String(s || '').trim())) return fail('步骤标题不能为空');
  const agent = String(args.agent || '主代理');
  const steps = stepTitles.map((text, i) => ({
    id: `s${i + 1}`,
    title: String(text).trim(),
    agent,
    status: i === 0 ? 'doing' : 'pending',
    tags: [],
  }));
  if (args.note) steps[0].note = String(args.note);
  const task = {
    title,
    project: String(args.project || ''),
    conversation: String(args.conversation || ''),
    status: 'running',
    summary: '',
    steps,
    history: [{ text: `开始任务：${truncate(title)}` }],
  };

  if (args.flags.replace) {
    const prevId = loadPointer().lastTaskId;
    if (prevId && prevId !== taskId) {
      const prevFile = taskFileOf(prevId);
      const prev = readJson(prevFile, null);
      if (prev && Array.isArray(prev.steps) && !['completed', 'error'].includes(prev.status)) {
        if (prev.status !== 'terminated') prev.status = 'error';
        prev.supersededBy = taskId;
        for (const s of prev.steps) {
          if (s && s.status === 'doing') {
            s.status = 'blocked';
            s.note = `被新任务替代：${taskId}`;
          }
        }
        pushHistory(prev, `被新任务替代：${taskId}`);
        writeJsonAtomic(prevFile, prev);
      }
    }
  }

  writeJsonAtomic(file, task);
  setPointer(taskId, args);
  console.log(`已创建任务 ${taskId} · ${steps.length} 个步骤 · 当前步骤 s1 ${steps[0].title}`);
  console.log(`后续命令自动沿用该任务；并行任务请加 --task ${taskId}`);
}

function cmdStep(args) {
  const stepId = String(args._[1] || '').trim();
  const status = String(args._[2] || '').trim();
  if (!stepId || !STEP_STATUSES.has(status)) {
    return fail('用法：progress step <步骤id> doing|done|blocked|pending [--note ...] [--result ...]');
  }
  const { id, file, task } = loadTask(args);
  const step = task.steps.find((s) => s && s.id === stepId);
  if (!step) return fail(`步骤不存在：${id} / ${stepId}（可用步骤：${task.steps.map((s) => s.id).join(', ')}）`);
  const oldStatus = step.status;
  step.status = status;
  if (args.note !== undefined) step.note = String(args.note);
  if (args.error !== undefined) step.note = String(args.error);
  if (args.result !== undefined) step.result = String(args.result);

  if (status === 'doing') {
    task.status = 'running';
  } else if (status === 'blocked') {
    task.status = 'waiting';
  } else if (status === 'done') {
    const allDone = task.steps.every((s) => s && s.status === 'done');
    task.status = allDone ? 'completed' : 'running';
  }

  if (status !== oldStatus) {
    const detail = `${stepId} → ${status}${args.result || args.note ? `：${truncate(args.result || args.note)}` : ''}`;
    pushHistory(task, detail);
  }
  writeJsonAtomic(file, task);
  console.log(`已更新 ${id}/${stepId} → ${status}${task.status === 'completed' ? '；全部步骤完成，任务已收尾' : ''}`);
}

function cmdFinish(args) {
  const { id, file, task } = loadTask(args);
  const requested = args.status ? String(args.status) : '';
  if (requested && !TASK_STATUSES.has(requested)) {
    return fail(`任务状态非法：${requested}（可用：completed|waiting|error）`);
  }
  const allDone = task.steps.length > 0 && task.steps.every((s) => s && s.status === 'done');
  let next = requested || 'completed';
  if (next === 'completed' && !allDone) {
    return fail('仍有未完成步骤，不能收尾为 completed；请先完成步骤，或使用 finish --status waiting|error');
  }
  task.status = next;
  pushHistory(task, next === 'completed' ? '全部步骤完成，任务收尾' : `任务收尾：${next}${args.note ? `（${truncate(args.note)}）` : ''}`);
  writeJsonAtomic(file, task);
  console.log(`已收尾 ${id} → ${next}`);
}

function cmdCurrent(args) {
  let id;
  try { id = resolveTaskId(args); } catch (e) {
    if (args.flags.json) { console.log(JSON.stringify({ ok: false, error: e.message })); return; }
    return fail(e.message);
  }
  const task = readJson(taskFileOf(id), null);
  if (!task || !Array.isArray(task.steps)) return fail(`任务不存在或格式错误：${id}`);
  if (args.flags.json) {
    console.log(JSON.stringify({ ok: true, id, task }, null, 2));
    return;
  }
  console.log(`当前任务：${id} · ${task.status} · ${task.title}`);
  for (const s of task.steps) console.log(`  [${s.status}] ${s.id} ${s.title}`);
}

function cmdGuard(args) {
  const json = !!args.flags.json;
  const soft = !!args.flags.soft;
  const quietOk = !!args.flags['quiet-ok'];
  const hook = !!args.flags.hook;
  let id;
  try {
    id = resolveTaskId(args);
  } catch (e) {
    if (json) console.log(JSON.stringify({ ok: true, taskId: null, complete: true, message: '没有当前任务' }));
    else if (!quietOk) console.log('[进度] 没有当前任务，无需收尾');
    return;
  }
  const task = readJson(taskFileOf(id), null);
  if (!task || !Array.isArray(task.steps)) {
    // 当前指针指向已不存在的任务（例如任务文件被清理）时不阻塞提交/推送；显式 --task 仍报错。
    if (!args.task && !process.env.AGENT_MONITOR_TASK_ID) {
      if (json) console.log(JSON.stringify({ ok: true, taskId: null, complete: true, message: '当前任务不存在，视为无任务' }));
      else if (!quietOk) console.log(`[进度] 当前任务文件不存在：${id}，视为无任务`);
      return;
    }
    return fail(`任务不存在或格式错误：${id}`);
  }
  const terminatedMap = (() => {
    const t = readJson(path.join(DATA_DIR, 'terminated.json'), null);
    return t && t.tasks && typeof t.tasks === 'object' ? t.tasks : {};
  })();
  const terminated = task.status === 'terminated' || !!terminatedMap[id];
  const status = terminated ? 'terminated' : String(task.status || '');
  const steps = task.steps.filter(Boolean);
  const pendingSteps = steps.filter((s) => s.status !== 'done');
  const complete = terminated || (status === 'completed' && pendingSteps.length === 0);
  const problems = [];
  if (!complete) {
    if (status === 'completed' && pendingSteps.length) {
      problems.push(`任务状态是 completed，但仍有未完成步骤：${pendingSteps.map((s) => `${s.id}(${s.status})`).join(', ')}`);
    } else if (!pendingSteps.length) {
      problems.push('所有步骤已完成，但任务尚未收尾为 completed');
    } else {
      const doing = pendingSteps.filter((s) => s.status === 'doing');
      const blocked = pendingSteps.filter((s) => s.status === 'blocked');
      const pending = pendingSteps.filter((s) => s.status === 'pending');
      if (doing.length) problems.push(`仍在进行中：${doing.map((s) => s.id).join(', ')}`);
      if (blocked.length) problems.push(`处于阻塞/待确认：${blocked.map((s) => s.id).join(', ')}`);
      if (pending.length) problems.push(`还有待做步骤：${pending.map((s) => s.id).join(', ')}`);
    }
  }
  const nextStep = pendingSteps[0] || null;
  const scriptPath = fileURLToPath(import.meta.url);
  const taskFlag = args.task ? ` --task ${id}` : '';
  const suggestion = complete ? '' : (nextStep
    ? `node "${scriptPath}" step ${nextStep.id} done --result "..."${taskFlag}`
    : `node "${scriptPath}" finish --status completed${taskFlag}`);
  if (json) {
    console.log(JSON.stringify({
      ok: complete, taskId: id, title: String(task.title || ''), status, complete,
      pendingSteps: pendingSteps.map((s) => ({ id: s.id, title: s.title || '', status: s.status })),
      problems, suggestion,
    }, null, 2));
    if (!complete && !soft) process.exitCode = 2;
    return;
  }
  if (complete) {
    if (!quietOk) console.log(`[进度] 当前任务已完成：${id}（${task.title || ''}）`);
    return;
  }
  const prefix = hook ? '提交/推送被拦截' : '当前任务尚未收尾';
  console.log(`[进度提醒] ${prefix}：${id} · ${status} · ${task.title || ''}`);
  for (const p of problems) console.log(`  - ${p}`);
  for (const s of pendingSteps) console.log(`  [${s.status}] ${s.id} ${s.title || ''}`);
  console.log(`建议：${suggestion}；或收尾为等待/失败：node "${scriptPath}" finish --status waiting|error --note "原因"${taskFlag}`);
  if (!soft) process.exitCode = 2;
}

function usage() {
  console.log(`用法（在 agent-monitor 仓库；其他目录用完整路径）：
  node scripts/progress.mjs start "任务标题" --step "步骤1" [--step "步骤2" ...] [--project <项目>] [--conversation <会话>] [--replace]
  node scripts/progress.mjs step <步骤id> doing|done|blocked|pending [--note "说明"] [--result "结果"] [--task <taskId>]
  node scripts/progress.mjs finish [--status completed|waiting|error] [--note "原因"] [--task <taskId>]
  node scripts/progress.mjs current [--task <taskId>] [--json]
  node scripts/progress.mjs guard [--task <taskId>] [--json] [--soft]

说明：后续命令默认沿用当前任务；并行任务用 --task 指定。不要手写 tasks/*.json，不要写时间字段。
guard：当前任务未收尾/有未完成步骤时退出码 2 并输出 [进度提醒]；--soft 只提醒不返回非零；--quiet-ok 完成时不输出。`);
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  if (!cmd || cmd === 'help' || args.flags.help) { usage(); return; }
  if (cmd === 'start' || cmd === 'create') cmdStart(args);
  else if (cmd === 'step') cmdStep(args);
  else if (cmd === 'finish' || cmd === 'done') cmdFinish(args);
  else if (cmd === 'current' || cmd === 'status') cmdCurrent(args);
  else if (cmd === 'guard' || cmd === 'check') cmdGuard(args);
  else fail(`未知命令：${cmd}（可用：start | step | finish | current | guard）`);
}

try {
  main();
} catch (err) {
  fail(err && err.message ? err.message : String(err));
}