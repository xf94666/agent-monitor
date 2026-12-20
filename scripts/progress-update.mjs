#!/usr/bin/env node
// 原子更新进度台账 / 运行心跳，供 Harness hook、Agent 包装脚本或人工命令调用。
// 只写状态、备注、结果与心跳，不写任何时间字段或 estimateMin（时间由 monitor 服务端观察）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.QB_AGENT_MONITOR_DIR ? path.resolve(process.env.QB_AGENT_MONITOR_DIR) : REPO;
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const RUNS_DIR = path.join(DATA_DIR, 'runs');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { out[key] = next; i++; }
    else out[key] = true;
  }
  return out;
}

function safeName(name, label) {
  if (!name || typeof name !== 'string' || name === '.' || name === '..' || /[\\/:*?"<>|]/.test(name)) {
    throw new Error(`${label} 非法：${name || '(空)'}`);
  }
  return name;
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`用法：
  node scripts/progress-update.mjs --task <taskId> --step <stepId> --status doing|done|blocked [--note ...] [--result ...]
  可选：--run <runId> --role executor|tester|main --agent <name> --phase <...> --progress <...> --error <...> --error-count <n>
       --event <history文本> --task-status planning|running|waiting|completing|completed|error --complete-task
  未传的参数会回退读取环境变量：AGENT_MONITOR_TASK_ID / AGENT_MONITOR_STEP_ID / AGENT_MONITOR_RUN_ID / AGENT_MONITOR_AGENT`);
    return;
  }

  const taskId = safeName(args.task || process.env.AGENT_MONITOR_TASK_ID, 'taskId');
  const stepId = safeName(args.step || process.env.AGENT_MONITOR_STEP_ID, 'stepId');
  const runIdRaw = args.run || process.env.AGENT_MONITOR_RUN_ID || null;
  const runId = runIdRaw ? safeName(runIdRaw, 'runId') : null;
  const status = args.status === undefined ? null : String(args.status);
  if (status && !['pending', 'doing', 'done', 'blocked'].includes(status)) throw new Error(`status 非法：${status}`);
  if (!status && !args.event && !args.note && !args.result && !args.taskStatus && !args['complete-task']) {
    throw new Error('没有可更新内容：至少传 --status / --note / --result / --event / --task-status 之一');
  }

  const taskFile = path.join(TASKS_DIR, `${taskId}.json`);
  const task = readJson(taskFile);
  if (!task || !Array.isArray(task.steps)) throw new Error(`任务台账不存在或格式错误：${taskFile}`);

  const step = task.steps.find((s) => s && s.id === stepId);
  if (!step) throw new Error(`步骤不存在：${taskId} / ${stepId}`);

  const oldStatus = step.status;
  if (status) step.status = status;
  if (args.note !== undefined) step.note = String(args.note);
  else if (args.error !== undefined) step.note = String(args.error);
  if (args.result !== undefined) step.result = String(args.result);
  if (args['task-status']) {
    const ts = String(args['task-status']);
    if (!['planning', 'running', 'waiting', 'completing', 'completed', 'error'].includes(ts)) throw new Error(`task-status 非法：${ts}`);
    task.status = ts;
  }
  if (args['complete-task']) {
    if (!task.steps.every((s) => s && s.status === 'done')) throw new Error('仍有步骤未完成，不能 --complete-task');
    task.status = 'completed';
  } else if (!args['task-status'] && task.status !== 'completed' && task.status !== 'error'
    && task.steps.length > 0 && task.steps.every((s) => s && s.status === 'done')) {
    task.status = 'completed';
  }

  const history = Array.isArray(task.history) ? task.history : [];
  const shouldLog = args.event || (status && status !== oldStatus);
  if (shouldLog) {
    const detail = args.event || `${stepId} → ${status}${args.result || args.note ? `：${truncate(args.result || args.note)}` : ''}`;
    history.push({ text: String(detail) });
    task.history = history.slice(-8);
  }
  writeJsonAtomic(taskFile, task);

  if (runId && status) {
    const runStatus = status === 'doing' ? 'running' : status === 'done' ? 'done' : status === 'blocked' ? 'blocked' : null;
    if (runStatus) {
      const runFile = path.join(RUNS_DIR, taskId, `${runId}.json`);
      const prev = readJson(runFile, {}) || {};
      const run = {
        ...prev,
        taskId,
        runId,
        stepId,
        agent: args.agent || process.env.AGENT_MONITOR_AGENT || step.agent || '执行子代理',
        role: args.role || prev.role || 'executor',
        phase: args.phase || prev.phase || step.title || stepId,
        progress: args.progress !== undefined ? String(args.progress) : (prev.progress ?? ''),
        status: runStatus,
        lastError: args.error !== undefined ? String(args.error) : (prev.lastError ?? ''),
        errorCount: args['error-count'] !== undefined ? Number(args['error-count']) : (prev.errorCount ?? 0),
      };
      writeJsonAtomic(runFile, run);
    }
  }

  console.log(`已更新 ${taskId}/${stepId}${status ? ` → ${status}` : ''}${runId ? `；心跳 ${runId}` : ''}`);
}

try {
  main();
} catch (err) {
  console.error(`progress-update 失败：${err.message}`);
  process.exit(1);
}