#!/usr/bin/env node
// 任务进度监控程序（固定本机工具）：单窗口同时显示多个对话 / 多个代理的任务进度。
// 每个任务在 tasks/ 下用独立 JSON 文件记录，互不覆盖；页面每 2 秒读取 /api/state。
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { estimateTask, aggregateStepEstimates, readHistory } from './estimate.mjs';
import { getHookSource, resolveHookEvent, describeHookEvent } from './hooks/sources.mjs';

// v3 估时函数：estimate.mjs 升级后由动态命名空间补齐；未就绪时按字段形状占位，不影响服务启动。
let estimateStepLeaf = null;
let inferTaskTags = null;
let classifyTags = null;
let normalizeTags = null;
(async () => {
  try {
    const est = await import('./estimate.mjs');
    estimateStepLeaf = typeof est.estimateStepLeaf === 'function' ? est.estimateStepLeaf : null;
    inferTaskTags = typeof est.inferTaskTags === 'function' ? est.inferTaskTags : null;
    classifyTags = typeof est.classifyTags === 'function' ? est.classifyTags : null;
    normalizeTags = typeof est.normalizeTags === 'function' ? est.normalizeTags : null;
  } catch (e) { /* estimate.mjs 暂不可用，使用占位逻辑 */ }
})();

const DIR = path.dirname(fileURLToPath(import.meta.url));
const HTML_FILE = path.join(DIR, 'index.html');
const DATA_DIR = process.env.QB_AGENT_MONITOR_DIR ? path.resolve(process.env.QB_AGENT_MONITOR_DIR) : DIR;
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const POINTER_FILE = path.join(DATA_DIR, '.current-task.json');
const PROFILE_DIR = path.join(DATA_DIR, 'profile');
const APP_ID = 'agent-progress-monitor';
const START_PORT = Number(process.env.QB_MONITOR_PORT || 18741);
const ACTIVE = new Set(['planning', 'running', 'waiting', 'completing']);
const AUTO_CLOSE_MS = 2 * 60 * 1000;
const NO_PROGRESS_MS = Number(process.env.QB_MONITOR_NO_PROGRESS_MS || (3 * 60 * 1000)); // 3 分钟无更新仅提示“长时间无进展”，不直接判中断
const STALL_MS = Number(process.env.QB_MONITOR_STALL_MS || (30 * 60 * 1000)); // 30 分钟无台账且无活跃 runs 心跳才兜底判“已中断”
const STATUSES = new Set([...ACTIVE, 'completed', 'error']);

// ---- 服务端观察台账（observations.json）：时间戳全部由服务端记录，不信任模型写的 HH:mm ----
const OBS_FILE = path.join(DATA_DIR, 'observations.json');
const OBS_HISTORY_LIMIT = 20;
const OBS_SAVE_DELAY_MS = 250;
const TERMINATED_FILE = path.join(DATA_DIR, 'terminated.json');
const TERMINATED_LIMIT = 1000;
let terminatedTasks = new Map(); // taskId -> terminatedAtMs（手动终止；不改原始任务文件）
function loadTerminated() {
  try {
    const raw = JSON.parse(fs.readFileSync(TERMINATED_FILE, 'utf8')) || {};
    const map = raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : (raw.ids && typeof raw.ids === 'object' ? raw.ids : {});
    for (const [id, ts] of Object.entries(map)) {
      const n = Number(ts);
      if (id && Number.isFinite(n) && n > 0) terminatedTasks.set(String(id), n);
    }
    if (terminatedTasks.size > TERMINATED_LIMIT) {
      const keep = [...terminatedTasks.entries()].sort((a, b) => b[1] - a[1]).slice(0, TERMINATED_LIMIT);
      terminatedTasks = new Map(keep);
    }
  } catch (e) { /* 文件缺失或损坏按空处理 */ }
}
function saveTerminated() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = TERMINATED_FILE + '.tmp-' + process.pid + '-' + Date.now();
    const obj = { version: 1, updatedAt: Date.now(), tasks: Object.fromEntries(terminatedTasks) };
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, TERMINATED_FILE);
  } catch (e) { console.error('[terminate] 保存失败：' + (e && e.message || e)); }
}
function mergeTerminatedMap(input) {
  if (!input || typeof input !== 'object') return false;
  const src = input.tasks && typeof input.tasks === 'object' ? input.tasks : input;
  let changed = false;
  for (const [id, ts] of Object.entries(src)) {
    const key = String(id || '').trim();
    const n = Number(ts);
    if (!key || !Number.isFinite(n) || n <= 0) continue;
    const prev = terminatedTasks.get(key);
    if (!prev) { terminatedTasks.set(key, n); changed = true; }
  }
  if (changed) saveTerminated();
  return changed;
}
function terminateTaskId(id) {
  const key = String(id || '').trim();
  if (!key) return 0;
  if (!terminatedTasks.has(key)) {
    terminatedTasks.set(key, Date.now());
    saveTerminated();
  }
  return terminatedTasks.get(key);
}
let observations = { version: 1, updatedAt: 0, tasks: {}, steps: {} };
let obsSaveTimer = null;
let obsDirty = false;
let obsRevision = 0;

function loadObservations() {
  try {
    const raw = fs.readFileSync(OBS_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      observations = {
        version: 1,
        updatedAt: Number(data.updatedAt) || 0,
        tasks: data.tasks && typeof data.tasks === 'object' ? data.tasks : {},
        steps: data.steps && typeof data.steps === 'object' ? data.steps : {},
      };
    }
  } catch (e) { observations = { version: 1, updatedAt: 0, tasks: {}, steps: {} }; }
}

function flushObservations() {
  if (obsSaveTimer) { clearTimeout(obsSaveTimer); obsSaveTimer = null; }
  if (!obsDirty) return;
  observations.updatedAt = Date.now();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = OBS_FILE + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(observations, null, 2), 'utf8');
    fs.renameSync(tmp, OBS_FILE);
    obsDirty = false;
  } catch (e) {
    console.error('observations.json 写入失败：' + (e && e.message ? e.message : e));
  }
}

function scheduleObsSave() {
  obsDirty = true;
  obsRevision += 1;
  if (obsSaveTimer) return;
  obsSaveTimer = setTimeout(() => { obsSaveTimer = null; flushObservations(); }, OBS_SAVE_DELAY_MS);
  if (obsSaveTimer.unref) obsSaveTimer.unref();
}

function recordTaskObs(id, status, fileCreated, now) {
  const tasks = observations.tasks;
  let t = tasks[id];
  const created = Number(fileCreated);
  const firstSeen = Number.isFinite(created) && created > 0 ? Math.min(created, now) : now;
  let changed = false;
  if (!t) {
    t = {
      firstSeenAt: firstSeen,
      initialEstimateMin: null,
      initialEstimateAt: null,
      lastStatus: status,
      statusHistory: [{ status, at: firstSeen }],
      completedAtMs: status === 'completed' ? firstSeen : null,
    };
    tasks[id] = t;
    changed = true;
  } else {
    if (t.lastStatus !== status) {
      t.statusHistory.push({ status, at: now });
      if (t.statusHistory.length > OBS_HISTORY_LIMIT) t.statusHistory = t.statusHistory.slice(-OBS_HISTORY_LIMIT);
      t.lastStatus = status;
      changed = true;
    }
    if (status === 'completed' && t.completedAtMs == null) {
      t.completedAtMs = now;
      changed = true;
    }
  }
  if (changed) scheduleObsSave();
  return t;
}

function recordStepObs(taskId, stepId, status, now) {
  const key = taskId + '|' + stepId;
  const steps = observations.steps;
  let s = steps[key];
  let changed = false;
  if (!s) {
    const doingAt = (status === 'doing' || status === 'blocked') ? now : null;
    const doneAt = status === 'done' ? now : null;
    s = {
      taskId,
      stepId,
      firstSeenAt: now,
      lastStatus: status,
      doingAt,
      doneAt,
      blockedAt: status === 'blocked' ? now : null,
      // 兼容别名：estimate.mjs 历史样本读取 firstDoingAt/firstDoneAt，保持同步。
      firstDoingAt: doingAt,
      firstDoneAt: doneAt,
      statusHistory: [{ status, at: now }],
    };
    steps[key] = s;
    changed = true;
  } else {
    if (s.lastStatus !== status) {
      s.statusHistory.push({ status, at: now });
      if (s.statusHistory.length > OBS_HISTORY_LIMIT) s.statusHistory = s.statusHistory.slice(-OBS_HISTORY_LIMIT);
      s.lastStatus = status;
      changed = true;
    }
    if ((status === 'doing' || status === 'blocked') && s.doingAt == null) {
      s.doingAt = now;
      if (s.firstDoingAt == null) s.firstDoingAt = now;
      changed = true;
    }
    if (status === 'blocked' && s.blockedAt == null) {
      s.blockedAt = now;
      changed = true;
    }
    if (status === 'done' && s.doneAt == null) {
      s.doneAt = now;
      if (s.firstDoneAt == null) s.firstDoneAt = now;
      changed = true;
    }
  }
  if (changed) scheduleObsSave();
  return s;
}

// ---- 运行态：被动心跳（/api/state 请求视为窗口页面心跳）----
const STARTED_AT = Date.now();
let lastStateAt = null;
let stateRequests = 0;
let activePort = 0;
let heartbeatTimer = null;
let tieTimer = null;
let shuttingDown = false;
const HEARTBEAT_FILE = path.join(DATA_DIR, 'heartbeat.json');
const HEARTBEAT_INTERVAL_MS = 5000;
const REOPEN_STALE_MS = 10 * 1000;
const ARGS = new Set(process.argv.slice(2));
const OPEN_REQUESTED = ARGS.has('--open') || process.env.QB_MONITOR_OPEN === '1';
// 窗口绑定模式（--tie-window）：快捷方式/启动器使用。窗口关闭后服务自动退出，不留后台进程。
// 判断依据只有页面被动心跳（/api/state）与 pagehide 通知（/api/window-closed），
// 绝不把“拉起的 chrome 子进程退出”当作窗口关闭——Chrome 单实例复用同一 profile 时，
// 新拉起的 chrome.exe 会立即把请求转交给已有实例并退出，据此判断会误杀服务。
const TIE_WINDOW_FLAG = ARGS.has('--tie-window') || process.env.QB_MONITOR_TIE_WINDOW === '1';
function envMs(name, def) { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : def; }
const TIE_CLOSE_GRACE_MS = envMs('QB_TIE_CLOSE_GRACE_MS', 2000);             // 收到 pagehide 通知后的宽限（刷新页面会在宽限内恢复心跳而取消退出）
const TIE_HEARTBEAT_TIMEOUT_MS = envMs('QB_TIE_HEARTBEAT_TIMEOUT_MS', 7000);  // 无通知兜底：窗口崩溃/强杀后心跳消失多久退出
const TIE_FIRST_HEARTBEAT_MS = envMs('QB_TIE_FIRST_HEARTBEAT_MS', 45000);     // 冷启动后窗口一直没出现（无任何页面心跳）的兜底退出
let tieWindow = TIE_WINDOW_FLAG;
let tieSince = Date.now();
let seenHeartbeat = false;
let pageClosedAt = 0;
let shutdownHandler = null;

function fmtHM(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
const STEP_STATUS = new Map([
  ['pending', 'pending'], ['todo', 'pending'], ['waiting', 'pending'], ['queued', 'pending'],
  ['doing', 'doing'], ['running', 'doing'], ['in_progress', 'doing'], ['in-progress', 'doing'],
  ['blocked', 'blocked'], ['stuck', 'blocked'], ['error', 'blocked'],
  ['done', 'done'], ['completed', 'done'], ['complete', 'done'],
]);
// 助手没写 startedAt 时，用服务端第一次看到该步骤处于“正在做/卡住”的时间兜底（仅本次服务进程内）。
const firstSeenDoing = new Map();
function getFirstSeen(key) {
  if (!firstSeenDoing.has(key)) firstSeenDoing.set(key, Date.now());
  return firstSeenDoing.get(key);
}

function fileExists(p) { try { return fs.statSync(p).isFile(); } catch (e) { return false; } }

function findBrowser() {
  const requested = process.env.QUIZBOOK_BROWSER || process.env.CHROME_PATH || '';
  if (requested && fileExists(requested)) return requested;
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    );
    if (local) candidates.push(path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge');
  }
  for (const c of candidates) if (fileExists(c)) return c;
  throw new Error('找不到 Chrome/Edge，可用环境变量 QUIZBOOK_BROWSER 指定');
}

function canListen(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function probeExisting(port) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 800);
    const res = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.app === APP_ID) return { url: 'http://127.0.0.1:' + port + '/', health: data };
  } catch (e) {}
  return null;
}

function serverInfo() {
  const now = Date.now();
  return {
    pid: process.pid,
    port: activePort,
    startedAt: STARTED_AT,
    uptimeMs: now - STARTED_AT,
    lastStateAt,
    stateRequests,
    msSinceLastState: lastStateAt ? now - lastStateAt : null,
    tieWindow: !!tieWindow,
    seenHeartbeat,
  };
}

function writeHeartbeat(extra = {}) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const payload = {
      app: APP_ID,
      pid: process.pid,
      port: activePort,
      url: activePort ? 'http://127.0.0.1:' + activePort + '/' : '',
      startedAt: STARTED_AT,
      updatedAt: Date.now(),
      lastStateAt,
      stateRequests,
      tieWindow: !!tieWindow,
      ...extra,
    };
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (e) {
    console.error('heartbeat.json 写入失败：' + (e && e.message ? e.message : e));
  }
}

function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}
function parseMinutes(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function fmtHHmm(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

function clockToMs(value, refMs) {
  const s = String(value || '').trim();
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return NaN;
  const h = Number(m[1]), min = Number(m[2]), sec = Number(m[3] || 0);
  if (h > 23 || min > 59 || sec > 59) return NaN;
  const ref = refMs || Date.now();
  const cand = new Date(ref);
  cand.setHours(h, min, sec, 0);
  if (cand.getTime() - ref > 12 * 3600 * 1000) cand.setDate(cand.getDate() - 1);
  return cand.getTime();
}

// 助手有时会猜时间甚至写出未来时间；以任务文件的实际写入时间为基准，丢弃超前的时间标签。
function safeClock(value, refMs) {
  const s = String(value || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return s;
  const ref = refMs || Date.now();
  const ms = clockToMs(s, ref);
  if (!Number.isFinite(ms)) return '';
  if (ms > ref + 60 * 1000) return '';
  return s;
}

function cleanTags(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(',').map((x) => x.trim()).filter(Boolean);
  return [];
}

// 极速并行标记：显式 fastParallel / 极速标签，或标题含「极速并行」；展示标题去掉末尾「（极速并行）」后缀。
function taskDisplayInfo(rawTitle, rawTags, rawFast) {
  const title = String(rawTitle || '未命名任务');
  const tags = cleanTags(rawTags).map((t) => t.toLowerCase());
  const fastParallel = rawFast === true
    || tags.some((t) => ['fast-parallel', 'fast_parallel', 'fast', '极速并行', '极速'].includes(t))
    || title.includes('极速并行');
  let displayTitle = title.replace(/\s*[（(]\s*极速并行\s*[）)]\s*$/, '').trim();
  if (!displayTitle) displayTitle = title;
  return { fastParallel, displayTitle };
}

function positiveNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeStep(raw, index, refMs, createdAtMs, taskId, ctx) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const title = String(obj.title || obj.text || obj.name || '').trim();
  if (!title) return null;
  const id = String(obj.id || ('s' + (index + 1)));
  const status = STEP_STATUS.get(String(obj.status || 'pending').toLowerCase()) || 'pending';
  const now = Date.now();
  const stepTags = cleanTags(obj.tags);
  const taskTags = (ctx && ctx.taskTags) || [];
  const historySteps = (ctx && ctx.historySteps) || [];

  // 先记台账：doingAt/doneAt/blockedAt 全部以服务端观察为准。
  const obs = recordStepObs(taskId, id, status, now);

  // legacy HH:mm 解析（仅回退，不能覆盖服务端观察时间）。
  const legacyStartMs = clockToMs(obj.startedAt || obj.startAt || obj.beginAt || obj.started, refMs);
  const legacyDoneMs = clockToMs(obj.doneAt || obj.completedAt, refMs);
  const validLegacyStart = Number.isFinite(legacyStartMs) && legacyStartMs <= refMs;
  const validLegacyDone = Number.isFinite(legacyDoneMs) && legacyDoneMs <= refMs;

  const startedAtMs = obs.doingAt || (validLegacyStart ? legacyStartMs : null);
  const doneAtMs = obs.doneAt || (validLegacyDone ? legacyDoneMs : (status === 'done' ? refMs : null));
  const timeSource = obs.doingAt || obs.doneAt ? 'observed' : ((validLegacyStart || validLegacyDone) ? 'legacy' : null);

  const startedAt = Number.isFinite(startedAtMs) ? fmtHHmm(startedAtMs) : '';
  const doneAt = Number.isFinite(doneAtMs) ? fmtHHmm(doneAtMs) : '';

  // legacy addedAt 兼容：isNew 仍基于它，但不再作为时间依据。
  const addedAt = safeClock(obj.addedAt, refMs);
  let addedAtMs = addedAt ? clockToMs(addedAt, refMs) : NaN;
  if (!Number.isFinite(addedAtMs)) addedAtMs = NaN;
  let isNew = false;
  if (addedAt) {
    if (Number.isFinite(addedAtMs) && createdAtMs && addedAtMs > createdAtMs + 60 * 1000) isNew = true;
  }

  // 实际用时：观察优先，其次 legacy 时钟差。
  let actualMin = null;
  if (status === 'done') {
    if (obs.doingAt && obs.doneAt && obs.doneAt > obs.doingAt) {
      actualMin = Math.max(1, Math.round((obs.doneAt - obs.doingAt) / 60000));
    } else if (startedAtMs && doneAtMs && doneAtMs > startedAtMs) {
      actualMin = Math.max(1, Math.round((doneAtMs - startedAtMs) / 60000));
    }
  }

  const files = positiveNumber(obj.files);
  const lines = positiveNumber(obj.lines);
  const scope = obj.scope === undefined || obj.scope === null
    ? null
    : (typeof obj.scope === 'string' || typeof obj.scope === 'number' ? obj.scope : String(obj.scope));
  const complexity = positiveNumber(obj.complexity);

  const base = {
    id,
    title,
    agent: String(obj.agent || ''),
    status,
    parent: String(obj.parent || obj.parentId || ''),
    note: String(obj.note || obj.detail || ''),
    result: String(obj.result || obj.output || ''),
    tags: stepTags,
    files,
    lines,
    scope,
    complexity,
    actualMin,
    estimateMin: parseMinutes(obj.estimateMin),
  };

  // 估时：优先 estimateStepLeaf；未就绪时按字段形状占位。
  let est;
  if (estimateStepLeaf) {
    est = estimateStepLeaf(base, { taskTags, historySteps, excludeTaskId: taskId, taskTitle: String((ctx && ctx.taskTitle) || '') }) || {};
  } else {
    const manual = parseMinutes(obj.estimateMin);
    est = {
      estimateMin: manual,
      lowMin: null,
      highMin: null,
      basis: manual != null ? 'manual' : null,
      confidence: manual != null ? 'low' : 'none',
      cls: classifyTags ? classifyTags(stepTags.length ? stepTags : taskTags) : 'general',
      rawMin: null,
      scale: null,
      scaleDefaulted: null,
      sampleCount: 0,
      tagsInferred: false,
      tags: stepTags,
      backfill: false,
    };
  }

  let tagsOut = Array.isArray(est.tags) && est.tags.length ? est.tags : stepTags;
  let tagsInferred = !!est.tagsInferred;
  if (!stepTags.length && taskTags.length) {
    tagsOut = taskTags;
    tagsInferred = true;
  }

  return {
    id,
    title,
    agent: base.agent,
    status,
    parent: base.parent,
    note: base.note,
    result: base.result,
    files,
    lines,
    scope,
    complexity,
    addedAt,
    startedAt,
    doneAt,
    updatedAt: safeClock(obj.updatedAt, refMs),
    addedAtMs: Number.isFinite(addedAtMs) ? addedAtMs : null,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
    doneAtMs: Number.isFinite(doneAtMs) ? doneAtMs : null,
    timeSource,
    observedStartedAtMs: obs.doingAt || null,
    observedDoneAtMs: obs.doneAt || null,
    observedBlockedAtMs: obs.blockedAt || null,
    observedFirstSeenAtMs: obs.firstSeenAt,
    tags: tagsOut,
    tagsInferred,
    estimateMin: est.estimateMin != null ? est.estimateMin : null,
    estimateLowMin: est.lowMin != null ? est.lowMin : null,
    estimateHighMin: est.highMin != null ? est.highMin : null,
    estimateBasis: est.basis != null ? est.basis : null,
    estimateConfidence: est.confidence != null ? est.confidence : 'none',
    estimateClass: est.cls != null ? est.cls : 'general',
    estimateRawMin: est.rawMin != null ? est.rawMin : null,
    estimateScale: est.scale != null ? est.scale : null,
    estimateScaleDefaulted: est.scaleDefaulted != null ? est.scaleDefaulted : null,
    estimateSampleCount: est.sampleCount != null ? est.sampleCount : 0,
    estimateBackfill: !!est.backfill,
    manualEstimateMin: parseMinutes(obj.estimateMin),
    actualMin,
    isNew,
    hasChildren: false,
  };
}

function normalizeItems(list, refMs, trackKey) {
  if (!Array.isArray(list)) return [];
  return list.map((item, index) => {
    if (typeof item === 'string') item = { text: item };
    if (!item || typeof item !== 'object') return null;
    const text = String(item.text || item.title || item.name || '').trim();
    if (!text) return null;
    const time = safeClock(item.time, refMs);
    let startedAt = safeClock(item.startedAt || item.startAt || item.beginAt, refMs);
    let startedAtMs = startedAt ? clockToMs(startedAt, refMs) : NaN;
    if (trackKey && !Number.isFinite(startedAtMs)) {
      startedAtMs = getFirstSeen(trackKey + '|' + index + '|' + text);
      startedAt = fmtHHmm(startedAtMs);
    }
    if (Number.isFinite(startedAtMs) && startedAtMs > refMs) startedAtMs = refMs;
    const out = { text, time };
    if (startedAt) out.startedAt = startedAt;
    if (Number.isFinite(startedAtMs)) out.startedAtMs = startedAtMs;
    return out;
  }).filter(Boolean);
}

function normalizeAgent(raw, index, refMs, taskId) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const name = String(obj.name || obj.agent || ('代理 ' + (index + 1)));
  const status = STATUSES.has(obj.status) ? obj.status : 'running';
  let completedAt = safeClock(obj.completedAt, refMs);
  if (status === 'completed' && !completedAt && refMs) completedAt = fmtHHmm(refMs);
  return {
    name,
    role: String(obj.role || ''),
    status,
    percent: clampPct(obj.percent),
    current: String(obj.current || obj.summary || ''),
    doing: normalizeItems(obj.doing, refMs, taskId + ':agent:' + name + ':doing'),
    completed: normalizeItems(obj.completed, refMs),
    pending: normalizeItems(obj.pending, refMs),
    waiting: normalizeItems(obj.waiting, refMs),
    updatedAt: safeClock(obj.updatedAt, refMs),
    completedAt,
  };
}

const ACTIVE_IDLE_GAP_MS = 2 * 3600 * 1000;
const ACTIVE_IDLE_GRACE_MS = 15 * 60 * 1000;
function mergeTimeIntervals(intervals) {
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
function subtractTimeRange(intervals, c0, c1) {
  const out = [];
  for (const [s, e] of intervals) {
    if (e <= c0 || s >= c1) { out.push([s, e]); continue; }
    if (s < c0) out.push([s, c0]);
    if (e > c1) out.push([c1, e]);
  }
  return out;
}
function activeMsFromSteps(steps, createdAt, refMs, endMs) {
  const intervals = [];
  const events = [];
  for (const s of steps) {
    const start = Number(s.startedAtMs);
    if (!Number.isFinite(start) || !start) continue;
    let end = NaN;
    if (s.status === 'done' && Number(s.doneAtMs) > 0) end = Number(s.doneAtMs);
    else if (s.status === 'doing' || s.status === 'blocked') end = endMs;
    if (!Number.isFinite(end)) continue;
    const a = Math.max(start, createdAt || 0);
    const b = Math.min(end, endMs);
    if (b > a) {
      intervals.push([a, b]);
      events.push(a, b);
    }
  }
  if (!intervals.length) return Math.max(0, Math.min(endMs, refMs) - (createdAt || 0));
  let merged = mergeTimeIntervals(intervals);
  const ev = [...new Set(events.filter(Number.isFinite))].sort((a, b) => a - b);
  for (let i = 1; i < ev.length; i++) {
    if (ev[i] - ev[i - 1] > ACTIVE_IDLE_GAP_MS) {
      const cutStart = ev[i - 1] + ACTIVE_IDLE_GRACE_MS;
      if (ev[i] > cutStart) merged = subtractTimeRange(merged, cutStart, ev[i]);
    }
  }
  let total = 0;
  for (const [s, e] of merged) total += e - s;
  return Math.max(0, total);
}

// 非活跃心跳状态：done/completed/blocked/error/cancelled 视为已结束，不再为任务续命。
const RUN_DONE_STATUSES = new Set(['done', 'completed', 'blocked', 'error', 'cancelled']);
function isRunActive(run) { return run && !RUN_DONE_STATUSES.has(run.status); }

// 读取 runs/<taskId>/*.json：坏文件直接忽略，归一化 status（小写，缺省 running），
// runId 回退为文件名去掉 .json；文件 mtime 即最近心跳时间。
function readRuns(taskId) {
  const out = [];
  let dir;
  try {
    dir = path.join(DATA_DIR, 'runs', taskId);
    const files = fs.readdirSync(dir);
    for (const f of files) {
      if (!f.toLowerCase().endsWith('.json')) continue;
      const full = path.join(dir, f);
      let stat;
      try { stat = fs.statSync(full); } catch (e) { continue; }
      let hb;
      try { hb = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { continue; }
      if (!hb || typeof hb !== 'object') continue;
      const status = String(hb.status || 'running').toLowerCase();
      out.push({
        runId: String(hb.runId || f.replace(/\.json$/i, '')),
        stepId: String(hb.stepId || ''),
        agent: String(hb.agent || ''),
        role: String(hb.role || ''),
        phase: String(hb.phase || ''),
        progress: String(hb.progress || ''),
        status,
        lastError: String(hb.lastError || ''),
        errorCount: Number(hb.errorCount) || 0,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  } catch (e) { /* runs 目录缺失或不可读，按空心跳处理 */ }
  return out;
}


// 合并顶层 agents、步骤代理与 runs 心跳代理：按 name 去重；保留旧字段，
// 追加 phase/progress/stepId/runId/active/updatedAtMs。
function mergeAgents(baseAgents, steps, runs) {
  const byName = new Map();
  const seed = (name, role) => ({
    name,
    role: String(role || ''),
    status: 'running',
    percent: 0,
    current: '',
    doing: [],
    completed: [],
    pending: [],
    waiting: [],
    updatedAt: '',
    completedAt: '',
    phase: '',
    progress: '',
    stepId: '',
    runId: '',
    active: false,
    updatedAtMs: null,
  });
  for (const a of baseAgents) {
    const entry = seed(a.name, a.role);
    Object.assign(entry, a);
    byName.set(a.name, entry);
  }

  // 步骤代理：按非父步骤推导状态；有 doing/pending → running；
  // 仅 blocked（无 doing/pending）→ waiting；全 done → completed。
  const byStepAgent = new Map();
  for (const s of steps) {
    const name = String(s.agent || '').trim();
    if (!name) continue;
    if (!byStepAgent.has(name)) byStepAgent.set(name, []);
    byStepAgent.get(name).push(s);
  }
  for (const [name, ss] of byStepAgent) {
    const hasDoingOrPending = ss.some((s) => s.status === 'doing' || s.status === 'pending');
    const hasBlocked = ss.some((s) => s.status === 'blocked');
    const allDone = ss.every((s) => s.status === 'done');
    let status = 'running';
    if (allDone) status = 'completed';
    else if (hasBlocked && !hasDoingOrPending) status = 'waiting';
    const doing = ss.find((s) => s.status === 'doing');
    const entry = byName.get(name) || seed(name, '');
    if (!byName.has(name)) byName.set(name, entry);
    if (entry.status !== 'completed') entry.status = status;
    if (!entry.current && doing) entry.current = doing.title;
    if (entry.updatedAtMs == null) entry.updatedAtMs = null;
  }

  // 活跃 run 代理：取最新活跃 run（mtime 最大）覆盖 phase/progress/stepId/runId。
  const activeRuns = runs.filter(isRunActive).sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const r of activeRuns) {
    const name = String(r.agent || '').trim();
    if (!name) continue;
    const entry = byName.get(name) || seed(name, r.role);
    byName.set(name, entry);
    entry.active = true;
    entry.status = 'running';
    entry.role = entry.role || r.role || '';
    entry.phase = r.phase || entry.phase || '';
    entry.progress = r.progress || entry.progress || '';
    entry.stepId = r.stepId || entry.stepId || '';
    entry.runId = r.runId || entry.runId || '';
    entry.current = entry.current || r.phase || r.progress || '';
    entry.updatedAtMs = Math.max(Number(entry.updatedAtMs) || 0, r.mtimeMs);
  }

  // 非活跃 run 代理：代理没有步骤时按 run status 映射（done→completed，其余→waiting）。
  for (const r of runs.filter((x) => RUN_DONE_STATUSES.has(x.status))) {
    const name = String(r.agent || '').trim();
    if (!name || byName.has(name)) continue;
    const mapped = r.status === 'done' || r.status === 'completed' ? 'completed' : 'waiting';
    byName.set(name, {
      ...seed(name, r.role),
      status: mapped,
      current: r.phase || r.progress || '',
      phase: r.phase || '',
      progress: r.progress || '',
      stepId: r.stepId || '',
      runId: r.runId || '',
      completedAt: mapped === 'completed' ? fmtHHmm(r.mtimeMs) : '',
      updatedAtMs: r.mtimeMs,
    });
  }

  return [...byName.values()];
}

function normalizeTask(raw, id, fileMtime, fileCreated, historyState = { tasks: [], steps: [] }, runs = []) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const status = STATUSES.has(obj.status) ? obj.status : 'running';
  const now = Date.now();
  const refMs = Number(fileMtime) || now;

  // 标签：原样清洗；顶层无标签时由 inferTaskTags 从步骤推断。
  const rawTags = cleanTags(obj.tags);
  const rawTitle = String(obj.title || '未命名任务');
  const displayInfo = taskDisplayInfo(rawTitle, rawTags, obj.fastParallel);
  let taskTags = inferTaskTags ? cleanTags(inferTaskTags(obj.steps, rawTags) || []) : [];
  if (rawTags.length) taskTags = rawTags.slice();
  const tagsInferred = rawTags.length === 0 && taskTags.length > 0;
  const historySteps = historyState && Array.isArray(historyState.steps) ? historyState.steps : [];

  const details = Array.isArray(obj.details) ? obj.details.filter((x) => x !== null && x !== undefined).map((x) => String(x)) : [];
  const history = Array.isArray(obj.history) ? obj.history.slice(-8).map((item) => {
    if (typeof item === 'string') return { time: '', text: item };
    if (!item || typeof item !== 'object') return null;
    return { time: safeClock(item.time, refMs), text: String(item.text || '') };
  }).filter(Boolean) : [];

  // 文件 birthtime 作为客观创建时间；不合法则回退 refMs。
  let legalCreated = Number(fileCreated);
  if (!Number.isFinite(legalCreated) || legalCreated <= 0 || legalCreated > now + 5000 || legalCreated > refMs) legalCreated = refMs;

  const steps = Array.isArray(obj.steps)
    ? obj.steps.map((s, i) => normalizeStep(s, i, refMs, legalCreated, id, { taskTags, historySteps, taskTitle: String(obj.title || '') })).filter(Boolean)
    : [];

  // 父子步骤标记：存在子步骤的为父步骤（hasChildren=true），不参与叶子估时/剩余统计。
  const parentIds = new Set(steps.map((s) => s.parent).filter(Boolean));
  for (const s of steps) s.hasChildren = parentIds.has(s.id);
  const leafSteps = steps.filter((s) => !s.hasChildren);

  // 心跳 runs：归一化活跃标记与 HH:mm；lastActivityAt = max(台账文件 mtime, 全部 run mtime)。
  const taskRuns = runs.map((r) => ({
    ...r,
    updatedAt: fmtHHmm(r.mtimeMs),
    updatedAtMs: r.mtimeMs,
    active: isRunActive(r),
  }));
  const taskActiveRuns = taskRuns.filter((r) => r.active);
  const lastActivityAt = taskRuns.reduce((m, r) => Math.max(m, r.mtimeMs), refMs);
  const activeRunMtime = taskActiveRuns.reduce((m, r) => Math.max(m, r.mtimeMs), 0);

  const baseAgents = Array.isArray(obj.agents) ? obj.agents.map((a, i) => normalizeAgent(a, i, refMs, id)) : [];

  const aiEstimateMin = parseMinutes(obj.aiEstimateMin);
  const aggregate = aggregateStepEstimates(leafSteps, {
    historySteps,
    tags: taskTags,
    taskTitle: rawTitle,
    excludeId: id,
    tasksDir: TASKS_DIR,
    aiEstimateMin,
  });

  // 任务观察记录：firstSeenAt/initialEstimateMin 持久化到台账，重启不清零。
  const obsTask = recordTaskObs(id, status, legalCreated, now);
  const createdAtMs = obsTask.firstSeenAt;

  const explicit = parseMinutes(obj.estimateMin);
  if (obsTask.initialEstimateMin == null && obsTask.initialEstimateAt == null) {
    obsTask.initialEstimateMin = aggregate ? aggregate.estimateMin : (explicit != null ? explicit : null);
    obsTask.initialEstimateAt = now;
    scheduleObsSave();
  }
  const initialEstimateMin = obsTask.initialEstimateMin;

  // 完成时间：新任务用台账 completedAtMs；旧任务（首次见即 completed）completedAtMs===firstSeenAt 时用文件 mtime 作 legacy。
  let completedAtMs = null;
  if (status === 'completed') {
    completedAtMs = obsTask.completedAtMs;
    if (obsTask.statusHistory.length <= 1 && completedAtMs === obsTask.firstSeenAt) completedAtMs = refMs;
  }
  const completedAt = Number.isFinite(completedAtMs) ? fmtHHmm(completedAtMs) : '';

  const task = {
    id,
    title: rawTitle,
    displayTitle: displayInfo.displayTitle,
    fastParallel: displayInfo.fastParallel,
    sourceApp: String(obj.sourceApp || ''),
    project: String(obj.project || ''),
    conversation: String(obj.conversation || ''),
    agent: String(obj.agent || ''),
    status,
    percent: clampPct(obj.percent),
    summary: String(obj.summary || ''),
    details,
    doing: normalizeItems(obj.doing, refMs, id + ':task:doing'),
    completed: normalizeItems(obj.completed, refMs),
    pending: normalizeItems(obj.pending, refMs),
    waiting: normalizeItems(obj.waiting, refMs),
    agents: mergeAgents(baseAgents, steps, runs),
    runs: taskRuns,
    activeRuns: taskActiveRuns,
    lastActivityAt,
    steps,
    tags: taskTags,
    tagsInferred,
    actualMin: null,
    activeMs: 0,
    activeMin: 0,
    // 开始时间以服务端台账记录的首次看到时间/文件 birthtime 为准，不采信助手猜测的 startedAt。
    startedAt: fmtHHmm(createdAtMs),
    createdAtMs,
    completedAt,
    completedAtMs,
    autoClosed: false,
    stalled: false,
    stalledAtMs: null,
    noProgress: false,
    noProgressSinceMs: null,
    terminated: false,
    terminatedAtMs: null,
    history,
    updatedAt: refMs,
    fileMtime: refMs,
  };
  // 对话可能直接结束而没有把顶层 status 改成 completed。只有所有步骤都已完成、
// 且文件超过 2 分钟没有更新时才自动收尾；仍有 pending/blocked 步骤时绝不判定完成。
  const allStepsDone = task.steps.length > 0 && task.steps.every((s) => s.status === 'done');
  if (['planning', 'running', 'completing'].includes(task.status)
    && allStepsDone
    && now - refMs > AUTO_CLOSE_MS) {
    task.status = 'completed';
    task.autoClosed = true;
    task.completedAt = fmtHHmm(refMs);
    task.completedAtMs = refMs;
  }
  // 分级兜底：3 分钟无更新先标“长时间无进展”（保持运行中，不判中断）；
  // 30 分钟仍无台账且无活跃运行心跳才标“已中断”；之后恢复写入或心跳刷新会自动恢复。
  // 续命口径只认活跃心跳；lastActivityAt 供展示/排序/staleCount 使用，包含全部 run mtime。
  const activityRefMs = Math.max(refMs, activeRunMtime);
  if (['planning', 'running', 'completing'].includes(task.status)
    && !allStepsDone) {
    if (now - activityRefMs > NO_PROGRESS_MS) {
      task.noProgress = true;
      task.noProgressSinceMs = activityRefMs;
    }
    if (now - activityRefMs > STALL_MS) {
      task.status = 'stalled';
      task.stalled = true;
      task.stalledAtMs = activityRefMs;
    }
  }
  // 活跃用时：按步骤起止时间取并集，排除隔夜/长时间不更新的空闲空档。
  const stillActive = ['planning', 'running', 'completing', 'waiting'].includes(task.status);
  const activeEndMs = stillActive ? now : (completedAtMs || refMs);
  task.activeMs = activeMsFromSteps(task.steps, createdAtMs, refMs, activeEndMs);
  task.activeMin = Math.round(task.activeMs / 60000);
  if (task.status === 'completed') {
    task.actualMin = Math.max(1, Math.round(task.activeMs / 60000));
  }

  // 剩余 / 当前 / 初始预估（字段名严格按契约）。
  const activeMin = task.activeMs / 60000;
  const aggRemaining = aggregate ? (aggregate.remainingMin != null ? aggregate.remainingMin : aggregate.estimateMin) : null;
  const remainingMin = aggregate
    ? aggRemaining
    : (explicit != null ? Math.max(0, Math.round(explicit - activeMin)) : null);
  const remainingLowMin = aggregate
    ? (aggregate.remainingLowMin != null ? aggregate.remainingLowMin : (remainingMin != null ? remainingMin : null))
    : (remainingMin != null ? remainingMin : null);
  const remainingHighMin = aggregate
    ? (aggregate.remainingHighMin != null ? aggregate.remainingHighMin : (remainingMin != null ? remainingMin : null))
    : (remainingMin != null ? remainingMin : null);

  let currentEstimateMin = null;
  if (aggregate) currentEstimateMin = Math.max(1, Math.round(activeMin + aggRemaining));
  else if (explicit != null) currentEstimateMin = Math.max(explicit, Math.round(activeMin));

  const estimateDeltaMin = initialEstimateMin != null && currentEstimateMin != null ? currentEstimateMin - initialEstimateMin : null;

  const estimateMin = currentEstimateMin ?? initialEstimateMin ?? explicit ?? null;
  const aggLow = aggregate ? (aggregate.remainingLowMin != null ? aggregate.remainingLowMin : (aggregate.lowMin != null ? aggregate.lowMin : 0)) : 0;
  const aggHigh = aggregate ? (aggregate.remainingHighMin != null ? aggregate.remainingHighMin : (aggregate.highMin != null ? aggregate.highMin : 0)) : 0;
  const estimateLowMin = aggregate
    ? Math.max(5, Math.round(activeMin + aggLow))
    : (estimateMin != null ? Math.max(5, Math.round(estimateMin * 0.5)) : null);
  const estimateHighMin = aggregate
    ? Math.max(5, Math.round(activeMin + aggHigh))
    : (estimateMin != null ? Math.max(estimateMin, Math.round(estimateMin * 2)) : null);

  task.initialEstimateMin = initialEstimateMin;
  task.currentEstimateMin = currentEstimateMin;
  task.remainingMin = remainingMin;
  task.remainingLowMin = remainingLowMin;
  task.remainingHighMin = remainingHighMin;
  task.estimateDeltaMin = estimateDeltaMin;
  task.estimateMin = estimateMin;
  task.estimateLowMin = estimateLowMin;
  task.estimateHighMin = estimateHighMin;
  task.estimateSource = aggregate ? 'steps' : (explicit != null ? 'task' : null);
  task.estimateStepCount = aggregate ? aggregate.stepCount : 0;
  task.estimateUnfinishedCount = aggregate ? (aggregate.unfinishedCount != null ? aggregate.unfinishedCount : 0) : 0;
  task.estimateWorkMin = aggregate ? aggregate.workMin : null;
  task.estimateCalibrationFactor = aggregate ? aggregate.calibrationFactor : null;
  task.estimateCalibrationBy = aggregate ? aggregate.calibratedBy : null;
  task.estimateProfile = aggregate ? aggregate.profile : null;
  task.estimateOverheadMin = aggregate ? aggregate.overheadMin : null;
  task.aiEstimateMin = aiEstimateMin != null && aiEstimateMin > 0 ? aiEstimateMin : null;
  task.estimateAiWeight = aggregate && aggregate.aiEstimateMin != null ? aggregate.aiWeight : null;
  task.estimateFormulaMin = aggregate ? (aggregate.formulaEstimateMin != null ? aggregate.formulaEstimateMin : null) : null;
  task.estimatePaceFactor = aggregate ? (aggregate.paceFactor != null ? aggregate.paceFactor : null) : null;
  task.estimatePaceSamples = aggregate ? (aggregate.paceSamples != null ? aggregate.paceSamples : 0) : 0;
  const noEstimate = !aggregate && explicit == null;
  task.estimateConfidence = aggregate
    ? (aggregate.confidence != null ? aggregate.confidence : 'medium')
    : (explicit != null ? 'low' : 'none');
  task.estimateConfidenceNote = aggregate
    ? (aggregate.confidenceNote != null ? aggregate.confidenceNote : '')
    : (explicit != null ? '任务级手填估计，低置信，仅供参考' : '暂无预估（历史任务未记录）');
  task.estimateBasis = aggregate
    ? (aggregate.basis || (aggregate.backfill ? 'backfill' : 'formula'))
    : (explicit != null ? 'manual' : null);
  task.estimateBackfill = aggregate ? !!aggregate.backfill : (explicit != null ? false : null);

  // 无步骤且无顶层手填估时：不编造估时，四类预估字段全部留空。
  if (noEstimate) {
    task.initialEstimateMin = null;
    task.currentEstimateMin = null;
    task.remainingMin = null;
    task.estimateMin = null;
    task.estimateConfidence = 'none';
    task.estimateConfidenceNote = '暂无预估（历史任务未记录）';
    task.estimateBackfill = null;
  }

  return task;
}

// 任务文件解析缓存：mtime/size/birthtime 未变时跳过 readFileSync + JSON.parse；
// 归一化快照缓存：非活跃任务（已完成/出错/已中断）在文件、历史样本和观察台账都未变时直接复用；
// 活跃任务仍每轮轻量归一化，保证 activeMs / stalled / 自动收尾等动态字段准确。
const taskParseCache = new Map();
const taskNormalizedCache = new Map();
const taskCacheStats = { hits: 0, misses: 0, evictions: 0, normalizedHits: 0, normalizedMisses: 0, historyLoads: 0, historyHits: 0 };
let historyCache = { signature: '', gen: 0, data: { tasks: [], steps: [] } };

function obsFileSignature() {
  try {
    const st = fs.statSync(OBS_FILE);
    return st.mtimeMs + ':' + st.size;
  } catch (e) {
    return '0:0';
  }
}

function readTasks() {
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  const list = [];
  const errors = [];
  let files = [];
  try { files = fs.readdirSync(TASKS_DIR).filter((f) => f.toLowerCase().endsWith('.json')).sort(); } catch (e) { errors.push({ file: 'tasks/', error: String(e.message || e) }); }
  const seen = new Set();
  const entries = [];
  for (const file of files) {
    const full = path.join(TASKS_DIR, file);
    seen.add(full);
    try {
      const stat = fs.statSync(full);
      entries.push({ file, full, stat, birthtimeMs: stat.birthtimeMs || stat.ctimeMs || 0 });
    } catch (e) {
      taskParseCache.delete(full);
      taskNormalizedCache.delete(full);
      errors.push({ file, error: String(e.message || e) });
    }
  }

  const historySignature = entries.map((e) => e.file + ':' + e.stat.mtimeMs + ':' + e.stat.size + ':' + e.birthtimeMs).join('|') + '||obs=' + obsFileSignature();
  let historyEntry;
  if (historyCache.signature === historySignature) {
    historyEntry = historyCache;
    taskCacheStats.historyHits += 1;
  } else {
    historyEntry = { signature: historySignature, gen: historyCache.gen + 1, data: readHistory(TASKS_DIR) };
    historyCache = historyEntry;
    taskCacheStats.historyLoads += 1;
  }

  for (const entry of entries) {
    const { file, full, stat, birthtimeMs } = entry;
    try {
      const cached = taskParseCache.get(full);
      let raw;
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.birthtimeMs === birthtimeMs) {
        raw = cached.raw;
        taskCacheStats.hits += 1;
      } else {
        raw = JSON.parse(fs.readFileSync(full, 'utf8'));
        taskParseCache.set(full, { mtimeMs: stat.mtimeMs, size: stat.size, birthtimeMs, raw });
        taskCacheStats.misses += 1;
      }
      const taskId = file.replace(/\.json$/i, '');
      const runs = readRuns(taskId);
      const runSig = runs.map((r) => r.runId + ':' + r.mtimeMs + ':' + r.size).join('|');
      const cachedNorm = taskNormalizedCache.get(full);
      const baseMatches = cachedNorm
        && cachedNorm.mtimeMs === stat.mtimeMs
        && cachedNorm.size === stat.size
        && cachedNorm.birthtimeMs === birthtimeMs
        && cachedNorm.runSig === runSig
        && cachedNorm.historyGen === historyEntry.gen
        && cachedNorm.obsRev === obsRevision;
      let task = null;
      if (baseMatches && (cachedNorm.task.status === 'completed' || cachedNorm.task.status === 'error' || cachedNorm.task.status === 'terminated' || cachedNorm.task.status === 'stalled')) {
        task = cachedNorm.task;
        taskCacheStats.normalizedHits += 1;
      }
      if (!task) {
        task = normalizeTask(raw, taskId, stat.mtimeMs, stat.birthtimeMs || stat.ctimeMs, historyEntry.data, runs);
        taskCacheStats.normalizedMisses += 1;
        if (!ACTIVE.has(task.status)) {
          taskNormalizedCache.set(full, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            birthtimeMs,
            runSig,
            historyGen: historyEntry.gen,
            obsRev: obsRevision,
            task,
          });
        } else {
          taskNormalizedCache.delete(full);
        }
      }
      const termAt = terminatedTasks.get(String(task.id));
      if (termAt) {
        task.status = 'terminated';
        task.terminated = true;
        task.terminatedAtMs = termAt;
        task.terminatedAt = fmtHHmm(termAt);
        task.stalled = false;
        task.stalledAtMs = null;
      }
      list.push(task);
    } catch (e) {
      taskParseCache.delete(full);
      taskNormalizedCache.delete(full);
      errors.push({ file, error: String(e.message || e) });
    }
  }
  for (const key of [...taskParseCache.keys()]) {
    if (!seen.has(key)) {
      taskParseCache.delete(key);
      taskCacheStats.evictions += 1;
    }
  }
  for (const key of [...taskNormalizedCache.keys()]) {
    if (!seen.has(key)) taskNormalizedCache.delete(key);
  }
  list.sort((a, b) => {
    const aa = ACTIVE.has(a.status) ? 0 : 1;
    const bb = ACTIVE.has(b.status) ? 0 : 1;
    if (aa !== bb) return aa - bb;
    return (b.lastActivityAt || b.updatedAt || 0) - (a.lastActivityAt || a.updatedAt || 0);
  });
  return { tasks: list, errors };
}

// ── 云端同步（可选，手机端在线版） ─────────────────────────────
// 配置来源（按优先级）：环境变量 QB_MONITOR_PUSH_URL / QB_MONITOR_PUSH_KEY，其次数据目录下 push.json { url, key }。
// 未配置时完全不启动推送，不影响本机使用与测试。
const PUSH_CONFIG_FILE = path.join(DATA_DIR, 'push.json');
function loadPushConfig() {
  let url = String(process.env.QB_MONITOR_PUSH_URL || '').trim();
  let key = String(process.env.QB_MONITOR_PUSH_KEY || '').trim();
  if (!url || !key) {
    try {
      const j = JSON.parse(fs.readFileSync(PUSH_CONFIG_FILE, 'utf8'));
      if (j && typeof j === 'object') {
        url = url || String(j.url || '').trim();
        key = key || String(j.key || '').trim();
      }
    } catch (e) { /* 没有配置文件 */ }
  }
  if (!url || !key) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { url: u, key };
  } catch (e) { return null; }
}

let pushTimer = null;
function startPusher() {
  const cfg = loadPushConfig();
  if (!cfg) return;
  const u = cfg.url;
  const mod = u.protocol === 'https:' ? https : http;
  let heartbeatUrl = null;
  if (/\/ingest\/?$/.test(u.pathname)) {
    heartbeatUrl = new URL(u.href);
    heartbeatUrl.pathname = heartbeatUrl.pathname.replace(/\/ingest\/?$/, '/heartbeat');
  }
  // mode: unknown（尚未确认服务端能力）/ delta（v2 增量+心跳）/ legacy（旧全量兼容）
  let mode = 'unknown';
  let serverEpoch = '';
  let sentTasks = new Map(); // taskId -> content hash，记录服务端已确认的版本
  let lastSentMetaJson = '';
  let lastLegacyHash = '';
  let lastOkAt = 0;
  let lastLogAt = 0;
  let busy = false;
  let forceFull = true;
  const logThrottled = (msg) => {
    if (Date.now() - lastLogAt < 60000) return;
    lastLogAt = Date.now();
    console.error(msg);
  };
  const taskHash = (task) => crypto.createHash('sha1').update(JSON.stringify(task)).digest('hex');
  const postJson = (targetUrl, payload, useGzip) => new Promise((resolve) => {
    let json;
    try { json = JSON.stringify(payload); } catch (e) { resolve({ ok: false, status: 0, error: 'serialize' }); return; }
    let body;
    try { body = useGzip ? zlib.gzipSync(Buffer.from(json)) : Buffer.from(json); } catch (e) { resolve({ ok: false, status: 0, error: 'gzip' }); return; }
    let done = false;
    const finish = (r) => { if (done) return; done = true; resolve(r); };
    let req;
    try {
      req = mod.request({
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === 'https:' ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...(useGzip ? { 'Content-Encoding': 'gzip' } : {}),
          'Content-Length': body.length,
          'X-Monitor-Key': cfg.key,
        },
        // 服务器使用自签证书（与 QuizBook 相同）；本机只向配置好的固定地址推送。
        rejectUnauthorized: false,
        timeout: 10000,
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size <= 256 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) {}
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json: parsed });
        });
        res.on('error', (e) => finish({ ok: false, status: 0, error: e && e.message || 'response' }));
      });
    } catch (e) {
      logThrottled('[push] 云端同步失败：' + (e && e.message || e));
      resolve({ ok: false, status: 0, error: e && e.message || 'request' });
      return;
    }
    req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch (e) {} });
    req.on('error', (e) => {
      logThrottled('[push] 云端同步失败：' + (e && e.message || e));
      finish({ ok: false, status: 0, error: e && e.message || 'error' });
    });
    req.end(body);
  });

  const markRecovered = () => {
    if (lastLogAt) console.log('[push] 云端同步已恢复');
    lastLogAt = 0;
  };

  const sendFull = async (snapshot, baseMeta, currentHashes) => {
    const res = await postJson(u, snapshot, true);
    if (!res.ok) {
      logThrottled('[push] 云端返回 HTTP ' + (res.status || res.error || 'error'));
      return false;
    }
    const j = res.json || {};
    lastOkAt = Date.now();
    markRecovered();
    if (j.terminated) mergeTerminatedMap(j.terminated);
    if (j.epoch) {
      mode = 'delta';
      serverEpoch = String(j.epoch);
    } else {
      // 旧服务端：没有 epoch/rev，保持旧全量协议。
      mode = 'legacy';
      serverEpoch = '';
    }
    sentTasks = new Map(currentHashes);
    lastSentMetaJson = JSON.stringify(baseMeta);
    lastLegacyHash = crypto.createHash('sha1').update(JSON.stringify({ tasks: snapshot.tasks, errors: snapshot.errors, activeCount: snapshot.activeCount, totalCount: snapshot.totalCount, staleCount: snapshot.staleCount, sourceName: snapshot.sourceName })).digest('hex');
    forceFull = false;
    return true;
  };

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const data = readTasks();
      const now = Date.now();
      const baseMeta = {
        sourceName: os.hostname(),
        errors: data.errors,
        activeCount: data.tasks.filter((t) => ACTIVE.has(t.status)).length,
        totalCount: data.tasks.length,
        staleCount: data.tasks.filter((t) => ACTIVE.has(t.status) && now - (t.lastActivityAt || t.updatedAt || 0) > 45000).length,
        terminated: Object.fromEntries([...terminatedTasks.entries()].slice(-500)),
      };
      const snapshot = { ok: true, serverTime: now, sentAt: now, ...baseMeta, tasks: data.tasks };
      const currentHashes = new Map();
      const taskById = new Map();
      for (const task of data.tasks) {
        taskById.set(String(task.id), task);
        currentHashes.set(String(task.id), taskHash(task));
      }

      if (forceFull || mode !== 'delta') {
        if (mode === 'legacy' && !forceFull) {
          // 旧服务端兼容：内容没变时 20 秒补一次全量，变化时立即全量。
          const hash = crypto.createHash('sha1').update(JSON.stringify({ tasks: snapshot.tasks, errors: snapshot.errors, activeCount: snapshot.activeCount, totalCount: snapshot.totalCount, staleCount: snapshot.staleCount, sourceName: snapshot.sourceName })).digest('hex');
          if (hash === lastLegacyHash && now - lastOkAt < 20000) return;
        }
        await sendFull(snapshot, baseMeta, currentHashes);
        return;
      }

      // 增量模式：只发变化任务；无变化时每 20 秒发一次轻量心跳。
      const upsertIds = [];
      for (const [id, hash] of currentHashes) {
        if (sentTasks.get(id) !== hash) upsertIds.push(id);
      }
      const deleteIds = [];
      for (const id of sentTasks.keys()) {
        if (!currentHashes.has(id)) deleteIds.push(id);
      }
      const metaJson = JSON.stringify(baseMeta);
      const hasChanges = upsertIds.length > 0 || deleteIds.length > 0 || metaJson !== lastSentMetaJson;
      if (!hasChanges) {
        if (now - lastOkAt < 3000) return;
        if (!heartbeatUrl) {
          forceFull = true;
          return;
        }
        const hb = await postJson(heartbeatUrl, { protocol: 2, epoch: serverEpoch, sourceName: os.hostname(), sentAt: now }, false);
        if (hb.ok) {
          const hj = hb.json || {};
          if (hj.terminated) mergeTerminatedMap(hj.terminated);
          if (hj.epoch && String(hj.epoch) !== serverEpoch) {
            // 服务端数据目录被重建（epoch 变化）：心跳响应即可发现，下一轮回退全量。
            forceFull = true;
            return;
          }
          lastOkAt = Date.now();
          markRecovered();
        } else if (hb.status === 400 || hb.status === 404 || hb.status === 405 || hb.status === 501) {
          forceFull = true;
        } else {
          logThrottled('[push] 云端心跳失败 HTTP ' + (hb.status || hb.error || 'error'));
        }
        return;
      }
      const delta = {
        protocol: 2,
        epoch: serverEpoch,
        batchId: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
        upsert: upsertIds.map((id) => taskById.get(id)).filter(Boolean),
        delete: deleteIds,
        meta: baseMeta,
      };
      const res = await postJson(u, delta, true);
      const j = res.json || {};
      if (res.ok && j.ok) {
        if (j.terminated) mergeTerminatedMap(j.terminated);
        if (j.epoch && String(j.epoch) !== serverEpoch) {
          forceFull = true;
          return;
        }
        for (const id of upsertIds) sentTasks.set(id, currentHashes.get(id));
        for (const id of deleteIds) sentTasks.delete(id);
        lastSentMetaJson = metaJson;
        lastOkAt = Date.now();
        markRecovered();
      } else if (res.status === 409 || j.needFull) {
        forceFull = true;
      } else if (res.status === 400 || res.status === 404 || res.status === 405 || res.status === 501) {
        // 兼容回退到旧服务端：下一轮重发全量，由返回结果重新判断能力。
        forceFull = true;
        mode = 'unknown';
      } else {
        logThrottled('[push] 云端增量失败 HTTP ' + (res.status || res.error || 'error'));
      }
    } catch (e) {
      logThrottled('[push] 生成快照失败：' + (e && e.message || e));
    } finally {
      busy = false;
    }
  };
  pushTimer = setInterval(tick, 2000);
  if (pushTimer.unref) pushTimer.unref();
  tick();
  console.log('[push] 已启用云端同步：' + u.origin + u.pathname);
}

function buildReminders() {
  const data = readTasks();
  let currentTaskId = '';
  try {
    const p = JSON.parse(fs.readFileSync(POINTER_FILE, 'utf8'));
    currentTaskId = String(p && p.lastTaskId || '');
  } catch (e) { /* 没有当前任务指针 */ }
  const scriptPath = path.join(DIR, 'scripts', 'progress.mjs');
  const reminders = [];
  const collect = (t) => {
    if (!t || t.status === 'terminated' || t.terminated) return;
    const steps = Array.isArray(t.steps) ? t.steps.filter(Boolean) : [];
    const pending = steps.filter((s) => s.status !== 'done');
    if (t.status === 'completed' && pending.length === 0) return;
    let reason = '';
    let severity = 'info';
    if (t.status === 'completed' && pending.length) {
      severity = 'warn';
      reason = `任务已标记 completed，但仍有 ${pending.length} 个步骤未完成`;
    } else if (t.status === 'stalled' || t.stalled) {
      severity = 'warn';
      reason = `任务已中断（长时间无更新），仍有 ${pending.length} 个步骤未完成`;
    } else if (t.status === 'waiting' || t.status === 'error') {
      severity = 'warn';
      reason = `任务处于 ${t.status}，仍有 ${pending.length} 个步骤未收尾`;
    } else if (!pending.length) {
      severity = 'warn';
      reason = '所有步骤已完成，但任务尚未收尾为 completed';
    } else if (t.noProgress) {
      severity = 'warn';
      reason = `超过 3 分钟无新进展，仍有 ${pending.length} 个步骤未完成`;
    } else {
      reason = `任务仍在进行中，还有 ${pending.length} 个步骤未完成`;
    }
    const nextStep = pending[0] || null;
    const taskFlag = currentTaskId ? '' : ` --task ${t.id}`;
    const suggestion = nextStep
      ? `node "${scriptPath}" step ${nextStep.id} done --result "..."${taskFlag}`
      : `node "${scriptPath}" finish --status completed${taskFlag}`;
    reminders.push({
      taskId: String(t.id),
      title: String(t.title || ''),
      status: String(t.status || ''),
      severity,
      reason,
      pendingSteps: pending.map((s) => ({ id: String(s.id), title: String(s.title || ''), status: String(s.status || '') })),
      suggestion,
      message: `[进度提醒] ${t.title || t.id}（${t.status}）：${reason}`,
    });
  };
  const current = currentTaskId ? data.tasks.find((t) => String(t.id) === currentTaskId) : null;
  if (current) collect(current);
  else for (const t of data.tasks) {
    if (ACTIVE.has(t.status) || t.status === 'stalled' || t.status === 'error') collect(t);
  }
  return { ok: true, serverTime: Date.now(), currentTaskId: currentTaskId || null, count: reminders.length, reminders };
}

// ── Hooks 活动上报（注册表驱动：源差异集中在 hooks/sources.mjs） ────────────
// 只把活动写入现有 runs/<taskId>/<runId>.json 心跳，复用“台账 mtime + runs 心跳”综合检测；
// 不新建/修改 tasks/*.json，不读取或回显 prompt / tool_input / tool_response / last_assistant_message。
// 新增软件只需在 hooks/sources.mjs 追加一条源配置，本文件的端点/校验/落盘流程不变。
const HOOK_MAX_BODY = 32768;

function readHookPointer() {
  try {
    const p = JSON.parse(fs.readFileSync(POINTER_FILE, 'utf8'));
    return {
      lastTaskId: String((p && p.lastTaskId) || ''),
      byConversation: p && p.byConversation && typeof p.byConversation === 'object' ? p.byConversation : {},
    };
  } catch (e) { return { lastTaskId: '', byConversation: {} }; }
}

function readRawTaskRaw(taskId) {
  try { return JSON.parse(fs.readFileSync(path.join(TASKS_DIR, `${taskId}.json`), 'utf8')); }
  catch (e) { return null; }
}

function hookIsTerminated(t) { return !t || t.status === 'terminated' || t.terminated === true; }

function hookCleanStr(value, limit) {
  if (typeof value !== 'string') return '';
  const s = value.replace(/\s+/g, ' ').trim();
  return s.length > limit ? s.slice(0, limit - 1) + '…' : s;
}

function hookBasename(p) {
  const n = String(p || '').replace(/[\\/]+$/, '');
  const i = Math.max(n.lastIndexOf('\\'), n.lastIndexOf('/'));
  return n.slice(i + 1);
}

function hookSameOrSubdir(parentDir, childDir) {
  const norm = (x) => path.resolve(x).replace(/[\\/]+$/, '').toLowerCase();
  const p = norm(parentDir);
  const c = norm(childDir);
  return c === p || c.startsWith(p + path.sep);
}

function matchHookTask(tasks, pointer, { taskIdArg, sessionId, cwd }) {
  const alive = tasks.filter((t) => !hookIsTerminated(t));
  // 1. task_id 精确匹配（必须是现有任务 id）
  if (taskIdArg) {
    const hit = alive.find((t) => t.id === taskIdArg);
    if (hit) return hit;
  }
  // 2. session_id 匹配 conversation，或 pointer.byConversation 指向的任务
  if (sessionId) {
    const byConv = alive.find((t) => (t.conversation || '').trim() === sessionId);
    if (byConv) return byConv;
    const pointed = pointer.byConversation[sessionId];
    if (typeof pointed === 'string' && pointed) {
      const hit = alive.find((t) => t.id === pointed);
      if (hit) return hit;
    }
  }
  // 3. cwd 匹配：basename 相等，或任务 JSON 的 cwd 为其父目录；多候选取最近活动。
  if (cwd) {
    const candidates = [];
    for (const t of alive) {
      const project = (t.project || '').trim().toLowerCase();
      if (project && project === hookBasename(cwd).toLowerCase()) { candidates.push(t); continue; }
      const raw = readRawTaskRaw(t.id);
      if (raw && typeof raw.cwd === 'string' && raw.cwd.trim()) {
        if (path.resolve(raw.cwd).toLowerCase() === path.resolve(cwd).toLowerCase() || hookSameOrSubdir(raw.cwd, cwd)) candidates.push(t);
      }
    }
    if (candidates.length) {
      candidates.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
      return candidates[0];
    }
  }
  // 4. 当前任务指针兜底（必须仍处于 ACTIVE）
  if (pointer.lastTaskId) {
    const hit = alive.find((t) => t.id === pointer.lastTaskId);
    if (hit && ACTIVE.has(hit.status)) return hit;
  }
  return null;
}

function hookRunId(sessionId, runPrefix) {
  return runPrefix + crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 12);
}

function doingStepId(task) {
  const doing = (task.steps || []).find((s) => s && s.status === 'doing');
  return doing ? doing.id : '';
}

function writeHookRunRecord(task, runId, { agent, role, source, event, phase, progress, status, stepId }) {
  const dir = path.join(DATA_DIR, 'runs', task.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${runId}.json`);
  const record = {
    taskId: task.id,
    runId,
    stepId: stepId || '',
    agent,
    role,
    source,
    event,
    phase,
    progress,
    status,
    lastError: '',
    errorCount: 0,
  };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return record;
}

// 会话切换防残留：同一 session 的旧活跃 run 若挂在其他任务下，置为 done。
// stopAll 为 true（Stop 事件）时，该 runId 在所有任务下都置 done。
// runPrefix 限定只处理本源（豆包工作 / Trae）的心跳文件，closePhase 为关闭时的相位文案。
function closeStaleHookRuns(runId, keepTaskId, stopAll, { runPrefix, closePhase }) {
  const runsRoot = path.join(DATA_DIR, 'runs');
  let taskDirs;
  try { taskDirs = fs.readdirSync(runsRoot); } catch (e) { return; }
  for (const taskDir of taskDirs) {
    const taskDirPath = path.join(runsRoot, taskDir);
    let st;
    try { st = fs.statSync(taskDirPath); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    const file = path.join(taskDirPath, `${runId}.json`);
    if (!path.basename(file).startsWith(runPrefix)) continue;
    let prev;
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
    if (!prev || typeof prev !== 'object') continue;
    if (!stopAll && taskDir === keepTaskId) continue;
    const prevStatus = String(prev.status || 'running').toLowerCase();
    if (RUN_DONE_STATUSES.has(prevStatus)) continue;
    const record = { ...prev, status: 'done', phase: closePhase, progress: '' };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  }
}

// Hooks 端点主体：所有软件共用，差异全部由 hooks/sources.mjs 的源配置决定。
// sourceId 为 URL 里的源标识（同时作为响应与 run 记录的 source 字段）。
function handleHookRequest(req, res, source, sourceId) {
  if (req.method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
    return;
  }
  let raw = '';
  let size = 0;
  let tooLarge = false;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= HOOK_MAX_BODY) raw += chunk.toString('utf8');
    else tooLarge = true;
  });
  req.on('end', () => {
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    try {
      if (tooLarge) return sendJson(400, { ok: false, error: 'payload too large' });
      let body;
      try { body = JSON.parse(raw || '{}'); } catch (e) { return sendJson(400, { ok: false, error: 'bad json' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(400, { ok: false, error: 'bad json' });

      // 事件：既支持软件原始事件名（经 aliases 映射），也支持标准事件名（prompt/tool_start/...）。
      const event = String(body.event || body.hook_event_name || '').trim();
      const canonical = resolveHookEvent(source, event);
      if (!canonical || !source.events || !source.events[canonical]) return sendJson(400, { ok: false, error: 'invalid event' });
      const sessionId = String(body.session_id == null ? '' : body.session_id).trim();
      if (!sessionId || sessionId.length > 200) return sendJson(400, { ok: false, error: 'invalid session_id' });

      // 仅提取白名单字符串字段；prompt / tool_input / tool_response / last_assistant_message 等敏感字段一律不读取。
      const fields = {};
      for (const [key, limit] of Object.entries(source.fields || {})) {
        fields[key] = hookCleanStr(body[key], limit);
      }
      if (!fields.cwd && source.workspaceRootsFallback) {
        const roots = Array.isArray(body.workspace_roots) ? body.workspace_roots : [];
        if (typeof roots[0] === 'string') fields.cwd = hookCleanStr(roots[0], 512);
      }
      const taskIdArg = typeof body.task_id === 'string' ? body.task_id.trim().slice(0, 200) : '';

      const data = readTasks();
      const pointer = readHookPointer();
      const matched = matchHookTask(data.tasks, pointer, { taskIdArg, sessionId, cwd: fields.cwd });
      if (!matched) {
        return sendJson(200, { ok: true, source: sourceId, event, canonical, matched: false });
      }
      const runId = hookRunId(sessionId, source.runPrefix);
      const isStop = canonical === 'turn_end';
      closeStaleHookRuns(runId, matched.id, isStop, { runPrefix: source.runPrefix, closePhase: source.switchPhase });
      const map = describeHookEvent(source, canonical, fields.tool_name);
      writeHookRunRecord(matched, runId, {
        agent: source.agent, role: source.role, source: sourceId, event: canonical,
        phase: map.phase, progress: map.progress, status: map.status, stepId: doingStepId(matched),
      });
      return sendJson(200, { ok: true, source: sourceId, event, canonical, matched: true, taskId: matched.id, runId, status: map.status });
    } catch (e) {
      return sendJson(500, { ok: false, error: 'internal error' });
    }
  });
}

function startServer(port) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, app: APP_ID, time: Date.now(), observations: path.basename(OBS_FILE), taskCache: { entries: taskParseCache.size, normalizedEntries: taskNormalizedCache.size, ...taskCacheStats }, ...serverInfo() }));
      return;
    }
    if (url.pathname === '/api/estimate') {
      const q = url.searchParams;
      const result = estimateTask({
        lines: q.get('lines'),
        files: q.get('files'),
        tags: q.get('tags'),
        agents: q.get('agents'),
        scope: q.get('scope'),
        tasksDir: TASKS_DIR,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, ...result }));
      return;
    }
    // 窗口关闭/刷新时页面通过 sendBeacon 通知；窗口绑定模式下宽限期后仍无新心跳则退出。
    if (url.pathname === '/api/window-closed') {
      if (tieWindow) pageClosedAt = Date.now();
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    // 窗口绑定启动方式命中已运行的后台服务时，把它切换为窗口绑定模式。
    if (url.pathname === '/api/tie-window') {
      tieWindow = true;
      tieSince = Date.now();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, tieWindow: true }));
      return;
    }
    // 快捷方式再次点击：把已有窗口带到前台（后台/最小化/隐藏都要能唤醒）。
    if (url.pathname === '/api/focus-window') {
      const focused = focusWindow();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, focused }));
      return;
    }
    // 手动终止任务（不改任务文件，写入 terminated.json 并在快照中标记 terminated）
    if (url.pathname === '/api/terminate') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        return;
      }
      let raw = '';
      let size = 0;
      req.on('data', (chunk) => { size += chunk.length; if (size <= 65536) raw += chunk.toString('utf8'); });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw || '{}') || {};
          const id = String(body.id || '').trim().slice(0, 200);
          if (!id) {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: false, error: 'task id required' }));
            return;
          }
          const ts = terminateTaskId(id);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: true, id, terminatedAtMs: ts, terminatedAt: fmtHHmm(ts), serverTime: Date.now() }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'bad json' }));
        }
      });
      return;
    }
    // Hooks 活动上报：通用路由 /api/hooks/<source>，source 由 hooks/sources.mjs 注册表解析；
    // /api/hooks/doubao-work、/api/hooks/trae 即该路由的两个内置特例。只写 runs 心跳，不改动任务台账。
    if (url.pathname.startsWith('/api/hooks/')) {
      const sourceId = url.pathname.slice('/api/hooks/'.length).replace(/\/+$/, '');
      const source = getHookSource(sourceId);
      if (!source) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unknown source' }));
        return;
      }
      handleHookRequest(req, res, source, sourceId);
      return;
    }
    if (url.pathname === '/api/reminders') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(buildReminders()));
      return;
    }
    if (url.pathname === '/api/state' || url.pathname === '/state.json') {
      const firstHeartbeat = !seenHeartbeat;
      lastStateAt = Date.now();
      stateRequests += 1;
      seenHeartbeat = true;
      pageClosedAt = 0;
      // 首次收到页面心跳（刚打开窗口/窗口从旧实例接管）时把窗口带到前台，避免窗口躲在后台或保持隐藏。
      if (firstHeartbeat && tieWindow) setTimeout(() => { focusWindow(); }, 200);
      const data = readTasks();
      const activeCount = data.tasks.filter((t) => ACTIVE.has(t.status)).length;
      const nowMs = Date.now();
      const staleCount = data.tasks.filter((t) => ACTIVE.has(t.status) && nowMs - (t.lastActivityAt || t.updatedAt || 0) > 45000).length;
      const baseBody = { ok: true, tasks: data.tasks, errors: data.errors };
      const revision = crypto.createHash('sha1').update(JSON.stringify(baseBody)).digest('hex').slice(0, 16);
      const etag = '"' + revision + '"';
      const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'ETag': etag,
        'X-Monitor-Revision': revision,
      };
      const inm = String(req.headers['if-none-match'] || '').trim();
      if (inm && inm.split(',').some((tag) => { const t = tag.trim(); return t === etag || t === 'W/' + etag || t === '*'; })) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      const { pid, port, startedAt, uptimeMs, lastStateAt: last, stateRequests: reqs } = serverInfo();
      res.writeHead(200, headers);
      res.end(JSON.stringify({
        ok: true,
        serverTime: Date.now(),
        revision,
        tasks: data.tasks,
        errors: data.errors,
        activeCount,
        totalCount: data.tasks.length,
        staleCount,
        server: { pid, port, startedAt, uptimeMs, lastStateAt: last, stateRequests: reqs, tieWindow: !!tieWindow },
      }));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      try {
        const html = fs.readFileSync(HTML_FILE);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html 缺失');
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  });
  return new Promise((resolve) => {
    server.once('error', (error) => resolve({ server: null, error }));
    server.listen(port, '127.0.0.1', () => resolve({ server, error: null }));
  });
}

function launchBrowser(browserPath, url) {
  try {
    fs.mkdirSync(PROFILE_DIR, { recursive: true });
    const browser = spawn(browserPath, [
      '--user-data-dir=' + PROFILE_DIR,
      '--no-proxy-server',
      '--no-first-run', '--no-default-browser-check',
      '--disable-translate', '--disable-features=Translate,msEdgeTranslate',
      '--window-size=980,920',
      '--app=' + url,
    ], {
      detached: true,
      stdio: 'ignore',
      // 注意：不能传 windowsHide:true —— 它会让 Chrome 以 SW_HIDE 启动，窗口被隐藏而不是显示出来。
      // 浏览器是 GUI 程序，本身不会弹控制台；由无控制台启动器（wscript）拉起的隐藏 node 再拉起它也能正常显示。
    });
    browser.on('error', (e) => console.error('浏览器启动失败：' + (e && e.message ? e.message : e)));
    browser.on('exit', (code) => console.error('浏览器已退出（不影响后台服务），退出码：' + code));
    // 脱离父进程生命周期：父进程不等待浏览器退出，浏览器退出也不拖垮 node 服务。
    browser.unref();
    return browser;
  } catch (e) {
    console.error('浏览器拉起失败：' + (e && e.message ? e.message : e));
    return null;
  }
}

async function openWindow(browserPath, url) {
  if (process.env.QB_MONITOR_NO_WINDOW === '1') return;
  let path = browserPath;
  try {
    if (!path) path = findBrowser();
    launchBrowser(path, url);
  } catch (e) {
    console.error('跳过开窗：' + (e && e.message ? e.message : e));
  }
}

// 把已存在的进度窗口带到前台（窗口可能在后台/最小化，或旧版本遗留为隐藏状态）。
// 找不到窗口返回 false，由调用方决定是否新开窗口。
function focusWindow() {
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(DIR, 'focus-monitor.ps1'), '-Title', '任务进度监控程序'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    const out = String(r.stdout || '').trim();
    if (out) console.log('[focus] ' + out.split(/\r?\n/).pop());
    return r.status === 0;
  } catch (e) {
    console.error('聚焦窗口失败：' + (e && e.message ? e.message : e));
    return false;
  }
}

// 窗口绑定模式退出时，清理仍占用本工具专属 profile 的 Chrome/Edge 后台进程，确保不留后台进程。
function cleanupTiedBrowser() {
  if (process.platform !== 'win32') return;
  try {
    const profileLiteral = PROFILE_DIR.replace(/'/g, "''");
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' OR Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine -like '*" + profileLiteral + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch (e) { /* 清理失败不影响退出 */ }
}

async function main() {
  loadTerminated();
  loadObservations();
  fs.mkdirSync(TASKS_DIR, { recursive: true });
  let browserPath = null;
  try {
    browserPath = findBrowser();
  } catch (e) {
    console.error('浏览器未就绪（后台服务仍可运行）：' + (e && e.message ? e.message : e));
  }

  // 1. 探测已有本应用服务（按 /api/health 的 app 字段匹配）。
  let existing = null;
  let existingPort = 0;
  for (let p = START_PORT; p < START_PORT + 30; p++) {
    existing = await probeExisting(p);
    if (existing) { existingPort = p; break; }
  }

  if (existing) {
    // 窗口绑定方式命中已有服务（例如之前以后台常驻方式启动的实例）：把它切换为窗口绑定模式。
    if (TIE_WINDOW_FLAG && (!existing.health || existing.health.tieWindow !== true)) {
      try {
        await fetch('http://127.0.0.1:' + existingPort + '/api/tie-window', { method: 'POST' });
      } catch (e) { console.error('切换窗口绑定模式失败（忽略）：' + (e && e.message ? e.message : e)); }
    }
    const h = existing.health || {};
    const last = Number(h.lastStateAt) || null;
    const stale = !last || Date.now() - last > REOPEN_STALE_MS;
    if (OPEN_REQUESTED) {
      // 先尝试把已有窗口带到前台（窗口可能被挡住、最小化或隐藏）；找不到窗口再新开。
      let focused = false;
      try {
        const fr = await fetch('http://127.0.0.1:' + existingPort + '/api/focus-window', { method: 'POST', signal: AbortSignal.timeout(8000) });
        const fj = await fr.json();
        focused = !!(fj && fj.focused);
      } catch (e) { console.error('请求前台聚焦失败（忽略）：' + (e && e.message ? e.message : e)); }
      if (focused) {
        console.log('已把已有窗口带到前台：' + existing.url);
      } else if (stale) {
        console.log('窗口已关闭 / 无页面轮询，重新打开：' + existing.url);
        await openWindow(browserPath, existing.url);
      } else {
        console.log('未找到可聚焦窗口（仍有页面轮询），尝试重新打开：' + existing.url);
        await openWindow(browserPath, existing.url);
      }
    } else {
      console.log('进度窗口已在运行，直接复用同一窗口：' + existing.url);
    }
    console.log('任务目录：' + TASKS_DIR);
    return;
  }

  // 2. 找可用端口；canListen 预检后仍可能遇到并发监听冲突（EADDRINUSE 等），自动顺延，不崩。
  let port = 0;
  let server = null;
  for (let p = START_PORT; p < START_PORT + 30; p++) {
    if (!(await canListen(p))) continue;
    const result = await startServer(p);
    if (result.server) { server = result.server; port = p; break; }
    console.error('端口 ' + p + ' 监听失败（' + (result.error && result.error.code || result.error) + '），尝试下一个端口');
  }
  if (!server) throw new Error('找不到可用端口（从 ' + START_PORT + ' 开始）');

  activePort = port;
  const url = 'http://127.0.0.1:' + port + '/';
  console.log('进度窗口：' + url);
  console.log('任务目录：' + TASKS_DIR);
  console.log(TIE_WINDOW_FLAG ? '模式：窗口绑定（关闭窗口后服务自动退出）' : '模式：后台常驻（关闭窗口不影响服务）');

  // 3. heartbeat.json：启动时写、每 5 秒刷新、退出时写 stoppedAt。
  writeHeartbeat();
  heartbeatTimer = setInterval(() => writeHeartbeat(), HEARTBEAT_INTERVAL_MS);
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  try { startPusher(); } catch (e) { console.error('[push] 启动失败（忽略）：' + (e && e.message || e)); }

  shutdownHandler = (reason) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (tieTimer) clearInterval(tieTimer);
      flushObservations();
      writeHeartbeat({ stoppedAt: Date.now(), reason: String(reason || 'unknown') });
    } catch (e) { /* 关闭阶段忽略 */ }
    try { server.close(); } catch (e) { /* 关闭阶段忽略 */ }
    // 窗口绑定模式退出时确保不残留占用本 profile 的浏览器进程（正常关窗时通常已自行退出）。
    if (tieWindow) cleanupTiedBrowser();
    setTimeout(() => process.exit(0), 150);
  };
  process.on('SIGINT', () => shutdownHandler('SIGINT'));
  process.on('SIGTERM', () => shutdownHandler('SIGTERM'));

  // 4. 窗口绑定看门狗：只依据页面被动心跳 / pagehide 通知判断窗口是否还在，不看浏览器子进程退出码。
  tieTimer = setInterval(() => {
    if (!tieWindow || shuttingDown) return;
    const now = Date.now();
    if (pageClosedAt) {
      if (now - pageClosedAt > TIE_CLOSE_GRACE_MS) shutdownHandler('window-closed');
      return;
    }
    if (seenHeartbeat) {
      if (now - (lastStateAt || 0) > TIE_HEARTBEAT_TIMEOUT_MS) shutdownHandler('heartbeat-timeout');
      return;
    }
    if (now - tieSince > TIE_FIRST_HEARTBEAT_MS) shutdownHandler('no-window');
  }, 500);
  if (tieTimer.unref) tieTimer.unref();

  // 5. 冷启动始终开窗；浏览器退出 / 启动失败只记日志，HTTP 服务继续存活（是否退出只由窗口绑定看门狗决定）。
  await openWindow(browserPath, url);
}

// 进程级兜底：未捕获异常 / 未处理拒绝记录日志，不直接杀死服务。
process.on('uncaughtException', (e) => {
  console.error('[uncaughtException] ' + (e && e.stack ? e.stack : e));
});
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection] ' + (e && e.stack ? e.stack : e));
});

main().catch((e) => {
  console.error('进度窗口启动失败：' + (e && e.message ? e.message : e));
  process.exit(1);
});