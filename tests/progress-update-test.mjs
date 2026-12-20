// progress-update 测试：状态/心跳原子写入、历史追加、不写时间字段、失败不破坏原文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'progress-update.mjs');
let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-progress-'));
const taskId = '20261220-1200-demo';
try {
  fs.mkdirSync(path.join(tmp, 'tasks'), { recursive: true });
  const taskFile = path.join(tmp, 'tasks', `${taskId}.json`);
  fs.writeFileSync(taskFile, JSON.stringify({
    title: 'demo',
    status: 'running',
    steps: [
      { id: 's1', title: '写脚本', agent: '执行子代理A', status: 'pending', tags: ['backend'], scope: 'small' },
      { id: 's2', title: '验收', agent: '测试者', status: 'pending', tags: ['test'], scope: 'small' },
    ],
    history: [],
  }, null, 2));

  const env = { ...process.env, QB_AGENT_MONITOR_DIR: tmp, AGENT_MONITOR_TASK_ID: taskId, AGENT_MONITOR_STEP_ID: 's1', AGENT_MONITOR_RUN_ID: 's1-a', AGENT_MONITOR_AGENT: '执行子代理A' };
  let r = spawnSync(process.execPath, [SCRIPT, '--status', 'doing', '--note', '开始写脚本', '--phase', '编写脚本'], { env, encoding: 'utf8' });
  check(r.status === 0, 'doing 更新成功');
  let task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  let run = JSON.parse(fs.readFileSync(path.join(tmp, 'runs', taskId, 's1-a.json'), 'utf8'));
  check(task.steps[0].status === 'doing' && task.steps[0].note === '开始写脚本', '台账状态与 note 已更新');
  check(task.history.length === 1, '状态变化追加 history');
  check(run.status === 'running' && run.phase === '编写脚本' && run.errorCount === 0, '运行心跳已创建');
  const raw1 = fs.readFileSync(taskFile, 'utf8') + fs.readFileSync(path.join(tmp, 'runs', taskId, 's1-a.json'), 'utf8');
  check(!/(startedAt|doneAt|estimateMin|"{2}\d{2}:\d{2})/.test(raw1), '未写入时间字段与 estimateMin');

  r = spawnSync(process.execPath, [SCRIPT, '--status', 'done', '--result', '脚本完成', '--phase', '完成'], { env, encoding: 'utf8' });
  check(r.status === 0, 'done 更新成功');
  task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  run = JSON.parse(fs.readFileSync(path.join(tmp, 'runs', taskId, 's1-a.json'), 'utf8'));
  check(task.steps[0].status === 'done' && task.steps[0].result === '脚本完成', '完成状态与 result 已写入');
  check(run.status === 'done', '心跳状态置 done');

  const before = fs.readFileSync(taskFile, 'utf8');
  r = spawnSync(process.execPath, [SCRIPT, '--step', 'missing', '--status', 'done'], { env, encoding: 'utf8' });
  check(r.status === 1, '不存在的步骤返回失败');
  check(fs.readFileSync(taskFile, 'utf8') === before, '失败时不修改台账');

  r = spawnSync(process.execPath, [SCRIPT, '--step', 's1', '--status', 'done', '--complete-task'], { env, encoding: 'utf8' });
  check(r.status === 1, '仍有未完成步骤时拒绝 --complete-task');

  r = spawnSync(process.execPath, [SCRIPT, '--step', 's2', '--status', 'doing'], { env, encoding: 'utf8' });
  check(r.status === 0, '无心跳参数也能仅更新台账');
  r = spawnSync(process.execPath, [SCRIPT, '--step', 's2', '--status', 'done', '--complete-task'], { env, encoding: 'utf8' });
  check(r.status === 0, '全部步骤完成后允许 --complete-task');
  task = JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  check(task.status === 'completed', '顶层 status 置 completed');

  // run-with-progress：退出码 0 自动写 done；非 0 自动写 blocked。
  const task2Id = '20261220-1201-wrap';
  const task2File = path.join(tmp, 'tasks', `${task2Id}.json`);
  fs.writeFileSync(task2File, JSON.stringify({
    title: 'wrap', status: 'running',
    steps: [
      { id: 'a', title: '成功命令', agent: '执行子代理', status: 'pending' },
      { id: 'b', title: '失败命令', agent: '执行子代理', status: 'pending' },
    ], history: [],
  }, null, 2));
  const wrap = path.join(ROOT, 'scripts', 'run-with-progress.mjs');
  const env2 = { ...process.env, QB_AGENT_MONITOR_DIR: tmp };
  r = spawnSync(process.execPath, [wrap, '--task', task2Id, '--step', 'a', '--run', 'ra', '--', process.execPath, '-e', 'process.exit(0)'], { env: env2, encoding: 'utf8' });
  check(r.status === 0, '包装命令成功退出');
  let t2 = JSON.parse(fs.readFileSync(task2File, 'utf8'));
  check(t2.steps[0].status === 'done', '包装器退出 0 自动写 done');
  check(JSON.parse(fs.readFileSync(path.join(tmp, 'runs', task2Id, 'ra.json'), 'utf8')).status === 'done', '包装器退出 0 自动写心跳 done');

  r = spawnSync(process.execPath, [wrap, '--task', task2Id, '--step', 'b', '--run', 'rb', '--', process.execPath, '-e', 'process.exit(7)'], { env: env2, encoding: 'utf8' });
  check(r.status === 7, '包装命令失败时透传退出码');
  t2 = JSON.parse(fs.readFileSync(task2File, 'utf8'));
  check(t2.steps[1].status === 'blocked' && /exit 7/.test(t2.steps[1].note || ''), '包装器失败自动写 blocked 原因');
  check(JSON.parse(fs.readFileSync(path.join(tmp, 'runs', task2Id, 'rb.json'), 'utf8')).status === 'blocked', '包装器失败自动写心跳 blocked');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nprogress-update 测试全部通过');