#!/usr/bin/env node
// 契约 7.1：统一进度入口 CLI 隔离测试（真实 scripts/progress.mjs 子进程）。
// 覆盖：start/step --agent/add-step（含 parent/agent/重复 id/未知 parent 失败）/
//       heartbeat（runs 字段正确、不改 tasks、无时间字段、合并保留 phase）/
//       非法输入失败 / run 包装成功（运行期 mtime 刷新、退出后 done+completed）/
//       run 失败（退出码透传、step blocked、run blocked、errorCount=1、打印进度提醒）/
//       run-with-progress.mjs 兼容转发。
// 运行：node tests/progress-unified-cli-test.mjs
// 说明：当前实现未完成时对应断言会失败，属预期；不放宽断言迁就旧实现。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const WRAP = path.join(ROOT, 'scripts', 'run-with-progress.mjs');

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass += 1; console.log('PASS  ' + name); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('FAIL  ' + name + ' — ' + detail); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-contract-cli-'));

function makeEnv(extra = {}) {
  const e = { ...process.env, QB_AGENT_MONITOR_DIR: tmp, QB_PROGRESS_HEARTBEAT_MS: '100', ...extra };
  delete e.AGENT_MONITOR_TASK_ID;
  delete e.AGENT_MONITOR_STEP_ID;
  delete e.AGENT_MONITOR_AGENT;
  return e;
}

function runCli(args, extra = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: makeEnv(extra), encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// 契约禁止写入的时间字段 / 预估字段（任务与 runs JSON 均不得出现）。
const FORBIDDEN = /"(startedAt|doneAt|updatedAt|createdAt|estimateMin|time)"\s*:/;

function collectJsonFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectJsonFiles(full));
    else if (entry.name.toLowerCase().endsWith('.json')) out.push(full);
  }
  return out;
}

let taskId = '';
let taskFile = '';
const task = () => JSON.parse(fs.readFileSync(taskFile, 'utf8'));

async function main() {
  try {
    // ---------- 1. start：默认代理主代理，初始步骤写入 agent ----------
    const r0 = runCli(['start', '契约多代理任务', '--step', '第一步', '--step', '第二步', '--agent', '主代理']);
    check('start 创建任务退出 0', r0.status === 0, r0.stdout + r0.stderr);
    taskId = (r0.stdout.match(/已创建任务\s+(\S+)/) || [])[1] || '';
    check('start 输出解析出任务 id', !!taskId, r0.stdout);
    taskFile = path.join(tmp, 'tasks', `${taskId}.json`);
    check('任务文件存在', fs.existsSync(taskFile));
    if (fs.existsSync(taskFile)) {
      const t0 = task();
      check('s1 初始代理=主代理', t0.steps.find((s) => s.id === 's1')?.agent === '主代理');
      check('s2 初始代理=主代理', t0.steps.find((s) => s.id === 's2')?.agent === '主代理');
      check('start 不写时间字段/estimateMin', !FORBIDDEN.test(JSON.stringify(t0)));
    }

    // ---------- 2. step --agent：把步骤 agent 更新为指定代理 ----------
    const r1 = runCli(['step', 's1', 'doing', '--agent', '执行子代理A']);
    check('step --agent 退出 0', r1.status === 0, r1.stdout + r1.stderr);
    if (fs.existsSync(taskFile)) {
      check('step.agent 写入执行子代理A', task().steps.find((s) => s.id === 's1')?.agent === '执行子代理A');
      check('输出含“已更新 <id>/s1 → doing”', r1.stdout.includes(`已更新 ${taskId}/s1 → doing`), r1.stdout.trim());
    }

    // ---------- 3. add-step：子步骤 parent/agent/status，history 与输出 ----------
    const r2 = runCli(['add-step', 's1.a', '子任务A', '--parent', 's1', '--agent', '执行子代理B', '--status', 'doing']);
    check('add-step 退出 0', r2.status === 0, r2.stdout + r2.stderr);
    if (fs.existsSync(taskFile)) {
      const sub = task().steps.find((s) => s.id === 's1.a');
      check('子步骤 parent/agent/status 正确', !!sub && sub.parent === 's1' && sub.agent === '执行子代理B' && sub.status === 'doing', JSON.stringify(sub));
      check('history 记录“新增步骤 s1.a：子任务A（执行子代理B）”', task().history.some((h) => h.text === '新增步骤 s1.a：子任务A（执行子代理B）'));
      check('输出“已新增步骤 s1.a：子任务A”', r2.stdout.includes('已新增步骤 s1.a：子任务A'), r2.stdout.trim());
    }

    // 重复 id：报错且不改文件
    const before = fs.existsSync(taskFile) ? fs.readFileSync(taskFile, 'utf8') : '';
    const r3 = runCli(['add-step', 's1.a', '重复标题', '--parent', 's1']);
    check('重复步骤 id 报错（退出非 0）', r3.status !== 0, r3.stdout + r3.stderr);
    check('重复 id 不改任务文件', fs.existsSync(taskFile) && fs.readFileSync(taskFile, 'utf8') === before);

    // 未知 parent：报错且不改文件
    const r4 = runCli(['add-step', 's1.b', '悬空步骤', '--parent', 'no-such-step']);
    check('未知 parent 报错（退出非 0）', r4.status !== 0, r4.stdout + r4.stderr);
    check('未知 parent 不改任务文件', fs.existsSync(taskFile) && fs.readFileSync(taskFile, 'utf8') === before);

    // ---------- 4. heartbeat：只写 runs，字段正确、无时间字段、不改 tasks ----------
    const taskBeforeHeartbeat = fs.existsSync(taskFile) ? fs.readFileSync(taskFile, 'utf8') : '';
    const r5 = runCli(['heartbeat', '--run', 's1-a', '--step', 's1.a', '--agent', '执行子代理B', '--phase', '扫描']);
    check('heartbeat 退出 0', r5.status === 0, r5.stdout + r5.stderr);
    const runFile = path.join(tmp, 'runs', taskId, 's1-a.json');
    check('runs/<taskId>/s1-a.json 已写入', fs.existsSync(runFile));
    if (fs.existsSync(runFile)) {
      const hb = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      check('run 字段 taskId/runId/stepId/agent 正确',
        hb.taskId === taskId && hb.runId === 's1-a' && hb.stepId === 's1.a' && hb.agent === '执行子代理B', JSON.stringify(hb));
      check('status=running、role=executor、errorCount=0、phase=扫描',
        hb.status === 'running' && hb.role === 'executor' && hb.errorCount === 0 && hb.phase === '扫描', JSON.stringify(hb));
      check('heartbeat 不写时间字段/estimateMin', !FORBIDDEN.test(JSON.stringify(hb)));
    }
    check('heartbeat 不修改 tasks 文件', fs.existsSync(taskFile) && fs.readFileSync(taskFile, 'utf8') === taskBeforeHeartbeat);

    // 再次 heartbeat：合并保留未传字段（phase / progress / role / lastError / errorCount）
    const r6 = runCli(['heartbeat', '--run', 's1-a', '--status', 'done', '--progress', '完成一轮']);
    check('再次 heartbeat 退出 0', r6.status === 0, r6.stdout + r6.stderr);
    if (fs.existsSync(runFile)) {
      const hb2 = JSON.parse(fs.readFileSync(runFile, 'utf8'));
      check('再次 heartbeat 状态=done', hb2.status === 'done', JSON.stringify(hb2));
      check('合并保留 phase=扫描', hb2.phase === '扫描');
      check('合并保留 progress=完成一轮', hb2.progress === '完成一轮');
    }

    // 非法输入：非法 runId / 未知 step 失败且不写坏文件
    const r7 = runCli(['heartbeat', '--run', 'bad/run', '--step', 's1.a']);
    check('非法 runId 报错（退出非 0）', r7.status !== 0, r7.stdout + r7.stderr);
    const r8 = runCli(['heartbeat', '--run', 'no-step', '--step', 'no-such-step']);
    check('未知 step 报错（退出非 0）', r8.status !== 0, r8.stdout + r8.stderr);
    check('非法 heartbeat 不写坏 run 文件',
      !fs.existsSync(path.join(tmp, 'runs', taskId, 'bad/run.json')) && !fs.existsSync(path.join(tmp, 'runs', taskId, 'no-step.json')));

    // ---------- 5. run 包装成功：运行期 mtime 刷新，退出后 done + completed ----------
    // 先把 s1 / s1.a 收尾，使 s2 是最后剩余步骤；包装成功后全部步骤完成 → 任务 completed。
    const rCloseA = runCli(['step', 's1.a', 'done']);
    check('收尾 s1.a 退出 0', rCloseA.status === 0, rCloseA.stdout + rCloseA.stderr);
    const rClose1 = runCli(['step', 's1', 'done']);
    check('收尾 s1 退出 0', rClose1.status === 0, rClose1.stdout + rClose1.stderr);
    const run2File = path.join(tmp, 'runs', taskId, 'r2.json');
    const child = spawn(process.execPath, [CLI, 'run', '--step', 's2', '--run', 'r2', '--agent', '执行子代理C', '--phase', '执行', '--', process.execPath, '-e', 'setTimeout(()=>{},350)'],
      { env: makeEnv(), stdio: 'ignore' });
    let ready = false;
    for (let i = 0; i < 40; i++) {
      if (fs.existsSync(run2File)) { ready = true; break; }
      await sleep(25);
    }
    check('run 启动即写入心跳', ready);
    if (ready) {
      const m1 = fs.statSync(run2File).mtimeMs;
      const tm1 = fs.statSync(taskFile).mtimeMs;
      let m2 = m1, tm2 = tm1;
      for (let i = 0; i < 20; i++) {
        await sleep(50);
        m2 = fs.statSync(run2File).mtimeMs;
        tm2 = fs.statSync(taskFile).mtimeMs;
        if (m2 > m1 && tm2 > tm1) break;
      }
      check('运行期间 run 心跳 mtime 增长', m2 > m1, `${m1} -> ${m2}`);
      check('运行期间任务文件 mtime 增长（刷新台账）', tm2 > tm1, `${tm1} -> ${tm2}`);
    }
    const code = await new Promise((resolve) => child.on('exit', resolve));
    check('run 成功退出码 0', code === 0, `code=${code}`);
    if (fs.existsSync(run2File)) {
      const t2 = task();
      check('退出后 step s2=done', t2.steps.find((s) => s.id === 's2')?.status === 'done');
      check('退出后任务状态=completed', t2.status === 'completed');
      const hbR2 = JSON.parse(fs.readFileSync(run2File, 'utf8'));
      check('退出后 run 状态=done', hbR2.status === 'done');
      check('step result 记录“exit 0：<cmd>”', String(t2.steps.find((s) => s.id === 's2')?.result || '').startsWith('exit 0：'));
      check('成功路径 run 无时间字段/estimateMin', !FORBIDDEN.test(JSON.stringify(hbR2)));
    }

    // ---------- 6. run 失败：退出码透传、step/run blocked、errorCount=1、打印提醒 ----------
    const rFail = runCli(['run', '--step', 's2', '--run', 'r3', '--agent', '执行子代理C', '--phase', '失败路径', '--', process.execPath, '-e', 'process.exit(3)']);
    check('失败退出码透传 3', rFail.status === 3, `status=${rFail.status} ${rFail.stdout} ${rFail.stderr}`);
    const run3File = path.join(tmp, 'runs', taskId, 'r3.json');
    if (fs.existsSync(run3File)) {
      const t3 = task();
      check('失败后 step s2=blocked', t3.steps.find((s) => s.id === 's2')?.status === 'blocked');
      const hbR3 = JSON.parse(fs.readFileSync(run3File, 'utf8'));
      check('失败后 run=blocked', hbR3.status === 'blocked');
      check('失败后 errorCount=1', hbR3.errorCount === 1, `errorCount=${hbR3.errorCount}`);
      check('失败后 lastError 非空', String(hbR3.lastError || '').length > 0, JSON.stringify(hbR3));
      check('结束后打印 [进度提醒]', (rFail.stdout + rFail.stderr).includes('[进度提醒]'));
    }

    // ---------- 7. run-with-progress.mjs 兼容转发仍工作 ----------
    const wrap = spawnSync(process.execPath, [WRAP, '--task', taskId, '--step', 's2', '--run', 'r4', '--phase', '兼容转发', '--', process.execPath, '-e', 'setTimeout(()=>{},150)'],
      { env: makeEnv(), encoding: 'utf8' });
    check('run-with-progress 转发退出 0', wrap.status === 0, `${wrap.status} ${wrap.stdout} ${wrap.stderr}`);
    const run4File = path.join(tmp, 'runs', taskId, 'r4.json');
    if (fs.existsSync(run4File)) {
      const hbR4 = JSON.parse(fs.readFileSync(run4File, 'utf8'));
      check('转发后 run 正常收尾', ['done', 'completed'].includes(hbR4.status), JSON.stringify(hbR4));
    }

    // ---------- 8. 全量 JSON 扫描：不得出现时间字段 / estimateMin ----------
    const allJson = collectJsonFiles(tmp);
    const bad = allJson.filter((f) => FORBIDDEN.test(fs.readFileSync(f, 'utf8')));
    check('tasks/runs 所有 JSON 不含时间字段与 estimateMin', bad.length === 0, bad.join(', '));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nCLI 契约自检汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('\nCLI 契约测试异常：', e); process.exit(1); });
