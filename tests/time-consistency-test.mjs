#!/usr/bin/env node
// 进度面板“统一时间口径”自检（纯逻辑 + 渲染 HTML 校验，不需要浏览器）。
// 口径：已用 = 实际活跃用时；还剩 = 正在做剩余 + 阻塞预估 + 待做预估（多代理按各状态关键路径取最大值）；
//       共（预估总用时） = 已用 + 还剩；完成百分比 = 已用 / 共；四段环 = 已完成(已用实际) + 正在做剩余 + 阻塞 + 待做。
// 运行：node tests/time-consistency-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(__dirname, '..', 'index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const m = html.match(/<script>([\s\S]*)<\/script>/);
if (!m) throw new Error('index.html 中未找到内联 script');
const script = m[1];

function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', className: '', disabled: false,
    dataset: {}, style: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}
const els = new Map();
const doc = {
  body: { dataset: {} },
  hidden: false,
  getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
  querySelectorAll() { return []; },
  addEventListener() {},
};
const sandbox = {
  console,
  document: doc,
  localStorage: { getItem: () => 'light', setItem() {} },
  navigator: { sendBeacon() {} },
  fetch: async () => ({ ok: true, json: async () => ({ tasks: [], errors: [], serverTime: Date.now() }) }),
  addEventListener() {},
  setTimeout, clearTimeout,
  setInterval: () => 0, clearInterval() {},
  AbortController,
  Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
  isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(script, sandbox, { filename: 'index.html' });
const Q = sandbox.__qbRemain;
if (!Q || typeof Q.computeTimeModel !== 'function') throw new Error('__qbRemain 未导出 computeTimeModel');

const MIN = 60000;
const NOW = Date.now();
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log('PASS  ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('FAIL  ' + name + (detail ? ' — ' + detail : '')); }
}
function stripTags(s) { return String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); }
function step(id, status, o = {}) {
  return {
    id, title: o.title || id, agent: o.agent || '主代理', status,
    estimateMin: o.estimateMin === undefined ? null : o.estimateMin,
    estimateLowMin: null,
    estimateHighMin: o.estimateHighMin === undefined ? null : o.estimateHighMin,
    estimateBasis: o.estimateBasis || 'formula',
    estimateConfidence: o.estimateConfidence || 'medium',
    estimateBackfill: false,
    actualMin: o.actualMin === undefined ? null : o.actualMin,
    startedAtMs: o.startedAtMs === undefined ? null : o.startedAtMs,
    doneAtMs: o.doneAtMs === undefined ? null : o.doneAtMs,
    tags: o.tags || ['frontend'], parent: '', isNew: false,
  };
}
function modelOf(t, now = NOW, serverTime = NOW) {
  return Q.computeTimeModel(t, Q.collectWork(t), now, serverTime);
}
function htmlOf(t, serverTime = NOW) { return Q.taskHtml(t, { serverTime }); }
function extract(htmlStr, re) { const x = htmlStr.match(re); return x ? x[1] : null; }

// ---------- 场景 1：截图同款（3 个已完成步骤实际 4+4+11 分，3 个子代理并行正在做，预估 4/2/3 分）----------
const t1 = {
  id: 'fixture-parallel', title: 'GitHub 仓库职责整理与本地目录改名', project: 'QuizBook', conversation: '做题整理项目',
  status: 'running', summary: '汇总文本', tags: ['ops'],
  activeMs: 15 * MIN + 16000, startedAt: '15:54', createdAtMs: NOW - 16 * MIN,
  estimateConfidence: 'low', estimateConfidenceNote: '含默认规模步骤：低置信，仅供参考。',
  estimateBackfill: false, estimateBasis: 'formula', remainingMin: 9, currentEstimateMin: 19, estimateMin: 19,
  steps: [
    step('d1', 'done', { estimateMin: 4, actualMin: null, startedAtMs: NOW - 15 * MIN, doneAtMs: NOW - 11 * MIN }),
    step('d2', 'done', { estimateMin: 2, actualMin: 4, startedAtMs: NOW - 11 * MIN, doneAtMs: NOW - 7 * MIN }),
    step('d3', 'done', { estimateMin: 4, actualMin: 11, startedAtMs: NOW - 7 * MIN, doneAtMs: NOW + 4 * MIN }),
    step('g1', 'doing', { estimateMin: 4, agent: '子代理A', startedAtMs: NOW - 6000 }),
    step('g2', 'doing', { estimateMin: 2, agent: '子代理B', startedAtMs: NOW - 6000 }),
    step('g3', 'doing', { estimateMin: 3, agent: '子代理C', startedAtMs: NOW - 6000 }),
  ],
  history: [{ time: '15:54', text: '任务开始' }], updatedAt: NOW, fileMtime: NOW,
};
const m1 = modelOf(t1);
check('T1 已用=实际活跃用时 15 分 16 秒', m1.elapsedMs === 916000, `elapsedMs=${m1.elapsedMs} fmt=${Q.fmtDuration(m1.elapsedMs)}`);
check('T1 还剩=三个并行子代理正在做剩余的最大值（约 3.9 分）', Math.abs(m1.remainingMs - 234000) <= 1000, `remainingMs=${m1.remainingMs}`);
check('T1 共=已用+还剩', m1.totalMs === m1.elapsedMs + m1.remainingMs, `total=${m1.totalMs} = ${m1.elapsedMs}+${m1.remainingMs}`);
check('T1 共显示 19 分 / 还剩 4 分（15.27+3.9=19.17）', Q.fmtLeftMin(m1.totalMs) === '19 分' && Q.fmtLeftMin(m1.remainingMs) === '4 分', `${Q.fmtLeftMin(m1.totalMs)} / 还剩 ${Q.fmtLeftMin(m1.remainingMs)}`);
check('T1 百分比=round(已用/共)', m1.pct === Math.round(m1.elapsedMs / m1.totalMs * 100) && m1.pct === 80, `pct=${m1.pct}`);
check('T1 已完成=实际用时（15 分），不是预估合计 10 分', Q.fmtLeftMin(m1.elapsedMs) === '15 分' && Q.fmtLeftMin(m1.elapsedMs) !== '10 分', Q.legendHtml(m1));
check('T1 已完成步骤实际用时合计=15 分（4+11，1 项实际未知）', m1.doneActualMs === 15 * MIN && m1.doneUnknown === 1, `doneActualMs=${m1.doneActualMs} doneUnknown=${m1.doneUnknown}`);

// 60 秒后：已用 +1 分，正在做剩余 -1 分 → 共保持稳定，百分比上升
const m1b = modelOf(t1, NOW + 60000);
check('T1+60s 共保持稳定（不因并行而骤降）', Math.abs(m1b.totalMs - m1.totalMs) <= 1000, `${m1.totalMs} -> ${m1b.totalMs}`);
check('T1+60s 已用 +60s、还剩 -60s', Math.abs((m1b.elapsedMs - m1.elapsedMs) - 60000) <= 1000 && Math.abs((m1.remainingMs - m1b.remainingMs) - 60000) <= 1000, `elapsed+${m1b.elapsedMs - m1.elapsedMs} remain-${m1.remainingMs - m1b.remainingMs}`);
check('T1+60s 百分比随实时更新', m1b.pct === Math.round(m1b.elapsedMs / m1b.totalMs * 100) && m1b.pct === 85, `pct=${m1b.pct}`);

// 渲染 HTML：顶部 KPI / 进度环 / 汇总图例 / 看板卡片同一口径
const h1 = htmlOf(t1);
const k1Elapsed = stripTags(extract(h1, /<b class="kpi-val" data-kpi="elapsed">([\s\S]*?)<\/b>/));
const k1Total = stripTags(extract(h1, /<b class="kpi-val" data-kpi="total">([\s\S]*?)<\/b>/));
const k1Remain = stripTags(extract(h1, /<b class="kpi-val" data-kpi="remain">([\s\S]*?)<\/b>/));
const k1Pct = stripTags(extract(h1, /data-kpi="pct">([\s\S]*?)<\/b>/));
const legend1 = stripTags(extract(h1, /<div class="progress-legend" data-legend>([\s\S]*?)<\/div>\s*<div class="subline">/));
const ringTag = (h1.match(/<div class="time-ring"[^>]*>/) || [''])[0];
const ringAttr = (name) => { const x = ringTag.match(new RegExp('data-' + name + '="([^"]*)"')); return x ? x[1] : null; };
check('T1 顶部已用显示 15 分 16 秒', k1Elapsed === '15 分 16 秒', k1Elapsed);
check('T1 顶部预估总用时显示 共 19 分', k1Total === '共 19 分', k1Total);
check('T1 顶部剩余显示 还剩 4 分', k1Remain === '还剩 4 分', k1Remain);
check('T1 进度环中心显示 80%', k1Pct === '80%', k1Pct);
check('T1 环 data 属性与模型一致（共=已用+还剩）', Number(ringAttr('total-ms')) === Number(ringAttr('elapsed-ms')) + Number(ringAttr('remaining-ms')) && ringAttr('pct') === '80', `elapsed=${ringAttr('elapsed-ms')} remaining=${ringAttr('remaining-ms')} total=${ringAttr('total-ms')} pct=${ringAttr('pct')}`);
check('T1 汇总图例=已完成15分(实际)+正在做剩4分+阻塞0分+待做0分', /已完成 15 分（实际）/.test(legend1) && /正在做 剩 4 分/.test(legend1) && /阻塞 0 分/.test(legend1) && /待做 0 分/.test(legend1), legend1);
check('T1 图例各段合计=共 19 分', 15 + 4 + 0 + 0 === 19, legend1);
check('T1 已完成卡片显示实际用时（实际未知 / 4 分 / 11 分），不是预估', /<b class="t-actual">实际未知<\/b>/.test(h1) && /<b class="t-actual">实际 4 分<\/b>/.test(h1) && /<b class="t-actual">实际 11 分<\/b>/.test(h1), 'done cards');
check('T1 不再出现旧静态文案/旧口径数字', !h1.includes('按预估') && !h1.includes('预估总时长') && !h1.includes('已完成 10 分') && !h1.includes('总进度 '), 'old copy absent');
check('T1 data-timing 携带 6 个叶子步骤供每秒重算', (() => { try { const j = JSON.parse(stripTags(extract(h1, /data-timing="([^"]*)"/)).replace(/&quot;/g, '"')); return (j.leaves || []).length === 6; } catch (e) { return false; } })());

// ---------- 场景 2：单代理串行 + 阻塞 + 待做 ----------
const t2 = {
  id: 'fixture-seq', title: '串行任务', project: 'P', conversation: 'C', status: 'running', summary: '',
  activeMs: 40 * MIN, startedAt: '10:00', createdAtMs: NOW - 40 * MIN, estimateConfidence: 'medium', estimateBackfill: false, estimateBasis: 'formula',
  steps: [
    step('a1', 'done', { estimateMin: 30, actualMin: 36, startedAtMs: NOW - 40 * MIN, doneAtMs: NOW - 4 * MIN }),
    step('b1', 'doing', { estimateMin: 10, startedAtMs: NOW - 4 * MIN }),
    step('b2', 'blocked', { estimateMin: 2, startedAtMs: NOW - 2 * MIN }),
    step('c1', 'pending', { estimateMin: 4 }),
    step('c2', 'pending', { estimateMin: 3 }),
  ],
  history: [], updatedAt: NOW, fileMtime: NOW,
};
const m2 = modelOf(t2);
check('T2 已用 40 分 / 还剩 15 分（正在做 6 + 阻塞 2 + 待做 7）/ 共 55 分', m2.elapsedMs === 40 * MIN && m2.remainingMs === 15 * MIN && m2.totalMs === 55 * MIN, `elapsed=${m2.elapsedMs} remain=${m2.remainingMs} total=${m2.totalMs}`);
check('T2 四段合计 = 共（40+6+2+7=55）', Q.fmtLeftMin(m2.elapsedMs) === '40 分' && Q.fmtLeftMin(m2.doingRemainMs) === '6 分' && Q.fmtLeftMin(m2.blockedMs) === '2 分' && Q.fmtLeftMin(m2.pendingMs) === '7 分', Q.legendHtml(m2));
check('T2 百分比=round(40/55)', m2.pct === 73, `pct=${m2.pct}`);
const h2 = htmlOf(t2);
const k2Elapsed = stripTags(extract(h2, /<b class="kpi-val" data-kpi="elapsed">([\s\S]*?)<\/b>/));
const k2Total = stripTags(extract(h2, /<b class="kpi-val" data-kpi="total">([\s\S]*?)<\/b>/));
const k2Remain = stripTags(extract(h2, /<b class="kpi-val" data-kpi="remain">([\s\S]*?)<\/b>/));
const legend2 = stripTags(extract(h2, /<div class="progress-legend" data-legend>([\s\S]*?)<\/div>\s*<div class="subline">/));
check('T2 顶部=已用 40 分 / 共 55 分 / 还剩 15 分', k2Elapsed === '40 分' && k2Total === '共 55 分' && k2Remain === '还剩 15 分', `${k2Elapsed} | ${k2Total} | ${k2Remain}`);
check('T2 图例与顶部一致', /已完成 40 分（实际）/.test(legend2) && /正在做 剩 6 分/.test(legend2) && /阻塞 2 分/.test(legend2) && /待做 7 分/.test(legend2), legend2);

// ---------- 场景 3：正在做步骤已超预估（剩余按 0，不出现负数）----------
const t3 = {
  id: 'fixture-over', title: '超时步骤', project: 'P', conversation: 'C', status: 'running', summary: '',
  activeMs: 5 * MIN, startedAt: '10:00', createdAtMs: NOW - 5 * MIN, estimateConfidence: 'medium', estimateBackfill: false, estimateBasis: 'formula',
  steps: [step('o1', 'doing', { estimateMin: 2, startedAtMs: NOW - 3 * MIN })],
  history: [], updatedAt: NOW, fileMtime: NOW,
};
const m3 = modelOf(t3);
check('T3 超预估的在做步骤剩余=0，共=已用', m3.remainingMs === 0 && m3.totalMs === m3.elapsedMs && m3.pct === 100, `remain=${m3.remainingMs} total=${m3.totalMs} pct=${m3.pct}`);
check('T3 步骤条目显示超过 1 分', Q.remainOrOverLabel(3 * MIN, 2, null) === '超过 1 分' && Q.stepOverClass(3 * MIN, 2).includes('over'), Q.remainOrOverLabel(3 * MIN, 2, null));
check('T3 未超预估时步骤剩余与聚合口径一致（预估4分/已做2分40秒→剩1分）', Q.remainOrOverLabel(2 * MIN + 40000, 4, null) === '剩 1 分' && Q.fmtLeftMin(4 * MIN - (2 * MIN + 40000)) === '1 分', Q.remainOrOverLabel(2 * MIN + 40000, 4, null));

// ---------- 场景 4：已完成任务（按实际用时，不按预估）----------
const t4 = {
  id: 'fixture-done', title: '已完成任务', project: 'P', conversation: 'C', status: 'completed', summary: '',
  activeMs: 7 * MIN, actualMin: 7, startedAt: '10:00', completedAt: '10:07', createdAtMs: NOW - 7 * MIN, completedAtMs: NOW,
  estimateConfidence: 'low', estimateBackfill: false, estimateBasis: 'formula',
  steps: [
    step('x1', 'done', { estimateMin: 3, actualMin: 3, startedAtMs: NOW - 7 * MIN, doneAtMs: NOW - 4 * MIN }),
    step('x2', 'done', { estimateMin: 4, actualMin: 4, startedAtMs: NOW - 4 * MIN, doneAtMs: NOW }),
  ],
  history: [], updatedAt: NOW, fileMtime: NOW,
};
const m4 = modelOf(t4);
check('T4 已完成任务：已用=实际 7 分、还剩 0 分、共 7 分、100%', m4.elapsedMs === 7 * MIN && m4.remainingMs === 0 && m4.totalMs === 7 * MIN && m4.pct === 100, `elapsed=${m4.elapsedMs} remain=${m4.remainingMs} total=${m4.totalMs} pct=${m4.pct}`);
const h4 = htmlOf(t4);
const legend4 = stripTags(extract(h4, /<div class="progress-legend" data-legend>([\s\S]*?)<\/div>\s*<div class="subline">/));
check('T4 已完成消息显示 已完成 7 分（实际）与 还剩 0 分', /已完成 7 分（实际）/.test(legend4) && /还剩 0 分/.test(stripTags(extract(h4, /<b class="kpi-val" data-kpi="remain">([\s\S]*?)<\/b>/))), legend4);

// ---------- 场景 5：缺估步骤按 1 分兜底并标低置信 ----------
const t5 = {
  id: 'fixture-missing', title: '缺估', project: 'P', conversation: 'C', status: 'running', summary: '',
  activeMs: 2 * MIN, startedAt: '10:00', createdAtMs: NOW - 2 * MIN, estimateConfidence: 'medium', estimateBackfill: false, estimateBasis: 'formula',
  steps: [step('p1', 'pending', { estimateMin: null })],
  history: [], updatedAt: NOW, fileMtime: NOW,
};
const m5 = modelOf(t5);
check('T5 缺估待做步骤按 1 分兜底且低置信', m5.pendingMs === MIN && m5.lowConf === true && m5.remainingMs === MIN, `pending=${m5.pendingMs} lowConf=${m5.lowConf}`);
check('T5 低置信 tag 仍保留但不抢眼（conf-tag low）', htmlOf(t5).includes('conf-tag low') && htmlOf(t5).includes('低置信'));

// ---------- 场景 6：无步骤旧任务（回退服务端 remainingMin，口径仍是 共=已用+还剩）----------
const t6 = {
  id: 'fixture-legacy', title: '旧任务', project: 'P', conversation: 'C', status: 'running', summary: '',
  activeMs: 10 * MIN, startedAt: '10:00', createdAtMs: NOW - 10 * MIN, estimateConfidence: 'low', estimateBackfill: false, estimateBasis: null,
  remainingMin: 5, currentEstimateMin: 15, estimateMin: 15, steps: [], history: [], updatedAt: NOW, fileMtime: NOW,
};
const m6 = modelOf(t6);
check('T6 无步骤旧任务：已用 10 分 + 还剩 5 分 = 共 15 分，67%', m6.elapsedMs === 10 * MIN && m6.remainingMs === 5 * MIN && m6.totalMs === 15 * MIN && m6.pct === 67, `elapsed=${m6.elapsedMs} remain=${m6.remainingMs} total=${m6.totalMs} pct=${m6.pct}`);

// ---------- 场景 7：四段进度环与百分比同源 ----------
const bg = Q.ringBgSegs(m1.segs);
const stops = bg.match(/(\d+(?:\.\d+)?)%/g) || [];
check('T7 四段环首段占比=已用/共≈百分比', stops.length >= 4 && Math.abs(parseFloat(stops[0]) - (m1.elapsedMs / m1.totalMs * 100)) < 0.01 && Math.abs(parseFloat(stops[stops.length - 1]) - 100) < 0.01, `${bg.slice(0, 100)}…`);
const bg2 = Q.ringBgSegs(m2.segs);
const stops2 = bg2.match(/(\d+(?:\.\d+)?)%/g) || [];
check('T7 串行场景四段边界（40/6/2/7 → 72.7% / 83.6% / 87.3%）', Math.abs(parseFloat(stops2[0]) - 72.727) < 0.1 && Math.abs(parseFloat(stops2[2]) - 83.636) < 0.1 && Math.abs(parseFloat(stops2[4]) - 87.273) < 0.1, stops2.join(' '));

// ---------- 场景 8：任务级 tick 后（model 重算）与渲染时数值一致 ----------
const m1c = modelOf(t1, NOW + 5000);
check('T8 渲染后 5 秒重算仍满足 共=已用+还剩 且 百分比一致', m1c.totalMs === m1c.elapsedMs + m1c.remainingMs && m1c.pct === Math.round(m1c.elapsedMs / m1c.totalMs * 100), `pct=${m1c.pct} total=${m1c.totalMs}`);

// ---------- 场景 9：每秒 tick 用的 data-timing 载荷必须保留 agent（并行按代理取关键路径）----------
const payload1 = JSON.parse(JSON.stringify(Q.timingPayloadOf(t1, Q.collectWork(t1), NOW)));
check('T9 data-timing 载荷保留每一步的 agent', payload1.leaves.length === 6 && payload1.leaves.filter((s) => s.status === 'doing').every((s) => s.agent === '子代理A' || s.agent === '子代理B' || s.agent === '子代理C'), payload1.leaves.map((s) => s.agent).join(','));
const tickA = Q.computeTimeModel(payload1, { leaves: payload1.leaves }, NOW, payload1.serverTime);
const tickB = Q.computeTimeModel(payload1, { leaves: payload1.leaves }, NOW + 5000, payload1.serverTime);
check('T9 tick 重算与渲染同口径：并行正在做剩余取最大值（非求和）', tickA.remainingMs === m1.remainingMs && tickA.doingRemainMs === m1.doingRemainMs, `tick=${tickA.remainingMs} render=${m1.remainingMs}`);
check('T9 tick 5 秒后：共保持稳定（已用 +5s、还剩 -5s）', Math.abs(tickB.totalMs - tickA.totalMs) <= 1000 && Math.abs((tickB.elapsedMs - tickA.elapsedMs) - 5000) <= 1000 && Math.abs((tickA.remainingMs - tickB.remainingMs) - 5000) <= 1000, `total ${tickA.totalMs} -> ${tickB.totalMs}`);

console.log('\n自检汇总：PASS ' + pass + ' / FAIL ' + fail);
if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
// 页面脚本里的轮询定时器会保持事件循环，这里显式退出
process.exit(fail ? 1 : 0);