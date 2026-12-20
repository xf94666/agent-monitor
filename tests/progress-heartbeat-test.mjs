#!/usr/bin/env node
// 包装器自动心跳测试：命令运行期间由外部定时刷新 runs 心跳与任务 mtime，退出后自动收尾且不刷屏 history。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const WRAP = path.join(ROOT, 'scripts', 'run-with-progress.mjs');
let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-heartbeat-'));
const env = { ...process.env, QB_AGENT_MONITOR_DIR: tmp, QB_PROGRESS_HEARTBEAT_MS: '100' };
delete env.AGENT_MONITOR_TASK_ID;

try {
  let r = spawnSync(process.execPath, [CLI, 'start', '心跳测试', '--step', '长步骤'], { env, encoding: 'utf8' });
  check(r.status === 0, 'start 创建任务');
  const id = (String(r.stdout).match(/已创建任务\s+(\S+)/) || [])[1] || '';
  const taskFile = path.join(tmp, 'tasks', `${id}.json`);
  const runFile = path.join(tmp, 'runs', id, 's1-auto.json');
  check(!!id && fs.existsSync(taskFile), '任务文件存在');

  const child = spawn(process.execPath, [WRAP, '--task', id, '--step', 's1', '--phase', '外部心跳', '--', process.execPath, '-e', 'setTimeout(() => {}, 550)'], {
    env,
    stdio: 'ignore',
  });
  let ready = false;
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(runFile)) { ready = true; break; }
    await sleep(25);
  }
  check(ready, '包装器启动即写入 runs 心跳（未显式传 --run 时自动生成）');
  const mtime1 = ready ? fs.statSync(runFile).mtimeMs : 0;
  const taskMtime1 = fs.existsSync(taskFile) ? fs.statSync(taskFile).mtimeMs : 0;
  await sleep(300);
  const mtime2 = fs.existsSync(runFile) ? fs.statSync(runFile).mtimeMs : 0;
  const taskMtime2 = fs.existsSync(taskFile) ? fs.statSync(taskFile).mtimeMs : 0;
  check(mtime2 > mtime1, '运行期间定时刷新 runs 心跳 mtime');
  check(taskMtime2 > taskMtime1, '运行期间定时刷新任务文件 mtime');

  const exitCode = await new Promise((resolve) => child.on('exit', resolve));
  check(exitCode === 0, '包装命令正常退出');
  const task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const run = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  check(task.steps[0].status === 'done' && task.status === 'completed', '退出后自动收尾步骤与任务');
  check(run.status === 'done', '退出后心跳状态写 done');
  check(task.history.length <= 3 && !task.history.some((h) => /s1 → doing|s1 → done/.test(h.text) && task.history.filter((x) => x.text === h.text).length > 1), '定时心跳不重复刷 history');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n外部心跳测试全部通过');