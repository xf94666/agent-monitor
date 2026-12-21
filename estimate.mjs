#!/usr/bin/env node
// v3 估时模型：5 类任务类型 + “实际用时（分钟）基准” + 规模层级收缩 + 按代理并行合成总估/剩余 ETA，
// 并导出留一回测（嵌套选型 + bootstrap 置信区间）。历史步骤样本的基准来自本机实测中位数收缩，
// 不再把 AI 手填 est 与 actual 的 ratio 乘到公式上。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.QB_AGENT_MONITOR_DIR ? path.resolve(process.env.QB_AGENT_MONITOR_DIR) : DIR;
const TASKS_DIR = path.join(DATA_DIR, 'tasks');

// 5 类任务类型 + 通用兜底类：basePrior 是默认规模叶子步骤的典型实际用时（分钟，本机样本中位数先验），
// scopeWeight 是结构化规模权重。
export const TASK_CLASSES = {
  dev: { label: '开发实现', tags: ['backend', 'frontend', 'android', 'ui', 'refactor', 'fix', 'debug'], basePrior: 6, scopeWeight: 1.0 },
  verify: { label: '测试验收', tags: ['test', 'ui-test', 'browser', 'device', 'verify', 'review'], basePrior: 2, scopeWeight: 0.8 },
  docs: { label: '文档整理', tags: ['docs', 'report', 'research'], basePrior: 1, scopeWeight: 0.6 },
  ops: { label: '运维执行', tags: ['ops', 'deploy', 'ssh', 'remote', 'git', 'python'], basePrior: 3, scopeWeight: 0.8 },
  investigate: { label: '排查清理', tags: ['investigate', 'readonly', 'disk', 'network', 'registry', 'cleanup'], basePrior: 14, scopeWeight: 1.3 },
  general: { label: '通用', tags: [], basePrior: 6, scopeWeight: 1.0 },
};

const CLASS_ORDER = ['dev', 'verify', 'docs', 'ops', 'investigate'];
const ALL_CLASSES = [...CLASS_ORDER, 'general'];
const DONE_STATUSES = ['done', 'completed', 'finished'];

const TAG_ALIASES = new Map([
  ['docs', 'docs'], ['doc', 'docs'], ['文档', 'docs'],
  ['backend', 'backend'], ['后端', 'backend'], ['api', 'backend'],
  ['frontend', 'frontend'], ['前端', 'frontend'], ['ui', 'frontend'],
  ['test', 'test'], ['测试', 'test'], ['unit', 'test'],
  ['ui-test', 'ui-test'], ['浏览器', 'ui-test'], ['chrome', 'ui-test'],
  ['browser', 'browser'], ['浏览器验收', 'browser'],
  ['deploy', 'deploy'], ['部署', 'deploy'], ['ops', 'deploy'],
  ['remote', 'remote'], ['远端', 'remote'],
  ['device', 'device'], ['平板', 'device'], ['adb', 'device'],
  ['debug', 'debug'], ['调试', 'debug'], ['fix', 'debug'],
  ['refactor', 'refactor'], ['重构', 'refactor'],
  ['report', 'report'], ['research', 'research'], ['verify', 'verify'],
  ['readonly', 'readonly'], ['disk', 'disk'], ['network', 'network'],
  ['registry', 'registry'], ['cleanup', 'cleanup'], ['ssh', 'ssh'],
  ['git', 'git'], ['python', 'python'], ['android', 'android'], ['review', 'review'],
]);

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round5(n) { return Math.max(5, Math.round(n / 5) * 5); }
function round2(n) { return Math.round(n * 100) / 100; }
function round1(n) { return Math.round(n * 10) / 10; }
function median(list) {
  const arr = list.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!arr.length) return NaN;
  const mid = Math.floor(arr.length / 2);
  return arr.length % 2 ? arr[mid] : (arr[mid - 1] + arr[mid]) / 2;
}
function mean(list) {
  if (!list.length) return NaN;
  return list.reduce((a, b) => a + b, 0) / list.length;
}
function quantile(sorted, p) {
  if (!sorted.length) return NaN;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}
export function normalizeTags(input) {
  let arr = input;
  if (typeof arr === 'string') arr = arr.split(',');
  if (!Array.isArray(arr)) return [];
  return [...new Set(arr.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean)
    .map((x) => TAG_ALIASES.get(x) || x))];
}

// 按 dev→verify→docs→ops→investigate 顺序命中任一标签即返回该类；多标签取靠前的类；都不命中返回 general。
export function classifyTags(tags) {
  const arr = normalizeTags(tags);
  for (const cls of CLASS_ORDER) {
    const tagSet = new Set(TASK_CLASSES[cls].tags);
    if (arr.some((t) => tagSet.has(t))) return cls;
  }
  return 'general';
}

// 叶子步骤：过滤掉被其他步骤 parent 引用的父步骤；无 parent 字段时原样返回（兼容旧数据）。
export function leafSteps(steps) {
  const arr = Array.isArray(steps) ? steps : [];
  const parentIds = new Set(arr.map((s) => s && s.parent).filter(Boolean));
  return arr.filter((s) => s && !parentIds.has(s.id));
}

// 顶层 tags 为空时，从步骤 tags 频次推断任务标签；频次相同按类顺序优先。
export function inferTaskTags(rawSteps, rawTags) {
  const existing = normalizeTags(rawTags);
  if (existing.length) return existing;
  const steps = Array.isArray(rawSteps) ? rawSteps : [];
  const freq = new Map();
  for (const s of steps) {
    for (const t of normalizeTags(s && s.tags)) freq.set(t, (freq.get(t) || 0) + 1);
  }
  if (!freq.size) return [];
  const rank = (t) => {
    const c = classifyTags([t]);
    const i = CLASS_ORDER.indexOf(c);
    return i === -1 ? 99 : i;
  };
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || rank(a[0]) - rank(b[0]))
    .slice(0, 5)
    .map(([t]) => t);
}

// ---------- 规模因子 ----------

const SCOPE_MAP = { tiny: 0.5, small: 0.75, medium: 1, large: 1.5, xlarge: 2 };

export function estimateScale(opts = {}) {
  const hasFiles = opts.files != null && opts.files !== '';
  const hasLines = opts.lines != null && opts.lines !== '';
  const hasScope = opts.scope != null && opts.scope !== '';
  const hasComplexity = opts.complexity != null && opts.complexity !== '';

  let scopeN = 1;
  if (hasScope) {
    const sv = opts.scope;
    if (typeof sv === 'number' || /^[\d.]+$/.test(String(sv))) scopeN = clamp(Number(sv), 0.25, 4);
    else scopeN = SCOPE_MAP[String(sv).toLowerCase()] ?? 1;
  }
  const files = hasFiles ? Math.max(0, num(opts.files)) : 0;
  const lines = hasLines ? Math.max(0, num(opts.lines)) : 0;
  const filesF = 1 + 0.1 * Math.min(6, Math.max(0, files - 1));
  const linesF = hasLines ? clamp(1 + 0.25 * Math.log2(Math.max(1, lines) / 80), 0.6, 2.0) : 1;
  const complexityN = hasComplexity ? clamp(num(opts.complexity), 0.5, 3) : 1;

  const scale = round2(clamp(scopeN * linesF * filesF * complexityN, 0.25, 4));
  const defaulted = !(hasFiles || hasLines || hasScope || hasComplexity);
  return { scale, defaulted, inputs: { scope: scopeN, files, lines, complexity: complexityN } };
}

// ---------- 类基准（分钟）层级收缩 ----------

const SHRINK_K = 3;

function computeBases(samples, priors, opts = {}) {
  const reliable = samples.filter((s) => s.actual > 0 && !s.lowConfidence && s.class !== 'general');
  const ds = reliable.map((s) => s.actual / (s.scale || 1));
  const globalMedian = ds.length ? median(ds) : 6;
  const bases = {}, counts = {}, medians = {}, spreads = {};
  for (const cls of ALL_CLASSES) {
    const prior = priors[cls] ?? 6;
    const clsSamples = reliable.filter((s) => s.class === cls);
    const n = clsSamples.length;
    counts[cls] = n;
    const dArr = clsSamples.map((s) => s.actual / (s.scale || 1));
    const m = median(dArr);
    medians[cls] = Number.isFinite(m) ? round1(m) : null;
    let base;
    if (n === 0) {
      base = prior;
    } else {
      const shrunk = (n * m + SHRINK_K * prior) / (n + SHRINK_K);
      base = clamp(shrunk, 0.5 * prior, 3 * prior);
    }
    bases[cls] = round1(base);

    // 残差比 → 保守区间，向 [0.4, 2.5] 收缩。
    let lowFactor = 0.4;
    let highFactor = 2.5;
    if (n > 0) {
      const ratios = clsSamples
        .map((s) => s.actual / (base * (s.scale || 1)))
        .filter(Number.isFinite)
        .sort((a, b) => a - b);
      const q20 = quantile(ratios, 0.2);
      const q80 = quantile(ratios, 0.8);
      lowFactor = (n * q20 + SHRINK_K * 0.4) / (n + SHRINK_K);
      highFactor = (n * q80 + SHRINK_K * 2.5) / (n + SHRINK_K);
    }
    spreads[cls] = {
      lowFactor: round2(clamp(lowFactor, 0.25, 1)),
      highFactor: round2(clamp(highFactor, 1, 4)),
    };
  }
  return { bases, counts, medians, spreads, priors, globalMedian };
}

export function classBases(historySteps, opts = {}) {
  const arr = Array.isArray(historySteps) ? historySteps : [];
  const priors = Object.fromEntries(ALL_CLASSES.map((c) => [c, TASK_CLASSES[c].basePrior]));
  return computeBases(arr, priors, opts);
}

// ---------- 时钟解析与活跃用时（保留旧逻辑） ----------

function rawClockToMs(value, refMs) {
  const m = String(value || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return NaN;
  const h = Number(m[1]), min = Number(m[2]), sec = Number(m[3] || 0);
  if (h > 23 || min > 59 || sec > 59) return NaN;
  const d = new Date(refMs);
  d.setHours(h, min, sec, 0);
  let ms = d.getTime();
  if (ms - refMs > 12 * 3600 * 1000) ms -= 24 * 3600 * 1000;
  return ms;
}
function obsTimeMs(value, refMs) {
  if (value == null) return NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const n = Number(value);
  if (Number.isFinite(n) && n > 1e12) return n; // epoch ms
  return rawClockToMs(value, refMs);
}
function stepClockMinutes(step, refMs) {
  const start = rawClockToMs(step.startedAt || step.startAt || step.beginAt || step.started, refMs);
  const done = rawClockToMs(step.doneAt || step.completedAt, refMs);
  if (!Number.isFinite(start) || !Number.isFinite(done)) return { minutes: 0, done: NaN };
  let diff = done - start;
  if (diff < 0) diff += 24 * 3600 * 1000;
  return { minutes: Math.round(diff / 60000), done };
}

const IDLE_GAP_MS = 2 * 3600 * 1000;
const IDLE_GRACE_MS = 15 * 60 * 1000;
function mergeIntervals(intervals) {
  if (!intervals.length) return [];
  const sorted = intervals.slice().sort((a, b) => a[0] - b[0]);
  const out = [];
  let curS = sorted[0][0], curE = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= curE) curE = Math.max(curE, e);
    else { out.push([curS, curE]); curS = s; curE = e; }
  }
  out.push([curS, curE]);
  return out;
}
function subtractRange(intervals, c0, c1) {
  const out = [];
  for (const [s, e] of intervals) {
    if (e <= c0 || s >= c1) { out.push([s, e]); continue; }
    if (s < c0) out.push([s, c0]);
    if (e > c1) out.push([c1, e]);
  }
  return out;
}
function trimIdleGaps(intervals, eventTimes) {
  let result = mergeIntervals(intervals);
  const ev = [...new Set(eventTimes.filter(Number.isFinite))].sort((a, b) => a - b);
  for (let i = 1; i < ev.length; i++) {
    if (ev[i] - ev[i - 1] > IDLE_GAP_MS) {
      const cutStart = ev[i - 1] + IDLE_GRACE_MS;
      if (ev[i] > cutStart) result = subtractRange(result, cutStart, ev[i]);
    }
  }
  return result;
}
// 用步骤起止时间取并集作为“活跃用时”，并剔除长时间无事件的隔夜空档。
export function activeMinutesFromRawSteps(steps, refMs) {
  const arr = Array.isArray(steps) ? steps : [];
  const intervals = [];
  const events = [];
  for (const s of arr) {
    if (!s || typeof s !== 'object') continue;
    const status = String(s.status || '').toLowerCase();
    const activeStatuses = ['done', 'completed', 'finished', 'doing', 'running', 'in_progress', 'in-progress', 'blocked', 'stuck'];
    if (!activeStatuses.includes(status)) continue;
    const start = rawClockToMs(s.startedAt || s.startAt || s.beginAt || s.started, refMs);
    if (!Number.isFinite(start)) continue;
    const isDone = DONE_STATUSES.includes(status);
    let end = NaN;
    if (s.doneAt || s.completedAt) end = rawClockToMs(s.doneAt || s.completedAt, refMs);
    else if (isDone) end = refMs;
    if (!Number.isFinite(end)) continue;
    if (end < start) end += 24 * 3600 * 1000;
    if (end > refMs) end = refMs;
    events.push(start, end);
    if (end > start) intervals.push([start, end]);
  }
  if (!intervals.length) return 0;
  const trimmed = trimIdleGaps(intervals, events);
  let total = 0;
  for (const [s, e] of trimmed) total += e - s;
  return Math.round(total / 60000);
}

function profileOf(stepCount, agentCount) {
  if (stepCount >= 8 || agentCount >= 3) return 'large';
  if (stepCount >= 4 || agentCount >= 2) return 'multi';
  if (stepCount > 0) return 'single';
  return 'unknown';
}
function countLeafSteps(steps) {
  const arr = Array.isArray(steps) ? steps : [];
  const leaves = leafSteps(arr);
  return leaves.length || arr.length;
}
function countAgents(raw) {
  const names = new Set();
  if (Array.isArray(raw.steps)) {
    for (const s of raw.steps) {
      const n = String(s && s.agent || '').trim();
      if (n) names.add(n);
    }
  }
  if (Array.isArray(raw.agents)) {
    for (const a of raw.agents) {
      const n = String(a && a.name || '').trim();
      if (n) names.add(n);
    }
  }
  return names.size;
}

// 客观标题关键词 → 规范标签（大小写/中英文不敏感）；命中多个时由 classifyTags 按类顺序取主类。
const KEYWORD_RULES = [
  { tags: ['frontend'], words: ['前端', '页面', '界面', '样式', '组件', '重绘', 'svg', '实现', '开发', '修改', '修复', '重构', '编码', '代码', '按钮', '图标', 'webview', '深链', '数据库', '建表'] },
  { tags: ['backend'], words: ['后端', '接口', 'api', '服务'] },
  { tags: ['test'], words: ['测试', '验证', '验收', 'check', 'verify', 'test', '校验', '自查', '回归', '复验', '实测'] },
  { tags: ['browser'], words: ['浏览器', 'chrome', '截图'] },
  { tags: ['docs'], words: ['文档', '说明', '总结', '报告', '方案', '文稿', '稿', '论文', '附录', '图表', '课程设计', '大作业', '排版', '汇总', '整理', '编写', '解释', '建议', '简报', '设计', '示意图'] },
  { tags: ['ops'], words: ['部署', '重启', '删除', 'git', 'release', 'deploy', 'ssh', '提交', '推送', '构建', '启动', '配置', '迁移', '导出', '安装', '合并', '打包', '发布'] },
  { tags: ['investigate'], words: ['排查', '分析', '检查', '调查', '诊断', '清理', 'cleanup', '核查', '巡检', '查证', '查明', '定位', '探测', '盘点', '调研', '核对', '查询', '复核', '复盘', '梳理'] },
  { tags: ['device'], words: ['设备', '平板', 'adb'] },
];
export function inferTagsFromText(text) {
  const lower = String(text || '').toLowerCase();
  const hit = [];
  for (const rule of KEYWORD_RULES) {
    if (rule.words.some((w) => lower.includes(w.toLowerCase()))) hit.push(...rule.tags);
  }
  return [...new Set(hit)];
}

// ---------- 单叶子步骤估时 ----------

export function estimateStepLeaf(step, ctx = {}) {
  const historySteps = Array.isArray(ctx.historySteps) ? ctx.historySteps : [];
  const pool = ctx.excludeTaskId
    ? historySteps.filter((s) => s.taskId !== ctx.excludeTaskId)
    : historySteps;
  const bases = ctx.usePriorsOnly
    ? {
        bases: Object.fromEntries(ALL_CLASSES.map((c) => [c, TASK_CLASSES[c].basePrior])),
        counts: Object.fromEntries(ALL_CLASSES.map((c) => [c, 0])),
        medians: Object.fromEntries(ALL_CLASSES.map((c) => [c, null])),
        spreads: Object.fromEntries(ALL_CLASSES.map((c) => [c, { lowFactor: 0.4, highFactor: 2.5 }])),
      }
    : classBases(pool);

  // tags 回退链：步骤自带 tags → 任务 tags → 标题/任务名关键词推断。
  const selfTags = normalizeTags(step.tags);
  let tags = selfTags;
  let tagsInferred = false;
  if (!tags.length) {
    tags = normalizeTags(ctx.taskTags);
    if (tags.length) tagsInferred = true;
  }
  if (!tags.length) {
    const inferred = inferTagsFromText((step.title || '') + ' ' + (ctx.taskTitle || ''));
    if (inferred.length) {
      tags = inferred;
      tagsInferred = true;
    }
  }
  const cls = classifyTags(tags);

  const manualEst = num(step.estimateMin);
  const scaleInfo = estimateScale(step);
  const hasOwnTags = selfTags.length > 0;
  const hasScaleInput = !scaleInfo.defaulted;

  // ① 无标签、落 general 且手填值存在：手填兜底，低置信，不进校准。
  if (cls === 'general' && tags.length === 0 && manualEst > 0) {
    const estimateMin = Math.max(1, Math.round(manualEst));
    return {
      cls,
      classLabel: TASK_CLASSES[cls].label,
      tags,
      tagsInferred,
      scale: null,
      scaleDefaulted: true,
      scaleInputs: null,
      baseMin: null,
      rawMin: null,
      estimateMin,
      lowMin: Math.max(1, Math.floor(estimateMin * 0.5)),
      highMin: Math.max(estimateMin, Math.ceil(estimateMin * 2)),
      confidence: 'low',
      sampleCount: 0,
      basis: 'manual',
      manualFallback: true,
      backfill: false,
      reliable: false,
    };
  }

  // ② 无法分类（general）且无自带标签/显式规模输入：只能靠通用默认补估（backfill），恒低置信，不进校准。
  //    标题能推断出明确类别时继续走公式估算，不当作历史缺记录补估。
  const isBackfill = cls === 'general' && !hasOwnTags && !hasScaleInput;
  if (isBackfill) {
    const base = bases.bases.general;
    const rawMin = round1(base * 1);
    const estimateMin = Math.max(1, Math.round(rawMin));
    const spread = bases.spreads.general;
    return {
      cls,
      classLabel: TASK_CLASSES[cls].label,
      tags,
      tagsInferred: true,
      scale: 1,
      scaleDefaulted: true,
      scaleInputs: scaleInfo.inputs,
      baseMin: base,
      rawMin,
      estimateMin,
      lowMin: Math.max(1, Math.floor(estimateMin * spread.lowFactor)),
      highMin: Math.max(estimateMin, Math.ceil(estimateMin * spread.highFactor)),
      confidence: 'low',
      sampleCount: bases.counts.general || 0,
      basis: 'backfill',
      manualFallback: false,
      backfill: true,
      reliable: false,
    };
  }

  // ③ 公式估算：自带标签或显式规模输入。
  const base = bases.bases[cls];
  const rawMin = round1(base * scaleInfo.scale);
  const estimateMin = Math.max(1, Math.round(rawMin));
  const spread = bases.spreads[cls];
  const lowMin = Math.max(1, Math.floor(estimateMin * spread.lowFactor));
  const highMin = Math.max(estimateMin, Math.ceil(estimateMin * spread.highFactor));
  const sampleCount = bases.counts[cls] || 0;
  const confidence = sampleCount < 6 || cls === 'general' ? 'low' : 'medium';

  return {
    cls,
    classLabel: TASK_CLASSES[cls].label,
    tags,
    tagsInferred,
    scale: scaleInfo.scale,
    scaleDefaulted: scaleInfo.defaulted,
    scaleInputs: scaleInfo.inputs,
    baseMin: base,
    rawMin,
    estimateMin,
    lowMin,
    highMin,
    confidence,
    sampleCount,
    basis: 'formula',
    manualFallback: false,
    backfill: false,
    reliable: cls !== 'general',
  };
}

// ---------- 历史样本抽取 ----------

function loadObservations(tasksDir) {
  try {
    const obsPath = path.join(path.dirname(tasksDir), 'observations.json');
    if (fs.existsSync(obsPath)) return JSON.parse(fs.readFileSync(obsPath, 'utf8'));
  } catch (e) {}
  return { tasks: {}, steps: {} };
}

function extractStepSamples(rawSteps, taskId, taskTags, refMs, obsSteps) {
  const arr = Array.isArray(rawSteps) ? rawSteps : [];
  const parentMap = new Map(arr.map((s) => [s && s.id, s]));
  const leaves = leafSteps(arr);
  const lastDoneByAgent = new Map();
  const samples = [];

  for (const step of leaves) {
    if (!step || typeof step !== 'object') continue;
    const status = String(step.status || '').toLowerCase();
    if (!DONE_STATUSES.includes(status)) continue;

    const stepTags = normalizeTags(step.tags);
    let tags = stepTags.length ? stepTags : taskTags;
    if (!tags.length) tags = inferTagsFromText(step.title || '');
    const tagsInferred = !stepTags.length && tags.length > 0;
    const cls = classifyTags(tags);
    const agent = String(step.agent || '主代理').trim() || '主代理';
    const est = num(step.estimateMin);
    const scaleInfo = estimateScale(step);
    const basePrior = TASK_CLASSES[cls].basePrior;
    const formulaEst = round1(basePrior * scaleInfo.scale);
    const ownTags = stepTags.length > 0;
    const hasScaleInput = !scaleInfo.defaulted;
    const manualFallback = cls === 'general' && tags.length === 0 && est > 0;
    const isBackfill = cls === 'general' && !ownTags && !hasScaleInput && !manualFallback;
    const basis = manualFallback ? 'manual' : (isBackfill ? 'backfill' : 'formula');
    const reliable = basis === 'formula' && cls !== 'general';
    let lowConfidence = cls === 'general' || isBackfill;

    let actual = 0;
    let src = null;

    // ① observations 服务端观测：firstDoingAt → firstDoneAt，优先于模型自报时间。
    const obsKey = `${taskId}|${step.id || ''}`;
    const obs = obsSteps && obsSteps[obsKey];
    if (obs) {
      const doing = obsTimeMs(obs.firstDoingAt, refMs);
      const done = obsTimeMs(obs.firstDoneAt, refMs);
      if (Number.isFinite(doing) && Number.isFinite(done)) {
        let diff = done - doing;
        if (diff < 0) diff += 24 * 3600 * 1000;
        const minutes = Math.round(diff / 60000);
        if (minutes > 0 && minutes <= 240) {
          actual = Math.max(1, minutes);
          src = 'observed';
          lowConfidence = false;
        }
      }
    }

    // ② 显式 actualMin：合法 (0,720] 直接采用。
    if (!src) {
      const explicit = num(step.actualMin);
      if (Number.isFinite(explicit) && explicit > 0 && explicit <= 720) {
        actual = Math.max(1, Math.round(explicit));
        src = 'explicit';
      }
    }

    // ③ 模型 HH:mm 时钟差（跨午夜；>0 且 ≤240 保留，>240 丢弃，≤0 转推断）。
    if (!src) {
      const clock = stepClockMinutes(step, refMs);
      if (Number.isFinite(clock.done)) {
        if (clock.minutes > 0 && clock.minutes <= 240) {
          actual = clock.minutes;
          src = 'clock';
          lastDoneByAgent.set(agent, clock.done);
        } else if (clock.minutes > 240) {
          continue;
        }
      }
      // ④ 缺失 startedAt 推断：同代理上一步 doneAt；否则父步骤 startedAt。
      if (!src) {
        const ownDone = Number.isFinite(clock.done) ? clock.done : rawClockToMs(step.doneAt || step.completedAt, refMs);
        let inferredStart = lastDoneByAgent.get(agent);
        if (!Number.isFinite(inferredStart) && step.parent) {
          const parent = parentMap.get(step.parent);
          if (parent) inferredStart = rawClockToMs(parent.startedAt || parent.startAt || parent.beginAt || parent.started, refMs);
        }
        if (!Number.isFinite(ownDone) || !Number.isFinite(inferredStart)) continue;
        let diff = ownDone - inferredStart;
        if (diff < 0) diff += 24 * 3600 * 1000;
        const minutes = Math.round(diff / 60000);
        if (minutes > 240) continue;
        if (minutes <= 0) {
          actual = 1;
          src = 'inferred0';
          lowConfidence = true;
        } else {
          actual = minutes;
          src = 'inferred';
          lastDoneByAgent.set(agent, ownDone);
        }
      }
    }

    samples.push({
      taskId,
      stepId: String(step.id || ''),
      tags,
      tagsInferred,
      class: cls,
      est,
      formulaEst,
      scale: scaleInfo.scale,
      scaleDefaulted: scaleInfo.defaulted,
      actual,
      src,
      lowConfidence,
      basis,
      reliable,
    });
  }
  return samples;
}

export function readHistory(tasksDir = TASKS_DIR) {
  const out = { tasks: [], steps: [] };
  let files = [];
  try {
    files = fs.readdirSync(tasksDir).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch (e) { return out; }
  const observations = loadObservations(tasksDir);
  const obsSteps = observations.steps || {};

  for (const file of files) {
    try {
      const full = path.join(tasksDir, file);
      const stat = fs.statSync(full);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      const taskId = file.replace(/\.json$/i, '');
      const taskTags = inferTaskTags(raw.steps, raw.tags);
      const created = Number(stat.birthtimeMs || stat.ctimeMs || 0);
      const finished = Number(stat.mtimeMs || 0);

      if (raw.status === 'completed' || raw.status === 'done') {
        const agg = aggregateStepEstimates(raw.steps, { usePriorsOnly: true, tags: taskTags });
        const est = agg ? agg.estimateMin : num(raw.estimateMin);
        if (est > 0 && created && finished > created) {
          const stepCount = countLeafSteps(raw.steps);
          const agentCount = countAgents(raw);
          const wallMin = Math.max(1, Math.round((finished - created) / 60000));
          const activeMin = activeMinutesFromRawSteps(raw.steps, finished);
          const actual = activeMin > 0 ? activeMin : wallMin;
          if (actual > 480) continue; // 隔夜遗留文件不进校准
          const stepClassFreq = new Map();
          for (const s of (raw.steps || [])) {
            const c = classifyTags(normalizeTags(s && s.tags));
            if (c !== 'general') stepClassFreq.set(c, (stepClassFreq.get(c) || 0) + 1);
          }
          let cls;
          if (stepClassFreq.size) {
            cls = [...stepClassFreq.entries()].sort((a, b) => b[1] - a[1] || CLASS_ORDER.indexOf(a[0]) - CLASS_ORDER.indexOf(b[0]))[0][0];
          } else {
            cls = classifyTags(taskTags);
          }
          out.tasks.push({
            id: taskId,
            tags: taskTags,
            est,
            actual,
            profile: profileOf(stepCount, agentCount),
            class: cls,
            classes: [cls],
          });
        }
      }
      out.steps.push(...extractStepSamples(raw.steps, taskId, taskTags, finished, obsSteps));
    } catch (e) {}
  }
  return out;
}

// ---------- 总估 / 剩余 ETA 合成 ----------

function overheadFor(wall, agents, stepsCount) {
  return Math.min(wall * 0.25, 1.5 + 1.2 * Math.max(0, agents - 1) + 0.25 * Math.max(0, stepsCount - 3));
}

export function aggregateStepEstimates(steps, opts = {}) {
  const arr = Array.isArray(steps) ? steps : [];
  const leaves = leafSteps(arr);
  if (!leaves.length) return null;

  const ctx = {
    historySteps: opts.historySteps,
    taskTags: opts.tags,
    taskTitle: opts.taskTitle,
    excludeTaskId: opts.excludeId,
    usePriorsOnly: opts.usePriorsOnly === true,
  };

  const stepEstimates = leaves.map((leaf) => {
    const status = String(leaf.status || '').toLowerCase();
    const finished = DONE_STATUSES.includes(status);
    // 已被 monitor 预算过（带 estimateBasis + estimateMin）就直接复用。
    // monitor 归一化步骤使用 estimate* 字段名，旧调用方使用 class/confidence 等短字段名，两者都兼容。
    if (leaf.estimateBasis && num(leaf.estimateMin) > 0) {
      const cls = leaf.estimateClass || leaf.class || classifyTags(leaf.tags);
      return {
        id: String(leaf.id || ''),
        title: leaf.title ? String(leaf.title) : undefined,
        agent: String(leaf.agent || '主代理').trim() || '主代理',
        status,
        cls,
        basis: leaf.estimateBasis,
        estimateMin: num(leaf.estimateMin),
        lowMin: Math.max(1, num(leaf.estimateLowMin) || num(leaf.estimateMin)),
        highMin: Math.max(num(leaf.estimateMin), num(leaf.estimateHighMin) || num(leaf.estimateMin)),
        confidence: leaf.estimateConfidence || leaf.confidence || 'low',
        scale: leaf.estimateScale ?? leaf.scale ?? null,
        scaleDefaulted: leaf.estimateScaleDefaulted ?? leaf.scaleDefaulted ?? true,
        backfill: leaf.estimateBackfill === true,
        actualMin: finished && num(leaf.actualMin) > 0 ? Math.max(1, num(leaf.actualMin)) : null,
        finished,
      };
    }
    const r = estimateStepLeaf(leaf, ctx);
    return {
      id: String(leaf.id || ''),
      title: leaf.title ? String(leaf.title) : undefined,
      agent: String(leaf.agent || '主代理').trim() || '主代理',
      status,
      cls: r.cls,
      basis: r.basis,
      estimateMin: r.estimateMin,
      lowMin: r.lowMin,
      highMin: r.highMin,
      confidence: r.confidence,
      scale: r.scale,
      scaleDefaulted: r.scaleDefaulted,
      backfill: r.backfill,
      actualMin: finished && num(leaf.actualMin) > 0 ? Math.max(1, num(leaf.actualMin)) : null,
      finished,
    };
  });

  const unfinished = stepEstimates.filter((s) => !s.finished);

  const allGroups = new Map();
  const remGroups = new Map();
  for (const s of stepEstimates) {
    const g = allGroups.get(s.agent) || { est: 0, count: 0 };
    g.est += s.estimateMin;
    g.count += 1;
    allGroups.set(s.agent, g);
    if (!s.finished) {
      const rg = remGroups.get(s.agent) || { est: 0, count: 0 };
      rg.est += s.estimateMin;
      rg.count += 1;
      remGroups.set(s.agent, rg);
    }
  }
  const byAgent = [...allGroups.entries()].map(([agent, g]) => ({
    agent,
    est: g.est,
    count: g.count,
    remainingEst: remGroups.has(agent) ? remGroups.get(agent).est : 0,
    remainingCount: remGroups.has(agent) ? remGroups.get(agent).count : 0,
  }));

  const wallAll = Math.max(...byAgent.map((g) => g.est));
  const overheadAll = overheadFor(wallAll, byAgent.length, stepEstimates.length);
  const rawAll = wallAll + overheadAll;
  let estimateMin = round5(clamp(rawAll, 5, 600));

  const wallLow = Math.max(...stepEstimates.map((s) => s.lowMin));
  const wallHigh = Math.max(...stepEstimates.map((s) => s.highMin));
  let lowMin = round5(clamp(wallLow, 5, estimateMin));
  let highMin = round5(clamp(wallHigh, estimateMin, 600));
  const workMin = round5(stepEstimates.reduce((sum, s) => sum + s.estimateMin, 0));

  // 动态进度校准：用当前任务已完成步骤的「实际 / 预估」比例修正未完成部分。
  // 先验相当于 3 分钟预估的收缩，避免单个短步骤把剩余时间带偏；范围限制在 0.5–2.5。
  const pacePairs = stepEstimates.filter((s) => s.finished && s.estimateMin > 0 && num(s.actualMin) > 0);
  const paceEstSum = pacePairs.reduce((sum, s) => sum + s.estimateMin, 0);
  const paceActualSum = pacePairs.reduce((sum, s) => sum + num(s.actualMin), 0);
  let paceFactor = 1;
  if (pacePairs.length) {
    const PACE_SHRINK_MIN = 3;
    paceFactor = round2(clamp((paceActualSum + PACE_SHRINK_MIN) / (paceEstSum + PACE_SHRINK_MIN), 0.5, 2.5));
  }

  let remainingMin = 0;
  let remainingLowMin = 0;
  let remainingHighMin = 0;
  if (unfinished.length) {
    const wallRem = Math.max(...[...remGroups.values()].map((g) => g.est));
    const overheadRem = overheadFor(wallRem, remGroups.size, unfinished.length);
    remainingMin = Math.max(1, Math.round(wallRem * paceFactor + overheadRem));
    const remLow = Math.max(...unfinished.map((s) => s.lowMin));
    const remHigh = Math.max(...unfinished.map((s) => s.highMin));
    remainingLowMin = Math.max(1, Math.floor(remLow * paceFactor));
    remainingHighMin = Math.max(remainingMin, Math.ceil(remHigh * paceFactor));
  }

  // 聚合 basis：全 formula / 全 backfill / 全 manual / 混合。
  const basisSet = [...new Set(stepEstimates.map((s) => s.basis))];
  const aggregateBasis = basisSet.length === 1 ? basisSet[0] : 'mixed';
  const backfill = stepEstimates.some((s) => s.backfill);

  // 置信度：无未完成叶子 → none；任一未完成叶子手填兜底/补估/general/样本少 → low；否则 medium。
  let confidence = 'none';
  let confidenceNote = '任务已完成，无剩余 ETA。';
  if (unfinished.length) {
    const backfillLeaf = unfinished.find((s) => s.backfill);
    const weak = backfillLeaf || unfinished.find((s) => s.basis === 'manual' || s.cls === 'general' || s.confidence === 'low');
    if (weak) {
      confidence = 'low';
      if (weak.backfill) confidenceNote = '含补估步骤（历史未记录标签/估时）：低置信，仅供参考。';
      else if (weak.basis === 'manual') confidenceNote = '含 AI 手填兜底步骤：低置信，仅供参考。';
      else if (weak.cls === 'general') confidenceNote = '含未分类（general）步骤：低置信，仅供参考。';
      else confidenceNote = `样本少（${weak.cls} n<6）：低置信，仅供参考。`;
    } else {
      confidence = 'medium';
      confidenceNote = '基于历史中位数的保守估计（n≥6），中等置信。';
    }
  } else if (backfill) {
    // 已完成/无未完成叶子，但整个估时来自补估（旧任务未记录 tags/规模）→ 仍标低置信，页面显示“补估 · 低置信”。
    confidence = 'low';
    confidenceNote = '历史任务未记录标签/估时，按标题关键词/通用默认补估：低置信，仅供参考。';
  }

  // AI 轻量预估（可选 --guess）：只作为一个任务级先验与历史公式结果融合，不替代步骤/历史模型。
  // 公式结果低置信/补估时更信任 AI（60%），中等置信时只给 35% 权重；AI 值变化按相同比例同步校准剩余时间。
  const aiRaw = num(opts.aiEstimateMin);
  const aiEstimateInput = aiRaw > 0 ? clamp(aiRaw, 1, 600) : null;
  const formulaEstimateMin = estimateMin;
  let aiWeight = 0;
  if (aiEstimateInput != null) {
    aiWeight = confidence === 'medium' ? 0.35 : (confidence === 'low' ? 0.6 : 0.4);
    const blended = round1(formulaEstimateMin * (1 - aiWeight) + aiEstimateInput * aiWeight);
    estimateMin = Math.max(1, Math.round(blended));
    const scaleRatio = formulaEstimateMin > 0 ? estimateMin / formulaEstimateMin : 1;
    lowMin = Math.max(1, Math.round(lowMin * scaleRatio));
    highMin = Math.max(estimateMin, Math.round(highMin * scaleRatio));
    if (remainingMin > 0) {
      remainingMin = Math.max(1, Math.round(remainingMin * scaleRatio));
      remainingLowMin = Math.max(1, Math.floor(remainingLowMin * scaleRatio));
      remainingHighMin = Math.max(remainingMin, Math.ceil(remainingHighMin * scaleRatio));
    }
  }
  if (aiEstimateInput != null) {
    confidenceNote = `${confidenceNote} 已融合 AI 预估 ${aiEstimateInput} 分（权重 ${Math.round(aiWeight * 100)}%）。`;
  }
  if (pacePairs.length && unfinished.length) {
    confidenceNote = `${confidenceNote} 已按已完成步骤进度校准 ×${paceFactor}。`;
  }

  // 加权 base/basePrior 平均，作为兼容校准系数。
  const bases = ctx.usePriorsOnly
    ? { bases: Object.fromEntries(ALL_CLASSES.map((c) => [c, TASK_CLASSES[c].basePrior])) }
    : classBases(ctx.historySteps ? ctx.historySteps.filter((s) => s.taskId !== opts.excludeId) : []);
  const classWeights = {};
  let ratioSum = 0;
  let ratioN = 0;
  for (const s of stepEstimates) {
    classWeights[s.cls] = (classWeights[s.cls] || 0) + 1;
    const prior = TASK_CLASSES[s.cls].basePrior;
    const base = bases.bases[s.cls] ?? prior;
    ratioSum += base / prior;
    ratioN += 1;
  }
  const calibrationFactor = ratioN ? round2(clamp(ratioSum / ratioN, 0.3, 1.6)) : 1;

  return {
    estimateMin,
    lowMin,
    highMin,
    workMin,
    stepCount: stepEstimates.length,
    unfinishedCount: unfinished.length,
    agentCount: byAgent.length,
    profile: profileOf(stepEstimates.length, byAgent.length),
    remainingMin,
    remainingLowMin,
    remainingHighMin,
    paceFactor,
    paceSamples: pacePairs.length,
    paceEstMin: round1(paceEstSum),
    paceActualMin: round1(paceActualSum),
    aiEstimateMin: aiEstimateInput,
    aiWeight: aiEstimateInput != null ? aiWeight : 0,
    formulaEstimateMin,
    confidence,
    confidenceNote,
    basis: aggregateBasis,
    backfill,
    calibrationFactor,
    calibratedBy: 'formula:class',
    calibrationDetail: {
      bases: bases.bases,
      counts: bases.counts ?? {},
      medians: bases.medians ?? {},
      spreads: bases.spreads ?? {},
      classWeights,
    },
    byAgent,
    stepEstimates,
  };
}

// ---------- 任务级估时（兼容旧 CLI/API） ----------

export function estimateTask(opts = {}) {
  const scope = String(opts.scope || 'task').toLowerCase() === 'step' ? 'step' : 'task';
  const agents = scope === 'step' ? 1 : Math.max(1, Math.round(num(opts.agents) || 1));
  const steps = scope === 'step' ? 0 : Math.max(0, Math.round(num(opts.steps)));
  const files = opts.files != null && opts.files !== '' ? num(opts.files) : 0;
  let tags = normalizeTags(opts.tags);
  if (!tags.length) tags = inferTagsFromText(opts.title || '');
  const cls = classifyTags(tags);

  const history = readHistory(opts.tasksDir);
  const bases = classBases(history.steps);
  const base = bases.bases[cls];
  const prior = TASK_CLASSES[cls].basePrior;

  const scaleInfo = estimateScale({
    files: files || 1,
    lines: opts.lines,
    scope: opts.scopeSize ?? opts.scope,
    complexity: opts.complexity,
  });
  const scale = scaleInfo.scale;

  const parallelFactor = 1 + 0.3 * Math.min(4, agents - 1);
  const complexityFactor = 1
    + 0.03 * Math.sqrt(Math.max(0, steps - 3))
    + 0.04 * Math.sqrt(Math.max(0, agents - 1));
  const rawMin = scope === 'step'
    ? base * scale
    : (base * scale) / parallelFactor * complexityFactor;

  const estimateMin = round5(clamp(rawMin, 5, 600));
  const spread = bases.spreads[cls];
  const lowMin = round5(clamp(estimateMin * spread.lowFactor, 5, estimateMin));
  const highMin = round5(clamp(estimateMin * spread.highFactor, estimateMin, 600));

  const sampleCount = scope === 'step' ? history.steps.length : history.tasks.length;
  const uncertain = (bases.counts[cls] || 0) < 6 || scaleInfo.defaulted || tags.includes('debug');

  return {
    estimateMin,
    lowMin,
    highMin,
    rawMin: round1(rawMin),
    calibrationFactor: round2(clamp(base / prior, 0.3, 1.6)),
    sampleCount,
    calibratedBy: `formula:${cls}`,
    calibrationDetail: {
      scope,
      class: cls,
      baseMin: base,
      basePrior: prior,
      count: bases.counts[cls] || 0,
      median: bases.medians[cls],
      scale,
      spread,
      bases: bases.bases,
      counts: bases.counts,
    },
    scope,
    tags,
    class: cls,
    classLabel: TASK_CLASSES[cls].label,
    uncertain,
    assumptions: {
      lines: Math.round(num(opts.lines)),
      files,
      agents,
      steps,
      classWeight: TASK_CLASSES[cls].scopeWeight,
      parallelFactor: round2(parallelFactor),
      complexityFactor: round2(complexityFactor),
      scale,
    },
  };
}

// ---------- 回测：公式模型留一 + 嵌套选型 + bootstrap 置信区间 ----------

const BACKTEST_SCHEMES = [
  {
    name: '3class',
    label: '三分类（开发/验收/支撑）',
    classes: {
      dev: TASK_CLASSES.dev.tags,
      verify: TASK_CLASSES.verify.tags,
      support: [...TASK_CLASSES.docs.tags, ...TASK_CLASSES.ops.tags, ...TASK_CLASSES.investigate.tags],
    },
    priors: { dev: 6, verify: 2, support: median([1, 3, 14]) },
  },
  {
    name: '4class',
    label: '四分类（开发/验收/文档/运维）',
    classes: {
      dev: TASK_CLASSES.dev.tags,
      verify: TASK_CLASSES.verify.tags,
      docs: TASK_CLASSES.docs.tags,
      ops: [...TASK_CLASSES.ops.tags, ...TASK_CLASSES.investigate.tags],
    },
    priors: { dev: 6, verify: 2, docs: 1, ops: median([3, 14]) },
  },
  {
    name: '5class',
    label: '五分类（推荐）',
    classes: Object.fromEntries(CLASS_ORDER.map((c) => [c, TASK_CLASSES[c].tags])),
    priors: Object.fromEntries(CLASS_ORDER.map((c) => [c, TASK_CLASSES[c].basePrior])),
  },
  {
    name: '7class',
    label: '七分类（按技术域）',
    classes: {
      frontend: ['frontend', 'ui'],
      backend: ['backend', 'android', 'refactor', 'fix', 'debug'],
      docs: ['docs', 'report', 'research'],
      test: ['test', 'verify', 'review'],
      browser: ['browser', 'ui-test', 'device'],
      ops: ['ops', 'deploy', 'ssh', 'remote', 'git'],
      investigate: ['investigate', 'readonly', 'disk', 'network', 'registry', 'cleanup'],
    },
    priors: { frontend: 6, backend: 6, docs: 1, test: 2, browser: 2, ops: 3, investigate: 14 },
  },
];

function schemeClass(scheme, stepTags, taskTags) {
  const stepArr = normalizeTags(stepTags);
  const taskArr = normalizeTags(taskTags);
  for (const [cls, tagList] of Object.entries(scheme.classes)) {
    if (stepArr.some((t) => tagList.includes(t))) return cls;
  }
  for (const [cls, tagList] of Object.entries(scheme.classes)) {
    if (taskArr.some((t) => tagList.includes(t))) return cls;
  }
  return 'general';
}

function schemeBases(scheme, pool) {
  const priors = { ...scheme.priors, general: 6 };
  const tagged = pool.map((s) => ({ ...s, class: schemeClass(scheme, s.tags, s.taskTags || []) }));
  const res = computeBases(tagged, priors);
  // general 兜底：样本为空时给先验 6。
  res.bases.general = res.bases.general ?? 6;
  res.spreads.general = res.spreads.general ?? { lowFactor: 0.4, highFactor: 2.5 };
  return res;
}

function metricsFrom(items, actualKey = 'actual', estKey = 'estimate') {
  const n = items.length;
  if (!n) return { n: 0, mae: null, medianAE: null, mdape: null, bias: null };
  const abs = items.map((i) => Math.abs(i[estKey] - i[actualKey]));
  const mae = round2(mean(abs));
  const medianAE = round2(median(abs));
  const pct = items.filter((i) => i[actualKey] > 0).map((i) => Math.abs(i[estKey] - i[actualKey]) / i[actualKey] * 100);
  const mdape = pct.length ? round1(median(pct)) : null;
  const bias = round2(mean(items.map((i) => i[estKey] - i[actualKey])));
  return { n, mae, medianAE, mdape, bias };
}

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bootstrapCI(items, estKey, actualKey, samples = 1000) {
  if (!items.length) return { mae: [null, null], medianAE: [null, null] };
  const rand = mulberry32(20261219);
  const maes = [], medians = [];
  for (let b = 0; b < samples; b++) {
    const resample = Array.from({ length: items.length }, () => items[Math.floor(rand() * items.length)]);
    const abs = resample.map((i) => Math.abs(i[estKey] - i[actualKey]));
    maes.push(mean(abs));
    medians.push(median(abs));
  }
  const lo = (arr) => round1(quantile(arr.sort((a, c) => a - c), 0.025));
  const hi = (arr) => round1(quantile(arr.sort((a, c) => a - c), 0.975));
  return { mae: [lo(maes), hi(maes)], medianAE: [lo(medians), hi(medians)] };
}

export function backtestEstimate(opts = {}) {
  const tasksDir = opts.tasksDir || TASKS_DIR;
  const history = readHistory(tasksDir);
  const taskActual = new Map(history.tasks.map((t) => [t.id, t.actual]));

  const rawTasks = [];
  let files = [];
  try {
    files = fs.readdirSync(tasksDir).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch (e) {}
  const observations = loadObservations(tasksDir);
  const obsSteps = observations.steps || {};
  for (const file of files) {
    try {
      const full = path.join(tasksDir, file);
      const stat = fs.statSync(full);
      const raw = JSON.parse(fs.readFileSync(full, 'utf8'));
      const taskTags = inferTaskTags(raw.steps, raw.tags);
      const id = file.replace(/\.json$/i, '');
      rawTasks.push({ id, title: String(raw.title || '未命名任务'), raw, taskTags });
    } catch (e) {}
  }

  // 步骤行（与 readHistory 同规则）。
  const stepRows = [];
  for (const t of rawTasks) {
    stepRows.push(...extractStepSamples(t.raw.steps, t.id, t.taskTags, Number(fs.statSync(path.join(tasksDir, `${t.id}.json`)).mtimeMs || 0), obsSteps));
  }
  const reliableSteps = stepRows.filter((s) => !s.lowConfidence && s.actual > 0 && s.class !== 'general' && s.basis !== 'backfill');
  const validSteps = stepRows.filter((s) => s.actual > 0 && !s.lowConfidence);
  const excludedSteps = validSteps.length - reliableSteps.length;

  function leavesOf(raw) {
    return leafSteps(raw.steps || []);
  }

  // 用给定方案的 bases 预测单个任务。
  function predictTask(t, scheme, bases) {
    const actual = taskActual.get(t.id);
    if (!actual || actual > 480) return null;
    const leaves = leavesOf(t.raw);
    if (!leaves.length) return null;
    const groups = new Map();
    const baselineGroups = new Map();
    let usedFormulaBaseline = true;
    for (const s of leaves) {
      const est = num(s.estimateMin);
      const cls = schemeClass(scheme, s.tags, t.taskTags);
      const scale = s.scale || 1;
      const factorBase = bases.bases[cls] ?? bases.bases.general;
      const adj = factorBase * scale;
      const key = String(s.agent || '主代理').trim() || '主代理';
      const g = groups.get(key) || { adj: 0, count: 0 };
      g.adj += adj;
      g.count += 1;
      groups.set(key, g);

      const baselineEst = est > 0 ? est : (s.formulaEst || factorBase * scale);
      if (est > 0) usedFormulaBaseline = false;
      const bg = baselineGroups.get(key) || { est: 0, count: 0 };
      bg.est += baselineEst;
      bg.count += 1;
      baselineGroups.set(key, bg);
    }
    const wall = Math.max(...[...groups.values()].map((g) => g.adj));
    const overhead = overheadFor(wall, groups.size, leaves.length);
    const estimate = round5(clamp(wall + overhead, 5, 600));
    const bWall = Math.max(...[...baselineGroups.values()].map((g) => g.est));
    const bOverhead = overheadFor(bWall, baselineGroups.size, leaves.length);
    const baseline = round5(clamp(bWall + bOverhead, 5, 600));
    const diff = estimate - actual;
    return {
      id: t.id,
      title: t.title,
      actual,
      baseline,
      estimate,
      diff,
      baselineDiff: baseline - actual,
      absError: Math.abs(diff),
      pctError: actual > 0 ? round1(Math.abs(diff) / actual * 100) : null,
      baselineFormulaOnly: usedFormulaBaseline,
    };
  }

  // 单方案留一预测。
  function schemeRun(scheme, excludeTaskId = null, poolOverride = null) {
    const pool = (poolOverride || stepRows).filter((s) => s.taskId !== excludeTaskId);
    const bases = schemeBases(scheme, pool);
    const items = rawTasks.map((t) => predictTask(t, scheme, bases)).filter(Boolean);
    return { items, bases };
  }

  const schemeResults = BACKTEST_SCHEMES.map((scheme) => {
    const reliable = reliableSteps.filter((s) => schemeClass(scheme, s.tags, s.taskTags || []) !== 'general');
    const counts = {};
    for (const s of reliable) {
      const cls = schemeClass(scheme, s.tags, s.taskTags || []);
      counts[cls] = (counts[cls] || 0) + 1;
    }
    const classMinSamples = Object.keys(counts).length ? Math.min(...Object.values(counts)) : 0;
    const { items, bases } = schemeRun(scheme);
    const factorTable = Object.fromEntries(Object.entries(bases.bases).map(([cls, base]) => [cls, {
      base,
      count: bases.counts[cls] || 0,
      median: bases.medians[cls],
    }]));
    return {
      name: scheme.name,
      label: scheme.label,
      classCount: Object.keys(scheme.classes).length,
      classMinSamples,
      factorTable,
      metrics: metricsFrom(items, 'actual', 'estimate'),
      baseline: metricsFrom(items, 'actual', 'baseline'),
      items,
    };
  });

  // 选择规则：classMinSamples>=3 取任务级 MAE 最小（并列类数少）。
  const eligible = schemeResults
    .filter((s) => s.classMinSamples >= 3)
    .sort((a, b) => (a.metrics.mae - b.metrics.mae) || (a.classCount - b.classCount))
    .map((s) => ({ name: s.name, label: s.label, classCount: s.classCount, classMinSamples: s.classMinSamples, mae: s.metrics.mae }));
  const excluded = schemeResults
    .filter((s) => s.classMinSamples < 3)
    .map((s) => ({ name: s.name, reason: 'classMinSamples < 3', classMinSamples: s.classMinSamples }));
  const recommended = eligible.length ? eligible[0].name : null;

  // 嵌套选型：逐任务留一，用其余任务重新选方案，避免“全样本选方案”的乐观偏差。
  const nestedItems = [];
  const chosenCounts = {};
  for (const t of rawTasks) {
    const actual = taskActual.get(t.id);
    if (!actual || actual > 480) continue;
    const pool = stepRows.filter((s) => s.taskId !== t.id);
    const poolReliable = reliableSteps.filter((s) => s.taskId !== t.id);
    const options = BACKTEST_SCHEMES.map((scheme) => {
      const bases = schemeBases(scheme, pool);
      const c = {};
      for (const s of poolReliable) {
        const cls = schemeClass(scheme, s.tags, s.taskTags || []);
        if (cls !== 'general') c[cls] = (c[cls] || 0) + 1;
      }
      const minSamples = Object.keys(c).length ? Math.min(...Object.values(c)) : 0;
      const own = predictTask(t, scheme, bases);
      const otherItems = rawTasks
        .filter((o) => o.id !== t.id)
        .map((o) => predictTask(o, scheme, bases))
        .filter(Boolean);
      const metrics = metricsFrom(otherItems, 'actual', 'estimate');
      return { scheme, minSamples, own, metrics };
    });
    const eligibleOpts = options.filter((o) => o.minSamples >= 3 && o.own);
    eligibleOpts.sort((a, b) => (a.metrics.mae ?? 1e9) - (b.metrics.mae ?? 1e9) || a.scheme.classCount - b.scheme.classCount);
    const chosen = eligibleOpts[0];
    if (!chosen) continue;
    chosenCounts[chosen.scheme.name] = (chosenCounts[chosen.scheme.name] || 0) + 1;
    nestedItems.push({
      id: t.id,
      actual,
      chosen: chosen.scheme.name,
      estimate: chosen.own.estimate,
      diff: chosen.own.diff,
      absError: Math.abs(chosen.own.diff),
      pctError: actual > 0 ? round1(Math.abs(chosen.own.diff) / actual * 100) : null,
    });
  }
  const nestedSelection = {
    items: nestedItems,
    metrics: metricsFrom(nestedItems, 'actual', 'estimate'),
    chosenCounts,
  };

  // bootstrap 95% 置信区间（推荐方案 vs baseline）。
  const recommendedScheme = BACKTEST_SCHEMES.find((s) => s.name === recommended) || BACKTEST_SCHEMES.find((s) => s.name === '5class');
  const recRun = schemeRun(recommendedScheme);
  const ci95 = {
    recommended: bootstrapCI(recRun.items, 'estimate', 'actual'),
    baseline: bootstrapCI(recRun.items, 'baseline', 'actual'),
  };

  // 步骤级回测（推荐方案 = 5class）。
  const stepScheme = recommendedScheme;
  const stepItems = [];
  const byClassMap = new Map();
  const stepReliable = reliableSteps.filter((s) => schemeClass(stepScheme, s.tags, s.taskTags || []) !== 'general');
  for (const sample of stepReliable) {
    const pool = stepRows.filter((r) => r.taskId !== sample.taskId);
    const bases = schemeBases(stepScheme, pool);
    const cls = schemeClass(stepScheme, sample.tags, sample.taskTags || []);
    const base = bases.bases[cls] ?? bases.bases.general;
    const scale = sample.scale || 1;
    const pred = Math.max(1, Math.round(base * scale));
    const baselinePred = Math.max(1, Math.round(sample.est > 0 ? sample.est : (sample.formulaEst || base * scale)));
    const diff = pred - sample.actual;
    stepItems.push({
      taskId: sample.taskId,
      stepId: sample.stepId,
      class: cls,
      scale,
      est: sample.est,
      actual: sample.actual,
      baselinePred,
      pred,
      diff,
      absError: Math.abs(diff),
    });
    if (!byClassMap.has(cls)) byClassMap.set(cls, []);
    byClassMap.get(cls).push(diff);
  }
  const byClass = {};
  for (const [cls, diffs] of byClassMap) {
    byClass[cls] = {
      n: diffs.length,
      mae: round2(mean(diffs.map((d) => Math.abs(d)))),
      medianAE: round2(median(diffs.map((d) => Math.abs(d)))),
      bias: round2(mean(diffs)),
    };
  }
  const stepClassCounts = {};
  for (const s of stepReliable) {
    const cls = schemeClass(stepScheme, s.tags, s.taskTags || []);
    stepClassCounts[cls] = (stepClassCounts[cls] || 0) + 1;
  }

  return {
    generatedAt: new Date().toISOString(),
    tasksDir,
    recommended,
    selection: {
      rule: 'classMinSamples>=3 时取任务级 MAE 最小者（并列取类数更少）',
      eligible,
      excluded,
    },
    schemes: schemeResults,
    nestedSelection,
    ci95,
    steps: {
      n: stepItems.length,
      allValidCount: stepRows.filter((s) => s.actual > 0 && !s.lowConfidence).length,
      classCounts: stepClassCounts,
      metrics: metricsFrom(stepItems, 'actual', 'pred'),
      baseline: metricsFrom(stepItems, 'actual', 'baselinePred'),
      byClass,
      items: stepItems,
    },
    notes: [
      `样本量小：任务级 n=${schemeResults[0]?.metrics.n ?? 0}，步骤级可靠样本 n=${reliableSteps.length}（有效 ${validSteps.length}，排除 general/补估/低置信 ${excludedSteps.length}）；类基准已向先验做 K=3 层级收缩，区间按保守分位收缩。`,
      '嵌套选型 nestedSelection 逐任务留一重新选方案，用于检查“全样本选方案”的乐观偏差。',
      'general 兜底类与 backfill 补估步骤不参与类校准；含默认规模、手填兜底或样本 <6 的步骤标记低置信。',
      'bootstrap 为确定性重采样（种子 20261219，1000 次），小样本下置信区间较宽，仅供参考。',
    ],
  };
}

// ---------- CLI ----------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

function printBacktestReport(bt) {
  const fmtM = (v) => (v == null ? '—' : `${v}`);
  console.log(`回测任务目录：${bt.tasksDir}`);
  console.log(`推荐方案：${bt.recommended}`);
  console.log('');
  console.log('方案对比（任务级）：');
  for (const s of bt.schemes) {
    console.log(`  - ${s.name}（${s.label}，${s.classCount} 类，最少样本 ${s.classMinSamples}）`);
    console.log(`      校准：n=${s.metrics.n} MAE=${fmtM(s.metrics.mae)} 中位AE=${fmtM(s.metrics.medianAE)} MdAPE=${fmtM(s.metrics.mdape)}% 偏差=${fmtM(s.metrics.bias)}`);
    console.log(`      基线：n=${s.baseline.n} MAE=${fmtM(s.baseline.mae)} 中位AE=${fmtM(s.baseline.medianAE)} MdAPE=${fmtM(s.baseline.mdape)}% 偏差=${fmtM(s.baseline.bias)}`);
  }
  console.log('');
  const rec = bt.schemes.find((s) => s.name === bt.recommended);
  if (rec) {
    console.log(`逐任务（${rec.name}）：actual / baseline / estimate / diff`);
    for (const it of rec.items) {
      console.log(`  - ${it.id}  actual=${it.actual}  baseline=${it.baseline}  estimate=${it.estimate}  diff=${it.diff}  baselineDiff=${it.baselineDiff}  误差=${it.absError}（${it.pctError}%）`);
    }
  }
  console.log('');
  console.log(`嵌套选型：n=${bt.nestedSelection.metrics.n} MAE=${fmtM(bt.nestedSelection.metrics.mae)} 中位AE=${fmtM(bt.nestedSelection.metrics.medianAE)} MdAPE=${fmtM(bt.nestedSelection.metrics.mdape)}% 偏差=${fmtM(bt.nestedSelection.metrics.bias)}`);
  console.log(`  方案选择分布：${Object.entries(bt.nestedSelection.chosenCounts).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}`);
  console.log(`bootstrap 95% CI：推荐 MAE [${fmtM(bt.ci95.recommended.mae[0])}, ${fmtM(bt.ci95.recommended.mae[1])}]，中位AE [${fmtM(bt.ci95.recommended.medianAE[0])}, ${fmtM(bt.ci95.recommended.medianAE[1])}]`);
  console.log(`  基线 MAE [${fmtM(bt.ci95.baseline.mae[0])}, ${fmtM(bt.ci95.baseline.mae[1])}]，中位AE [${fmtM(bt.ci95.baseline.medianAE[0])}, ${fmtM(bt.ci95.baseline.medianAE[1])}]`);
  console.log('');
  const st = bt.steps;
  console.log(`步骤级（${bt.recommended}）：n=${st.metrics.n} MAE=${fmtM(st.metrics.mae)} 中位AE=${fmtM(st.metrics.medianAE)} MdAPE=${fmtM(st.metrics.mdape)}% 偏差=${fmtM(st.metrics.bias)}`);
  console.log(`  基线：n=${st.baseline.n} MAE=${fmtM(st.baseline.mae)} 中位AE=${fmtM(st.baseline.medianAE)} MdAPE=${fmtM(st.baseline.mdape)}% 偏差=${fmtM(st.baseline.bias)}`);
  console.log('  分类样本：' + Object.entries(st.classCounts).map(([k, v]) => `${k}=${v}`).join(', '));
  console.log('  分类指标：' + Object.entries(st.byClass).map(([k, v]) => `${k}(n=${v.n},MAE=${v.mae})`).join(', '));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  if (args.backtest) {
    const bt = backtestEstimate({ tasksDir: args.tasksDir });
    if (args.json) console.log(JSON.stringify(bt, null, 2));
    else printBacktestReport(bt);
  } else {
    const result = estimateTask(args);
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const tagText = result.tags.length ? result.tags.join(', ') : '未分类';
      console.log(`建议预估：${result.estimateMin} 分钟（范围 ${result.lowMin}–${result.highMin} 分钟）`);
      console.log(`依据：${result.scope}；${result.classLabel}（${tagText}）；校准=${result.calibratedBy}（历史样本 ${result.sampleCount} 条，系数 ${result.calibrationFactor}）`);
      console.log(`假设：约 ${result.assumptions.lines} 行、${result.assumptions.files} 个文件、${result.assumptions.agents} 个代理`);
    }
  }
}
