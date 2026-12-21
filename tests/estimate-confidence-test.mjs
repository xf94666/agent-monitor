#!/usr/bin/env node
// 估时置信度行为验收：
// 1) progress CLI 新建步骤只有 tags: []、没有规模字段；标题能分类且历史样本充足时，
//    不能再被当作历史补估(backfill)而恒定低置信；
// 2) 真正无法分类的步骤仍保持 backfill / low，样本不足仍 low；
// 3) 聚合置信度不再因“默认规模”把有分类的步骤强行降为 low。
import { estimateStepLeaf, aggregateStepEstimates } from '../estimate.mjs';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

function history(n, cls = 'dev') {
  return Array.from({ length: n }, (_, i) => ({
    taskId: `h${i}`,
    stepId: `s${i}`,
    class: cls,
    actual: 6,
    scale: 1,
    lowConfidence: false,
  }));
}

// progress.mjs 新建步骤的真实形状：tags 为空，无 scope/complexity/files/lines。
const cliStep = { id: 's1', title: '实现响应式页面并调整样式', agent: '执行A', status: 'doing', tags: [] };

const r1 = estimateStepLeaf(cliStep, { historySteps: history(8, 'dev') });
check('CLI 空标签步骤可由标题分类', r1.cls === 'dev', `cls=${r1.cls}`);
check('标题可分类且有历史样本 → 不再按补估处理', r1.backfill === false && r1.basis === 'formula', `basis=${r1.basis} backfill=${r1.backfill}`);
check('标题可分类且有历史样本 → medium 而非恒 low', r1.confidence === 'medium', `confidence=${r1.confidence}`);

// 默认规模（未填 scope/complexity/files/lines）不再单独把有分类的步骤判低置信。
const r2 = estimateStepLeaf({ id: 's2', title: '调整页面样式', status: 'doing', tags: [] }, { historySteps: history(8, 'dev') });
check('默认规模有足够样本仍为 medium', r2.scaleDefaulted === true && r2.confidence === 'medium', `scaleDefaulted=${r2.scaleDefaulted} confidence=${r2.confidence}`);

// 真正无分类线索的步骤仍应低置信补估。
const r3 = estimateStepLeaf({ id: 's3', title: '处理后续事项', status: 'doing', tags: [] }, { historySteps: history(8, 'dev') });
check('无法分类的步骤仍为 general', r3.cls === 'general', `cls=${r3.cls}`);
check('无法分类的步骤仍为 backfill + low', r3.backfill === true && r3.basis === 'backfill' && r3.confidence === 'low', `basis=${r3.basis} confidence=${r3.confidence}`);

// 样本不足 6 个时仍保持 low。
const r4 = estimateStepLeaf({ id: 's4', title: '实现接口并测试', status: 'doing', tags: [] }, { historySteps: history(2, 'dev') });
check('有分类但样本不足 6 个仍为 low', r4.cls === 'dev' && r4.confidence === 'low', `cls=${r4.cls} confidence=${r4.confidence}`);

// 聚合：默认规模的有分类步骤不应把任务置信度强行拉低。
const agg1 = aggregateStepEstimates([
  { id: 's1', title: '调整页面样式', status: 'doing', agent: '执行A', tags: [] },
], { historySteps: history(8, 'dev') });
check('聚合置信度：有分类默认规模步骤 → medium', agg1 && agg1.confidence === 'medium', `confidence=${agg1 && agg1.confidence} note=${agg1 && agg1.confidenceNote}`);
check('聚合 basis：不再误标 mixed/backfill', agg1 && agg1.basis === 'formula' && agg1.backfill === false, `basis=${agg1 && agg1.basis} backfill=${agg1 && agg1.backfill}`);

// 聚合：存在无法分类步骤时仍低置信。
const agg2 = aggregateStepEstimates([
  { id: 's1', title: '调整页面样式', status: 'doing', agent: '执行A', tags: [] },
  { id: 's2', title: '处理后续事项', status: 'pending', agent: '执行A', tags: [] },
], { historySteps: history(8, 'dev') });
check('聚合置信度：含 general 补估步骤 → low', agg2 && agg2.confidence === 'low', `confidence=${agg2 && agg2.confidence}`);

// 聚合：monitor 归一化后的步骤使用 estimate* 字段名，聚合时必须沿用 medium/class 而不是回落成 low。
const agg3 = aggregateStepEstimates([
  {
    id: 's1', title: '调整页面样式', status: 'doing', agent: '执行A', tags: ['frontend'],
    estimateMin: 5, estimateLowMin: 2, estimateHighMin: 12,
    estimateBasis: 'formula', estimateClass: 'dev', estimateConfidence: 'medium',
    estimateScale: 1, estimateScaleDefaulted: true, estimateSampleCount: 26, estimateBackfill: false,
  },
], { historySteps: history(8, 'dev') });
check('聚合置信度：沿用 monitor 归一化步骤的 medium', agg3 && agg3.confidence === 'medium', `confidence=${agg3 && agg3.confidence} note=${agg3 && agg3.confidenceNote}`);
check('聚合置信度：沿用 monitor 归一化步骤的类别', agg3 && agg3.basis === 'formula' && agg3.backfill === false, `basis=${agg3 && agg3.basis} backfill=${agg3 && agg3.backfill}`);

// 任务名也参与标题关键词推断（monitor 传入 taskTitle）。
const r5 = estimateStepLeaf({ id: 's5', title: '补充附录与图例', status: 'doing', tags: [] }, {
  taskTitle: '学科评估设计方案文档整理',
  historySteps: history(8, 'docs'),
});
check('步骤标题可结合任务名推断为文档类', r5.cls === 'docs', `cls=${r5.cls}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);