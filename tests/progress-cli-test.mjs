#!/usr/bin/env node
// progress CLI 测试：自动创建任务、当前任务指针、步骤流转、自动收尾、--replace、校验失败不破坏原文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-progress-cli-'));
const env = { ...process.env, QB_AGENT_MONITOR_DIR: tmp };
delete env.AGENT_MONITOR_TASK_ID;
delete env.AGENT_MONITOR_CONVERSATION;
delete env.AGENT_MONITOR_SOURCE_APP;
delete env.DOUBAO_OFFICE_APP_ID;
delete env.DOUBAO_OFFICE_AGENT_NAME;
function run(args) {
  return spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
}
function runWithEnv(extra, args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extra }, encoding: 'utf8' });
}
function taskPath(id) { return path.join(tmp, 'tasks', `${id}.json`); }
function readTask(id) { return JSON.parse(fs.readFileSync(taskPath(id), 'utf8')); }
function extractId(out) {
  const m = String(out || '').match(/已创建任务\s+(\S+)/);
  return m ? m[1] : '';
}

try {
  // 1) start 自动创建任务/步骤/当前任务指针
  let r = run(['start', '统一入口测试', '--project', 'agent-monitor', '--app', '测试应用', '--step', '分析', '--step', '实现', '--step', '验收']);
  check(r.status === 0, 'start 成功');
  const id = extractId(r.stdout);
  check(!!id && /^\d{8}-\d{4}-/.test(id), `自动生成 taskId：${id}`);
  check(fs.existsSync(taskPath(id)), '自动创建任务 JSON');
  check(fs.existsSync(path.join(tmp, '.current-task.json')), '自动写入当前任务指针');
  let t = readTask(id);
  check(t.title === '统一入口测试' && t.project === 'agent-monitor' && t.sourceApp === '测试应用' && t.status === 'running', '顶层字段正确（含 sourceApp）');
  check(t.steps.length === 3 && t.steps[0].id === 's1' && t.steps[0].status === 'doing' && t.steps[1].status === 'pending' && t.steps[2].status === 'pending', '步骤自动编号，第一步默认 doing');
  const raw0 = fs.readFileSync(taskPath(id), 'utf8');
  check(!/(startedAt|doneAt|estimateMin|createdAt|"time"\s*:)/.test(raw0), '不写时间字段与 estimateMin');

  // 2) current 默认通过指针读取，无需重复传 taskId
  r = run(['current']);
  check(r.status === 0 && r.stdout.includes(id) && r.stdout.includes('统一入口测试'), 'current 自动沿用当前任务');
  r = run(['current', '--json']);
  let cj = JSON.parse(r.stdout);
  check(cj.ok === true && cj.id === id && cj.task.steps.length === 3, 'current --json 输出可用');
  r = run(['current', '--task', 'no-such-task']);
  check(r.status === 1 && /不存在/.test(r.stderr), 'current 不存在任务返回失败');

  // 3) step 更新状态、note/result、自动历史；非法状态/步骤不改文件
  r = run(['step', 's1', 'done', '--result', '分析完成']);
  check(r.status === 0, 'step done 成功');
  t = readTask(id);
  check(t.steps[0].status === 'done' && t.steps[0].result === '分析完成' && t.status === 'running', '步骤完成并保持任务进行中');
  r = run(['step', 's2', 'doing', '--note', '开始实现']);
  t = readTask(id);
  check(r.status === 0 && t.steps[1].status === 'doing' && t.steps[1].note === '开始实现', '推进下一步 doing');
  check(t.history.length >= 3 && t.history[t.history.length - 1].text.includes('s2 → doing'), '状态变化自动写 history');

  const before = fs.readFileSync(taskPath(id), 'utf8');
  r = run(['step', 's2', 'bad-status']);
  check(r.status === 1 && fs.readFileSync(taskPath(id), 'utf8') === before, '非法状态失败且不改文件');
  r = run(['step', 's99', 'done']);
  check(r.status === 1 && /步骤不存在/.test(r.stderr) && fs.readFileSync(taskPath(id), 'utf8') === before, '不存在步骤失败且提示可用步骤');

  // 4) blocked → waiting；继续 doing → running
  r = run(['step', 's2', 'blocked', '--note', '等依赖']);
  t = readTask(id);
  check(r.status === 0 && t.steps[1].status === 'blocked' && t.steps[1].note === '等依赖' && t.status === 'waiting', 'blocked 自动把任务置 waiting');
  r = run(['step', 's2', 'doing']);
  t = readTask(id);
  check(r.status === 0 && t.status === 'running', '继续 doing 自动恢复 running');

  // 5) 未全部完成拒绝 finish completed；waiting/error 可以收尾
  r = run(['finish']);
  check(r.status === 1 && /不能收尾为 completed/.test(r.stderr), '仍有未完成步骤时拒绝自动完成');
  r = run(['finish', '--status', 'waiting', '--note', '等待外部确认']);
  t = readTask(id);
  check(r.status === 0 && t.status === 'waiting' && t.history[t.history.length - 1].text.includes('等待外部确认'), 'finish --status waiting 可收尾并记录原因');
  r = run(['step', 's2', 'doing']);
  t = readTask(id);
  check(r.status === 0 && t.status === 'running', 'waiting 任务可继续 doing 恢复');

  // 6) 最后一步 done 自动收尾 completed
  r = run(['step', 's2', 'done', '--result', '实现完成']);
  r = run(['step', 's3', 'done', '--result', '验收通过']);
  t = readTask(id);
  check(r.status === 0 && t.status === 'completed' && t.steps.every((s) => s.status === 'done'), '全部步骤完成自动收尾 completed');

  // 7) 同分钟再次 start 自动生成不冲突 ID；--replace 会关闭旧进行中任务
  r = run(['start', '并发任务 A', '--step', '一', '--step', '二']);
  const idA = extractId(r.stdout);
  check(r.status === 0 && idA && idA !== id, '再次 start 自动生成新 ID');
  r = run(['start', '并发任务 B', '--replace', '--step', '一']);
  const idB = extractId(r.stdout);
  check(r.status === 0 && idB && idB !== idA, 'start --replace 创建新任务');
  const a = readTask(idA);
  check(a.status === 'error' && a.supersededBy === idB && a.steps[0].status === 'blocked' && /被新任务替代/.test(a.steps[0].note || ''), '旧进行中任务自动标为已替代并结束 doing 步骤');
  check(a.history.some((h) => String(h.text).includes(`被新任务替代：${idB}`)), '旧任务 history 记录替代关系');
  r = run(['current']);
  check(r.status === 0 && r.stdout.includes(idB) && !r.stdout.includes(idA), '当前任务指针切到新任务');
  r = run(['step', 's1', 'done']);
  const b = readTask(idB);
  check(r.status === 0 && b.status === 'completed', '新任务单步骤完成自动收尾');

  // 8) 显式 --id 与非法 id 校验
  r = run(['start', '固定 ID 任务', '--id', 'custom-task', '--step', '步骤']);
  check(r.status === 0 && fs.existsSync(taskPath('custom-task')), '支持显式 --id');
  r = run(['start', '重复 ID', '--id', 'custom-task', '--step', '步骤']);
  check(r.status === 1 && /已存在/.test(r.stderr), '重复 taskId 拒绝覆盖');
  r = run(['start', '非法 ID', '--id', 'bad/name', '--step', '步骤']);
  check(r.status === 1 && /taskId 非法/.test(r.stderr), '非法 taskId 拒绝创建');

  // 9) 来源应用：豆包工作环境自动识别，显式 --app 优先
  r = runWithEnv({ DOUBAO_OFFICE_APP_ID: '582478' }, ['start', '自动来源应用', '--id', 'auto-app-task', '--step', '步骤']);
  check(r.status === 0 && readTask('auto-app-task').sourceApp === '豆包工作', '豆包工作环境自动写入 sourceApp');
  r = runWithEnv({ DOUBAO_OFFICE_APP_ID: '582478', AGENT_MONITOR_SOURCE_APP: '环境应用' }, ['start', '显式来源应用', '--id', 'explicit-app-task', '--app', '显式应用', '--step', '步骤']);
  check(r.status === 0 && readTask('explicit-app-task').sourceApp === '显式应用', '--app 优先于环境来源应用');
  r = runWithEnv({ AGENT_MONITOR_SOURCE_APP: '环境应用' }, ['start', '环境来源应用', '--id', 'env-app-task', '--step', '步骤']);
  check(r.status === 0 && readTask('env-app-task').sourceApp === '环境应用', 'AGENT_MONITOR_SOURCE_APP 兜底生效');
  r = runWithEnv({}, ['step', 's1', 'doing', '--task', 'env-app-task', '--app', '豆包工作']);
  const backfilled = readTask('env-app-task');
  check(r.status === 0 && backfilled.sourceApp === '豆包工作' && backfilled.history.length === 1, 'step --app 可为已有任务回填来源应用且不产生多余状态历史');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nprogress CLI 测试全部通过');