#!/usr/bin/env node
// 估时准确度行为验收：
// 1) 真实 progress CLI：可选 --guess 写入任务级 aiEstimateMin；非法值失败；不填不干扰。
// 2) 真实 estimate.mjs 聚合：AI 预估按置信度加权融合；完成后步骤的实际/预估比例动态校准未完成 ETA。
// 3) 真实 monitor.mjs：/api/state 输出 aiEstimateMin / estimateFormulaMin / estimateAiWeight / estimatePaceFactor。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { aggregateStepEstimates } from '../estimate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const MONITOR = path.join(ROOT, 'monitor.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const failures = [];
function check(ok, name, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}
function history(n = 8, cls = 'dev', actual = 6) {
  return Array.from({ length: n }, (_, i) => ({
    taskId: `h${i}`, stepId: `s${i}`, class: cls, actual, scale: 1, lowConfidence: false,
  }));
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitJson(url) {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); } catch {}
    await wait(150);
  }
  throw new Error('等待接口超时: ' + url);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-estimate-accuracy-'));
const cliEnv = { ...process.env, QB_AGENT_MONITOR_DIR: tmp };
for (const k of ['AGENT_MONITOR_TASK_ID', 'AGENT_MONITOR_CONVERSATION', 'AGENT_MONITOR_SOURCE_APP', 'DOUBAO_OFFICE_APP_ID', 'DOUBAO_OFFICE_AGENT_NAME']) delete cliEnv[k];
function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: cliEnv, encoding: 'utf8' });
}

let monitor = null;
try {
  // ---------- 1. CLI --guess ----------
  let r = cli(['start', '实现页面并测试（带AI预估）', '--id', 'guess-task', '--guess', '23', '--step', '实现响应式页面样式', '--step', '完成交互页面']);
  check(r.status === 0, 'CLI 创建带 --guess 任务成功', r.stderr || r.stdout);
  const guessTask = JSON.parse(fs.readFileSync(path.join(tmp, 'tasks', 'guess-task.json'), 'utf8'));
  check(guessTask.aiEstimateMin === 23, 'CLI --guess 写入 aiEstimateMin=23', JSON.stringify(guessTask.aiEstimateMin));
  r = cli(['start', '不带AI预估的普通任务', '--id', 'plain-task', '--step', '实现页面样式']);
  check(r.status === 0, 'CLI 创建不带 --guess 任务成功', r.stderr || r.stdout);
  const plainTask = JSON.parse(fs.readFileSync(path.join(tmp, 'tasks', 'plain-task.json'), 'utf8'));
  check(!('aiEstimateMin' in plainTask), 'CLI 不填 --guess 时不写 aiEstimateMin');
  r = cli(['start', '非法预估', '--id', 'bad-guess', '--guess', '0', '--step', '实现页面']);
  check(r.status !== 0 && /1–600/.test((r.stderr || '') + (r.stdout || '')), 'CLI --guess 非法值报错', (r.stderr || '') + (r.stdout || ''));

  // ---------- 2. AI 预估融合与动态进度校准（estimate.mjs） ----------
  const hist = history(8, 'dev', 6);
  const devStep = { id: 's1', title: '实现响应式页面样式', agent: 'A', status: 'doing', tags: ['frontend'] };
  const noAi = aggregateStepEstimates([devStep], { historySteps: hist });
  const withAi = aggregateStepEstimates([devStep], { historySteps: hist, aiEstimateMin: 30 });
  check(noAi && withAi && withAi.formulaEstimateMin === noAi.estimateMin, 'AI 融合前公式预估被保留', `formula=${withAi && withAi.formulaEstimateMin} noAi=${noAi && noAi.estimateMin}`);
  check(withAi && withAi.aiEstimateMin === 30 && withAi.aiWeight === 0.35, '中等置信时 AI 权重 35%', `weight=${withAi && withAi.aiWeight}`);
  check(withAi && withAi.estimateMin > noAi.estimateMin && withAi.estimateMin < 30, 'AI 预估与公式结果加权融合而非直接覆盖', `noAi=${noAi.estimateMin} withAi=${withAi.estimateMin}`);
  check(withAi && withAi.remainingMin > noAi.remainingMin, 'AI 融合后剩余时间同步上调', `noAi=${noAi.remainingMin} withAi=${withAi.remainingMin}`);

  const generalStep = { id: 'g1', title: '处理后续事项', agent: 'A', status: 'doing', tags: [] };
  const lowNoAi = aggregateStepEstimates([generalStep], { historySteps: hist });
  const lowAi = aggregateStepEstimates([generalStep], { historySteps: hist, aiEstimateMin: 30 });
  check(lowNoAi && lowNoAi.confidence === 'low', '无分类步骤仍为低置信', `confidence=${lowNoAi && lowNoAi.confidence}`);
  check(lowAi && lowAi.aiWeight === 0.6 && lowAi.estimateMin > lowNoAi.estimateMin, '低置信/补估时提高 AI 权重到 60%', `weight=${lowAi && lowAi.aiWeight} noAi=${lowNoAi.estimateMin} ai=${lowAi.estimateMin}`);

  const doneStep = { id: 'd1', title: '实现页面样式', agent: 'A', status: 'done', tags: ['frontend'], actualMin: 12 };
  const nextStep = { id: 'p1', title: '完成交互页面', agent: 'A', status: 'pending', tags: ['frontend'] };
  const normalPace = aggregateStepEstimates([
    { ...doneStep, actualMin: 6 }, nextStep,
  ], { historySteps: hist });
  const slowPace = aggregateStepEstimates([doneStep, nextStep], { historySteps: hist });
  check(normalPace && slowPace && normalPace.paceFactor === 1 && slowPace.paceFactor === 1.67, '已完成步骤实际超预估时 paceFactor 上调', JSON.stringify({ normal: normalPace && normalPace.paceFactor, slow: slowPace && slowPace.paceFactor }));
  check(slowPace && slowPace.paceSamples === 1 && slowPace.remainingMin > normalPace.remainingMin, '动态校准上调未完成 ETA', `normal=${normalPace && normalPace.remainingMin} slow=${slowPace && slowPace.remainingMin}`);
  check(slowPace && /校准/.test(slowPace.confidenceNote || ''), '置信说明标注动态进度校准', slowPace && slowPace.confidenceNote);

  // ---------- 3. 真实 monitor.mjs 集成 ----------
  const port = await freePort();
  monitor = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: tmp,
      QB_MONITOR_PORT: String(port),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_NO_PROGRESS_MS: String(30 * 60 * 1000),
      QB_MONITOR_STALL_MS: String(120 * 60 * 1000),
    },
    stdio: 'ignore',
  });
  const state = await waitJson(`http://127.0.0.1:${port}/api/state`);
  const gt = (state.tasks || []).find((t) => t.id === 'guess-task');
  const pt = (state.tasks || []).find((t) => t.id === 'plain-task');
  check(gt && gt.aiEstimateMin === 23, 'monitor /api/state 暴露 aiEstimateMin', gt && String(gt.aiEstimateMin));
  check(gt && gt.estimateFormulaMin > 0 && gt.estimateMin > gt.estimateFormulaMin, 'monitor 预估总时长已融合 AI 预估', JSON.stringify(gt && { formula: gt.estimateFormulaMin, est: gt.estimateMin, weight: gt.estimateAiWeight }));
  check(gt && gt.estimateAiWeight === 0.6, '无历史样本时 monitor 使用低置信 AI 权重 60%', gt && String(gt.estimateAiWeight));
  check(gt && gt.estimatePaceFactor === 1 && gt.estimatePaceSamples === 0, '无已完成步骤时 monitor paceFactor=1', JSON.stringify(gt && { f: gt.estimatePaceFactor, n: gt.estimatePaceSamples }));
  check(gt && gt.initialEstimateMin > gt.estimateFormulaMin && gt.initialEstimateMin < gt.aiEstimateMin && gt.estimateMin > gt.estimateFormulaMin, 'monitor 初始/当前预估已包含 AI 融合值', JSON.stringify(gt && { init: gt.initialEstimateMin, est: gt.estimateMin, formula: gt.estimateFormulaMin }));
  check(pt && pt.aiEstimateMin === null && pt.estimateAiWeight === null, '未填 --guess 的普通任务不受 AI 影响', JSON.stringify(pt && { ai: pt.aiEstimateMin, weight: pt.estimateAiWeight }));

  console.log(`\n估时准确度验收汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exitCode = 1; }
} finally {
  try { if (monitor) monitor.kill(); } catch {}
  await wait(200);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}