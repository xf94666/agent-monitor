#!/usr/bin/env node
// 用包装命令的方式自动写进度：启动前写 doing，进程退出后按退出码写 done/blocked。
// 适用于你自己启动的 CLI agent / 脚本；平台托管子代理没有独立进程时，仍需要 Harness hook。
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const UPDATER = path.join(HERE, 'progress-update.mjs');
const GUARD = path.join(HERE, 'progress.mjs');
const HEARTBEAT_MS = Math.max(100, Number(process.env.QB_PROGRESS_HEARTBEAT_MS) || 10000);

function usage() {
  console.log(`用法：
  node scripts/run-with-progress.mjs --task <taskId> --step <stepId> --run <runId> [--agent <name>] [--phase <...>] -- <command> [args...]

行为：执行前把步骤/心跳写为 doing，运行期间定时刷新心跳，命令退出码 0 写 done，非 0 写 blocked。`);
}

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
if (sep < 0 || sep === argv.length - 1) { usage(); process.exit(2); }
const optArgs = argv.slice(0, sep);
const cmdArgs = argv.slice(sep + 1);
if (optArgs.includes('--help') || optArgs.includes('-h')) { usage(); process.exit(0); }

function getArg(name) {
  const i = optArgs.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < optArgs.length) return optArgs[i + 1];
  const eq = optArgs.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : undefined;
}

const task = getArg('task');
const step = getArg('step');
const run = getArg('run') || `${step}-auto`;
const agent = getArg('agent');
const role = getArg('role');
const phase = getArg('phase');
if (!task || !step) { console.error('缺少 --task 或 --step'); process.exit(2); }

const base = [UPDATER, '--task', task, '--step', step, '--run', run];
if (agent) base.push('--agent', agent);
if (role) base.push('--role', role);

function record(args) {
  const r = spawnSync(process.execPath, [...base, ...args], { stdio: 'inherit' });
  return r.status === 0;
}

const cmdText = cmdArgs.join(' ');
if (!record(['--status', 'doing', '--phase', phase || `开始执行：${cmdText}`])) {
  console.error('写入 doing 失败，已中止执行');
  process.exit(1);
}

const needsShell = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmdArgs[0]);
const quoteWin = (s) => (/[\s"&|<>^()%!]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
const child = needsShell
  ? spawn([quoteWin(cmdArgs[0]), ...cmdArgs.slice(1).map(quoteWin)].join(' '), { stdio: 'inherit', shell: true })
  : spawn(cmdArgs[0], cmdArgs.slice(1), { stdio: 'inherit' });

// 运行期间由包装器定时刷新心跳与任务文件 mtime，不依赖模型记得上报。
let heartbeatBusy = false;
const hbTimer = setInterval(() => {
  if (heartbeatBusy) return;
  heartbeatBusy = true;
  try {
    record(['--status', 'doing', '--phase', phase ? `${phase}（运行中）` : '运行中']);
  } finally {
    heartbeatBusy = false;
  }
}, HEARTBEAT_MS);
if (hbTimer.unref) hbTimer.unref();

let finished = false;
function remindAfterFinish() {
  // --soft：即使还有未完成步骤也不改变包装命令的退出码，只把提醒打印给调用方/AI。
  spawnSync(process.execPath, [GUARD, 'guard', '--task', task, '--soft'], { stdio: 'inherit' });
}

function finish(code, errorMsg) {
  if (finished) return;
  finished = true;
  clearInterval(hbTimer);
  if (code === 0) {
    record(['--status', 'done', '--phase', phase ? `${phase}（完成）` : '执行完成', '--result', `exit 0：${cmdText}`]);
    remindAfterFinish();
    process.exit(0);
  }
  const errText = errorMsg || `exit ${code ?? 'null'}`;
  record(['--status', 'blocked', '--phase', phase ? `${phase}（失败）` : '执行失败', '--error', `${errText}：${cmdText}`, '--error-count', '1']);
  remindAfterFinish();
  process.exit(typeof code === 'number' ? code : 1);
}
child.on('error', (err) => finish(null, err && err.message ? err.message : String(err)));
child.on('exit', (code) => finish(code));