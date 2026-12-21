#!/usr/bin/env node
// 任务进度监控程序 · 云端中转服务（手机端在线版）
//
// 职责（保持零第三方依赖，Node 22 自带模块即可运行）：
//   1. 接收本机 monitor.mjs 推送的状态快照（POST /api/v1/ingest，凭共享同步密钥）
//   2. 给手机端页面返回最新快照（GET /api/v1/state），必须携带统一账号 token
//   3. 代理登录 / 登出 / 改密等请求到统一账号中心（auth-center），本服务不存密码、不存用户
//   4. 托管手机端页面 mobile.html
//
// 环境变量：
//   MONITOR_CLOUD_HOST  监听地址，默认 127.0.0.1（由 Caddy 反代 /monitor/*）
//   MONITOR_CLOUD_PORT  监听端口，默认 18732
//   MONITOR_CLOUD_DATA  数据目录，默认 ./data（保存 state.json 与 observations 无关）
//   MONITOR_SYNC_KEY    本机推送共享密钥（必填，否则拒绝 ingest）
//   MONITOR_AUTH_URL    统一账号中心地址，默认 http://127.0.0.1:18731
//   MONITOR_APP_ID      在统一账号中的应用标识，默认 agent-monitor

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST = String(process.env.MONITOR_CLOUD_HOST || '127.0.0.1');
const PORT = Number(process.env.MONITOR_CLOUD_PORT || 18732);
const DATA_DIR = process.env.MONITOR_CLOUD_DATA ? path.resolve(process.env.MONITOR_CLOUD_DATA) : path.join(DIR, 'data');
const AUTH_URL = String(process.env.MONITOR_AUTH_URL || 'http://127.0.0.1:18731').replace(/\/+$/, '');
const APP_ID = String(process.env.MONITOR_APP_ID || 'agent-monitor');
const SYNC_KEY = String(process.env.MONITOR_SYNC_KEY || '').trim();
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const MOBILE_FILE = path.join(DIR, 'mobile.html');
const MAX_BODY = 4 * 1024 * 1024; // 4MB 足够容纳全部任务快照
const VERIFY_CACHE_MS = 5000;
let lastSeenAt = 0;

// ── 电脑端在线判定 ───────────────────────────────────────────
// 默认阈值 60000ms（60 秒）：覆盖本机 monitor 约 20s 一次的心跳/推送间隔，外加网络抖动、排队与进程余量。
// 环境变量 MONITOR_DESKTOP_ONLINE_TIMEOUT_MS 可覆盖，格式约定：
//   · 纯正整数（如 "2500"）→ 按毫秒解析；
//   · 数字 + 小写 s 后缀（如 "2s"）→ 按秒解析（=2000ms），便于测试快速驱动；
//   · 非法/非正值一律回退默认值，不抛错。
const DEFAULT_DESKTOP_ONLINE_TIMEOUT_MS = 60000;
function resolveDesktopOnlineTimeoutMs() {
  const raw = String(process.env.MONITOR_DESKTOP_ONLINE_TIMEOUT_MS || '').trim();
  if (!raw) return DEFAULT_DESKTOP_ONLINE_TIMEOUT_MS;
  let ms = 0;
  const secMatch = raw.match(/^(\d+)\s*s$/i);
  if (secMatch) ms = Number(secMatch[1]) * 1000;
  else if (/^\d+$/.test(raw)) ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_DESKTOP_ONLINE_TIMEOUT_MS;
}
const DESKTOP_ONLINE_TIMEOUT_MS = resolveDesktopOnlineTimeoutMs();

// 在线 = 有过记录（lastSeenAt>0）且距上次心跳/推送未超过阈值；云刚启动无记录时为 false。
function desktopOnlineAt(now = Date.now()) {
  return lastSeenAt > 0 && now - lastSeenAt <= DESKTOP_ONLINE_TIMEOUT_MS;
}

fs.mkdirSync(DATA_DIR, { recursive: true });

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify(obj));
}

function sendJsonMaybeGzip(req, res, code, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  };
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (body.length >= 256 && /\bgzip\b/i.test(acceptEncoding)) {
    const gz = zlib.gzipSync(body);
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
    headers['Content-Length'] = gz.length;
    res.writeHead(code, headers);
    res.end(gz);
    return;
  }
  headers['Content-Length'] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      let buf = Buffer.concat(chunks);
      const enc = String(req.headers['content-encoding'] || '').toLowerCase();
      try {
        if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
        else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
      } catch (e) {
        reject(Object.assign(new Error('解压失败'), { status: 400 }));
        return;
      }
      resolve(buf);
    });
    req.on('error', reject);
  });
}

function bearer(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function clientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

// ── 增量快照存储（v2）：meta.json + tasks/<sha1>.json + tombstones.json，兼容旧 state.json ──
const META_FILE = path.join(DATA_DIR, 'meta.json');
const TASKS_DIR = path.join(DATA_DIR, 'tasks');
const TOMBSTONES_FILE = path.join(DATA_DIR, 'tombstones.json');
const TERMINATED_FILE = path.join(DATA_DIR, 'terminated.json');
const TERMINATED_LIMIT = 1000;
const STORE_VERSION = 2;
const TOMBSTONE_LIMIT = 2000;
const BATCH_HISTORY_LIMIT = 100;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TASKS_DIR, { recursive: true });

let store = null;

function taskFilePath(id) {
  return path.join(TASKS_DIR, crypto.createHash('sha1').update(String(id)).digest('hex') + '.json');
}

function taskHash(task) {
  return crypto.createHash('sha1').update(JSON.stringify(task)).digest('hex');
}

function atomicWriteJson(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

function metaOfSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return {};
  const copy = { ...snapshot };
  delete copy.tasks;
  delete copy.terminated;
  return copy;
}
function overlayTerminatedTask(task, ts) {
  if (!task || typeof task !== 'object') return task;
  return { ...task, status: 'terminated', stalled: false, stalledAtMs: null, terminated: true, terminatedAtMs: ts };
}
function terminatedPayload() {
  return Object.fromEntries([...store.terminated.entries()].slice(-500));
}
function persistTerminated() {
  try {
    atomicWriteJson(TERMINATED_FILE, { version: 1, updatedAt: Date.now(), tasks: Object.fromEntries(store.terminated) });
  } catch (e) { console.error('[agent-monitor-cloud] 写 terminated.json 失败：' + (e && e.message || e)); }
}
function mergeTerminated(input) {
  if (!input || typeof input !== 'object') return false;
  const src = input.tasks && typeof input.tasks === 'object' ? input.tasks : input;
  let changed = false;
  for (const [id, ts] of Object.entries(src)) {
    const key = String(id || '').trim();
    const n = Number(ts);
    if (!key || !Number.isFinite(n) || n <= 0) continue;
    if (!store.terminated.has(key)) { store.terminated.set(key, n); changed = true; }
  }
  if (store.terminated.size > TERMINATED_LIMIT) {
    const keep = [...store.terminated.entries()].sort((a, b) => b[1] - a[1]).slice(0, TERMINATED_LIMIT);
    store.terminated = new Map(keep);
  }
  if (changed) persistTerminated();
  return changed;
}
function terminateCloudTask(id, ts) {
  const key = String(id || '').trim();
  if (!key) return { ok: false, changed: false };
  let changed = false;
  if (!store.terminated.has(key)) { store.terminated.set(key, ts); persistTerminated(); }
  const rec = store.tasks.get(key);
  if (rec && rec.task && rec.task.status !== 'terminated') {
    const nextRev = store.rev + 1;
    const task = overlayTerminatedTask(rec.task, store.terminated.get(key) || ts);
    const next = { rev: nextRev, hash: taskHash(task), task };
    store.tasks.set(key, next);
    atomicWriteJson(taskFilePath(key), { id: key, ...next });
    store.rev = nextRev;
    store.receivedAt = store.receivedAt || Date.now();
    writeMeta();
    writeLegacyState(snapshotFromStore());
    changed = true;
  }
  return { ok: true, changed, rev: store.rev, terminatedAtMs: store.terminated.get(key) || ts };
}

function createEmptyStore() {
  return {
    epoch: Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
    rev: 0,
    receivedAt: 0,
    meta: {},
    tasks: new Map(),
    tombstones: new Map(),
    terminated: new Map(),
    minRetainedRev: 0,
    recentBatches: [],
  };
}

function writeMeta() {
  atomicWriteJson(META_FILE, {
    version: STORE_VERSION,
    epoch: store.epoch,
    rev: store.rev,
    receivedAt: store.receivedAt,
    meta: store.meta,
    minRetainedRev: store.minRetainedRev,
    recentBatches: store.recentBatches.slice(-BATCH_HISTORY_LIMIT),
  });
}

function persistTombstones() {
  atomicWriteJson(TOMBSTONES_FILE, {
    minRetainedRev: store.minRetainedRev,
    tombstones: [...store.tombstones.entries()].map(([id, rev]) => ({ id, rev })),
  });
}

function pruneTombstones() {
  if (store.tombstones.size <= TOMBSTONE_LIMIT) return false;
  const entries = [...store.tombstones.entries()].sort((a, b) => a[1] - b[1]);
  const removeCount = entries.length - TOMBSTONE_LIMIT;
  let maxRemoved = store.minRetainedRev;
  for (let i = 0; i < removeCount; i++) {
    const [id, rev] = entries[i];
    store.tombstones.delete(id);
    if (rev > maxRemoved) maxRemoved = rev;
  }
  store.minRetainedRev = maxRemoved;
  return true;
}

function rememberBatch(batchId) {
  if (!batchId || store.recentBatches.includes(batchId)) return;
  store.recentBatches.push(batchId);
  if (store.recentBatches.length > BATCH_HISTORY_LIMIT) {
    store.recentBatches = store.recentBatches.slice(-BATCH_HISTORY_LIMIT);
  }
}

function hasStoreData() {
  return !!(store && (store.rev > 0 || store.tasks.size > 0 || store.receivedAt > 0));
}

function snapshotFromStore() {
  return {
    ...store.meta,
    updatedAt: store.receivedAt || 0,
    terminated: Object.fromEntries(store.terminated),
    tasks: [...store.tasks.values()].map((rec) => rec.task),
  };
}

function loadStore() {
  const fresh = createEmptyStore();
  try {
    if (fs.existsSync(META_FILE)) {
      const meta = JSON.parse(fs.readFileSync(META_FILE, 'utf8')) || {};
      fresh.epoch = String(meta.epoch || fresh.epoch);
      fresh.rev = Math.max(0, Number(meta.rev) || 0);
      fresh.receivedAt = Math.max(0, Number(meta.receivedAt) || 0);
      fresh.meta = meta.meta && typeof meta.meta === 'object' ? meta.meta : {};
      fresh.minRetainedRev = Math.max(0, Number(meta.minRetainedRev) || 0);
      fresh.recentBatches = Array.isArray(meta.recentBatches)
        ? meta.recentBatches.filter((x) => typeof x === 'string').slice(-BATCH_HISTORY_LIMIT)
        : [];
      try {
        const tb = JSON.parse(fs.readFileSync(TOMBSTONES_FILE, 'utf8')) || {};
        if (Array.isArray(tb.tombstones)) {
          for (const item of tb.tombstones) {
            if (item && item.id != null && Number(item.rev) > 0) fresh.tombstones.set(String(item.id), Number(item.rev));
          }
        }
        if (Number(tb.minRetainedRev) > 0) fresh.minRetainedRev = Math.max(fresh.minRetainedRev, Number(tb.minRetainedRev));
      } catch (e) { /* tombstones 文件缺失或损坏时按空处理 */ }
      try {
        const tf = JSON.parse(fs.readFileSync(TERMINATED_FILE, 'utf8')) || {};
        const tm = tf.tasks && typeof tf.tasks === 'object' ? tf.tasks : (tf.ids && typeof tf.ids === 'object' ? tf.ids : {});
        for (const [id, ts] of Object.entries(tm)) {
          const n = Number(ts);
          if (id && Number.isFinite(n) && n > 0) fresh.terminated.set(String(id), n);
        }
      } catch (e) { /* terminated.json 缺失或损坏按空处理 */ }
      let files = [];
      try { files = fs.readdirSync(TASKS_DIR).filter((f) => f.endsWith('.json')); } catch (e) {}
      for (const file of files) {
        try {
          const rec = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, file), 'utf8'));
          if (!rec || typeof rec !== 'object') continue;
          const task = rec.task && typeof rec.task === 'object' ? rec.task : null;
          if (!task) continue;
          const id = String(rec.id != null ? rec.id : (task.id != null ? task.id : file.replace(/\.json$/i, '')));
          const rev = Number(rec.rev) || 0;
          fresh.tasks.set(id, { rev, hash: String(rec.hash || taskHash(task)), task });
        } catch (e) {
          console.error('[agent-monitor-cloud] 加载任务文件失败 ' + file + '：' + (e && e.message || e));
        }
      }
      store = fresh;
      return;
    }
    if (fs.existsSync(STATE_FILE)) {
      const legacy = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
      const snap = legacy && legacy.snapshot && typeof legacy.snapshot === 'object' ? legacy.snapshot : null;
      if (snap && Array.isArray(snap.tasks)) {
        fresh.rev = 1;
        fresh.receivedAt = Number(legacy.receivedAt) || Date.now();
        fresh.meta = metaOfSnapshot(snap);
        const seen = new Set();
        snap.tasks.slice(0, 500).forEach((task, i) => {
          if (!task || typeof task !== 'object') return;
          const id = String(task.id || task.taskId || ('task-' + (i + 1)));
          if (seen.has(id)) return;
          seen.add(id);
          const rec = { rev: 1, hash: taskHash(task), task };
          fresh.tasks.set(id, rec);
          atomicWriteJson(taskFilePath(id), { id, ...rec });
        });
        store = fresh;
        atomicWriteJson(TOMBSTONES_FILE, { minRetainedRev: 0, tombstones: [] });
        writeMeta();
        console.log('[agent-monitor-cloud] 已从旧 state.json 迁移到增量存储：' + fresh.tasks.size + ' 个任务');
        return;
      }
    }
  } catch (e) {
    console.error('[agent-monitor-cloud] 加载存储失败，改用空存储：' + (e && e.message || e));
  }
  store = fresh;
  try { writeMeta(); } catch (e) {}
}

function readState() {
  if (!hasStoreData()) return null;
  return { receivedAt: store.receivedAt, snapshot: snapshotFromStore() };
}

function writeLegacyState(snapshot) {
  const payload = { receivedAt: store.receivedAt, snapshot };
  try { atomicWriteJson(STATE_FILE, payload); } catch (e) {
    console.error('[agent-monitor-cloud] 写兼容 state.json 失败：' + (e && e.message || e));
  }
  return payload;
}

function applyFullSnapshot(snapshot) {
  const now = Date.now();
  const nextRev = store.rev + 1;
  mergeTerminated(snapshot.terminated);
  const incoming = new Map();
  const seen = new Set();
  const tasks = snapshot.tasks.slice(0, 500);
  for (let i = 0; i < tasks.length; i++) {
    let task = tasks[i];
    if (!task || typeof task !== 'object') continue;
    const id = String(task.id || task.taskId || ('task-' + (i + 1)));
    if (seen.has(id)) continue;
    seen.add(id);
    if (store.terminated.has(id)) task = overlayTerminatedTask(task, store.terminated.get(id));
    incoming.set(id, task);
  }
  let changed = 0;
  for (const [id, task] of incoming) {
    const hash = taskHash(task);
    const existing = store.tasks.get(id);
    if (existing && existing.hash === hash) {
      store.tombstones.delete(id);
      continue;
    }
    const rec = { rev: nextRev, hash, task };
    store.tasks.set(id, rec);
    store.tombstones.delete(id);
    atomicWriteJson(taskFilePath(id), { id, ...rec });
    changed += 1;
  }
  let removed = 0;
  for (const id of [...store.tasks.keys()]) {
    if (!incoming.has(id)) {
      store.tasks.delete(id);
      store.tombstones.set(id, nextRev);
      try { fs.unlinkSync(taskFilePath(id)); } catch (e) {}
      removed += 1;
    }
  }
  store.meta = metaOfSnapshot(snapshot);
  store.rev = nextRev;
  store.receivedAt = now;
  lastSeenAt = now;
  pruneTombstones();
  writeMeta();
  persistTombstones();
  const outSnapshot = { ...snapshotFromStore(), updatedAt: now };
  writeLegacyState(outSnapshot);
  return {
    receivedAt: now,
    taskCount: store.tasks.size,
    rev: store.rev,
    epoch: store.epoch,
    changed,
    removed,
    terminated: terminatedPayload(),
  };
}

function applyDelta(body) {
  const now = Date.now();
  const batchId = typeof body.batchId === 'string' ? body.batchId.slice(0, 200) : '';
  if (batchId && store.recentBatches.includes(batchId)) {
    lastSeenAt = now;
    return {
      ok: true,
      duplicate: true,
      rev: store.rev,
      epoch: store.epoch,
      receivedAt: store.receivedAt,
      taskCount: store.tasks.size,
      terminated: terminatedPayload(),
    };
  }
  const upserts = Array.isArray(body.upsert) ? body.upsert.slice(0, 500) : [];
  const deleteIds = Array.isArray(body.delete) ? body.delete.slice(0, 500) : (Array.isArray(body.deletes) ? body.deletes.slice(0, 500) : []);
  const incoming = new Map();
  for (let i = 0; i < upserts.length; i++) {
    const task = upserts[i];
    if (!task || typeof task !== 'object') continue;
    const id = String(task.id || task.taskId || ('task-' + (i + 1)));
    incoming.set(id, task);
  }
  const incomingMetaRaw = body.meta && typeof body.meta === 'object' ? body.meta : null;
  if (incomingMetaRaw && incomingMetaRaw.terminated) mergeTerminated(incomingMetaRaw.terminated);
  let incomingMeta = null;
  if (incomingMetaRaw) { incomingMeta = { ...incomingMetaRaw }; delete incomingMeta.terminated; }

  const changedTasks = [];
  for (const [id, rawTask] of incoming) {
    const task = store.terminated.has(id) ? overlayTerminatedTask(rawTask, store.terminated.get(id)) : rawTask;
    const hash = taskHash(task);
    const existing = store.tasks.get(id);
    if (!existing || existing.hash !== hash) changedTasks.push({ id, task, hash });
  }
  const changedDeletes = [];
  for (const rawId of deleteIds) {
    if (rawId == null) continue;
    const id = String(rawId);
    if (store.tasks.has(id) || !store.tombstones.has(id)) changedDeletes.push(id);
  }
  const metaChanged = incomingMeta ? JSON.stringify(incomingMeta) !== JSON.stringify(store.meta) : false;
  const hasChanges = changedTasks.length > 0 || changedDeletes.length > 0 || metaChanged;
  if (!hasChanges) {
    lastSeenAt = now;
    if (batchId) {
      rememberBatch(batchId);
      try { writeMeta(); } catch (e) {}
    }
    return {
      ok: true,
      rev: store.rev,
      epoch: store.epoch,
      receivedAt: store.receivedAt,
      taskCount: store.tasks.size,
      changed: 0,
      terminated: terminatedPayload(),
    };
  }

  const nextRev = store.rev + 1;
  for (const item of changedTasks) {
    const rec = { rev: nextRev, hash: item.hash, task: item.task };
    store.tasks.set(item.id, rec);
    store.tombstones.delete(item.id);
    atomicWriteJson(taskFilePath(item.id), { id: item.id, ...rec });
  }
  let deleted = 0;
  for (const id of changedDeletes) {
    const had = store.tasks.has(id);
    store.tasks.delete(id);
    store.tombstones.set(id, nextRev);
    try { fs.unlinkSync(taskFilePath(id)); } catch (e) {}
    if (had) deleted += 1;
  }
  if (incomingMeta) store.meta = incomingMeta;
  store.rev = nextRev;
  store.receivedAt = now;
  lastSeenAt = now;
  if (batchId) rememberBatch(batchId);
  pruneTombstones();
  writeMeta();
  persistTombstones();
  return {
    ok: true,
    rev: store.rev,
    epoch: store.epoch,
    receivedAt: store.receivedAt,
    taskCount: store.tasks.size,
    upserted: changedTasks.length,
    deleted,
    terminated: terminatedPayload(),
  };
}

loadStore();
// 从持久化状态恢复最后在线时间（无记录时保持 0）；后续心跳/推送继续刷新。
lastSeenAt = store.receivedAt > 0 ? store.receivedAt : 0;
if (!fs.existsSync(TOMBSTONES_FILE)) {
  try { persistTombstones(); } catch (e) {}
}
if (!fs.existsSync(TERMINATED_FILE)) {
  try { persistTerminated(); } catch (e) {}
}

// ── 统一账号校验 ─────────────────────────────────────────────
const verifyCache = new Map(); // token -> { user, at }

async function verifyToken(token) {
  if (!token) return null;
  const now = Date.now();
  const hit = verifyCache.get(token);
  if (hit && now - hit.at < VERIFY_CACHE_MS) return hit.user;
  try {
    const r = await fetch(AUTH_URL + '/api/v1/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, app: APP_ID }),
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      verifyCache.delete(token);
      return null;
    }
    const j = await r.json();
    if (!j || !j.ok || !j.user) {
      verifyCache.delete(token);
      return null;
    }
    verifyCache.set(token, { user: j.user, at: now });
    if (verifyCache.size > 500) {
      for (const [k, v] of verifyCache) if (now - v.at > VERIFY_CACHE_MS) verifyCache.delete(k);
    }
    return j.user;
  } catch (e) {
    // 账号中心暂时不可用时，不信任缓存，要求重新验证
    verifyCache.delete(token);
    return null;
  }
}

// 代理到统一账号中心；body 若为对象则按 JSON 转发
async function proxyAuth(req, res, authPath, bodyObj) {
  try {
    const headers = { 'X-Forwarded-For': clientIp(req), 'User-Agent': String(req.headers['user-agent'] || '') };
    if (bodyObj !== undefined) headers['Content-Type'] = 'application/json';
    const auth = bearer(req);
    if (auth) headers['Authorization'] = 'Bearer ' + auth;
    const r = await fetch(AUTH_URL + authPath, {
      method: req.method,
      headers,
      body: bodyObj !== undefined ? JSON.stringify(bodyObj) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    const text = await r.text();
    if (r.status === 401) verifyCache.delete(auth);
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(text);
  } catch (e) {
    sendJson(res, 502, { ok: false, error: '统一账号服务暂时不可用，请稍后再试' });
  }
}

const ACTIONS = new Set(['login', 'logout', 'me', 'change-password', 'change-name', 'status']);

function syncAuthError(req) {
  if (!SYNC_KEY) return { code: 503, error: 'sync key not configured' };
  const key = String(req.headers['x-monitor-key'] || bearer(req) || '');
  if (!safeEqual(key, SYNC_KEY)) return { code: 401, error: 'bad sync key' };
  return null;
}

async function handle(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;

  if (p === '/api/v1/health') {
    return sendJson(res, 200, {
      ok: true,
      service: 'agent-monitor-cloud',
      app: APP_ID,
      time: Date.now(),
      hasState: hasStoreData(),
      stateAt: store.receivedAt || 0,
      lastSeenAt: lastSeenAt || 0,
      desktopOnline: desktopOnlineAt(),
      taskCount: store.tasks.size,
      rev: store.rev,
      epoch: store.epoch,
    });
  }

  // 本机 monitor 轻量心跳：只更新内存中的最后在线时间，不写状态文件
  if (p === '/api/v1/heartbeat') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const authErr = syncAuthError(req);
    if (authErr) return sendJson(res, authErr.code, { ok: false, error: authErr.error });
    lastSeenAt = Date.now();
    req.resume();
    return sendJson(res, 200, { ok: true, receivedAt: lastSeenAt, serverTime: Date.now(), epoch: store.epoch, rev: store.rev, terminated: terminatedPayload() });
  }

  // 本机 monitor 推送快照或增量
  if (p === '/api/v1/ingest') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const authErr = syncAuthError(req);
    if (authErr) return sendJson(res, authErr.code, { ok: false, error: authErr.error });
    let body;
    try {
      const buf = await readBody(req);
      body = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: String(e.message || e) });
    }
    if (!body || typeof body !== 'object') {
      return sendJson(res, 400, { ok: false, error: 'bad payload' });
    }
    if (Number(body.protocol) === 2) {
      const hasDeltaFields = Array.isArray(body.upsert) || Array.isArray(body.delete) || Array.isArray(body.deletes);
      if (!hasDeltaFields) return sendJson(res, 400, { ok: false, error: 'bad delta: upsert[] or delete[] required' });
      if (body.epoch && String(body.epoch) !== store.epoch) {
        return sendJson(res, 409, { ok: false, needFull: true, epoch: store.epoch, rev: store.rev });
      }
      const saved = applyDelta(body);
      return sendJson(res, 200, saved);
    }
    if (!Array.isArray(body.tasks)) {
      return sendJson(res, 400, { ok: false, error: 'bad snapshot: tasks[] required' });
    }
    if (body.tasks.length > 500) body.tasks = body.tasks.slice(0, 500);
    const saved = applyFullSnapshot(body);
    return sendJson(res, 200, {
      ok: true,
      receivedAt: saved.receivedAt,
      taskCount: saved.taskCount,
      rev: saved.rev,
      epoch: saved.epoch,
      terminated: saved.terminated || terminatedPayload(),
    });
  }

  // 手机端手动终止任务：记录终止 ID，并立即把云端对应任务置为 terminated
  if (p === '/api/v1/terminate') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    const user = await verifyToken(bearer(req));
    if (!user) return sendJson(res, 401, { ok: false, error: '请先登录', code: 'unauthorized' });
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8')) || {}; }
    catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
    const id = String(body.id || '').trim().slice(0, 200);
    if (!id) return sendJson(res, 400, { ok: false, error: 'task id required' });
    if (!store.tasks.has(id)) return sendJson(res, 404, { ok: false, error: '任务不存在或已结束' });
    const ts = Date.now();
    const out = terminateCloudTask(id, ts);
    lastSeenAt = lastSeenAt || Date.now();
    return sendJson(res, 200, { ok: true, id, rev: store.rev, epoch: store.epoch, serverTime: Date.now(), terminatedAtMs: out.terminatedAtMs, changed: out.changed });
  }

  // 手机端接口：登录 / 登出 / 当前账号 / 改密，统一转发到账号中心
  const authMatch = p.match(/^\/api\/v1\/auth\/([a-z-]+)$/);
  if (authMatch && ACTIONS.has(authMatch[1])) {
    const action = authMatch[1];
    if (action === 'status' && req.method === 'GET') return proxyAuth(req, res, '/api/v1/auth/status');
    if (action === 'login' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8')) || {}; } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
      return proxyAuth(req, res, '/api/v1/auth/login', {
        name: String(body.name || ''),
        password: String(body.password || ''),
        app: APP_ID,
        deviceName: String(body.deviceName || '手机网页').slice(0, 80),
      });
    }
    if (action === 'logout' && req.method === 'POST') {
      const r = proxyAuth(req, res, '/api/v1/auth/logout', {});
      verifyCache.delete(bearer(req));
      return r;
    }
    if (action === 'me' && req.method === 'GET') return proxyAuth(req, res, '/api/v1/auth/me');
    if (action === 'change-password' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8')) || {}; } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
      return proxyAuth(req, res, '/api/v1/auth/change-password', body);
    }
    if (action === 'change-name' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8')) || {}; } catch (e) { return sendJson(res, 400, { ok: false, error: 'bad json' }); }
      return proxyAuth(req, res, '/api/v1/auth/change-name', body);
    }
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  // 手机端拉取状态：必须统一账号 token；支持全量、since 增量、unchanged、needFull、gzip、ETag/304
  if (p === '/api/v1/state' && req.method === 'GET') {
    const user = await verifyToken(bearer(req));
    if (!user) return sendJson(res, 401, { ok: false, error: '请先登录', code: 'unauthorized' });
    const userInfo = { id: user.id, name: user.name, role: user.role, mustChangePassword: !!user.mustChangePassword };
    const now = Date.now();
    const desktopOnline = desktopOnlineAt(now);
    // ETag 除 epoch/rev 外，纳入在线状态位与 lastSeenAt：
    // 断线导致在线翻转、或心跳/推送刷新 lastSeenAt 后，旧 If-None-Match 不再命中 304，
    // 手机端必须拿到携带新 desktopOnline/lastSeenAt 的 200；状态未变时仍可 304。
    const etag = '"' + [store.epoch, store.rev, desktopOnline ? 1 : 0, lastSeenAt || 0].join('-') + '"';
    const headers = { 'ETag': etag, 'X-Monitor-Rev': String(store.rev), 'X-Monitor-Epoch': store.epoch };
    const inm = String(req.headers['if-none-match'] || '').trim();
    const inmMatch = !!inm && inm.split(',').some((tag) => {
      const t = tag.trim();
      return t === etag || t === 'W/' + etag || t === '*';
    });
    const base = {
      ok: true,
      rev: store.rev,
      epoch: store.epoch,
      serverTime: now,
      syncedAt: store.receivedAt || 0,
      lastSeenAt: lastSeenAt || 0,
      desktopOnline,
      user: userInfo,
    };
    const sinceRaw = url.searchParams.get('since');
    const hasSince = sinceRaw !== null && sinceRaw !== '' && /^\d+$/.test(sinceRaw);
    const since = hasSince ? Number(sinceRaw) : null;
    const epochParam = String(url.searchParams.get('epoch') || '');
    const fullState = () => (hasStoreData() ? snapshotFromStore() : null);

    if (since === null) {
      if (inmMatch) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      return sendJsonMaybeGzip(req, res, 200, { ...base, state: fullState() }, headers);
    }

    if ((epochParam && epochParam !== store.epoch) || since > store.rev || since < store.minRetainedRev) {
      return sendJsonMaybeGzip(req, res, 200, { ...base, needFull: true, state: fullState() }, headers);
    }

    if (since === store.rev) {
      if (inmMatch) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
      return sendJsonMaybeGzip(req, res, 200, { ...base, unchanged: true, meta: store.meta || {} }, headers);
    }

    const upsert = [];
    for (const rec of store.tasks.values()) {
      if (rec.rev > since) upsert.push(rec.task);
    }
    const deleted = [];
    for (const [id, rev] of store.tombstones.entries()) {
      if (rev > since) deleted.push(id);
    }
    return sendJsonMaybeGzip(req, res, 200, {
      ...base,
      delta: true,
      upsert,
      delete: deleted,
      meta: store.meta || {},
    }, headers);
  }

  // 手机端页面
  if ((p === '/' || p === '/index.html' || p === '/mobile.html') && req.method === 'GET') {
    try {
      const html = fs.readFileSync(MOBILE_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      });
      return res.end(html);
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: 'mobile.html 缺失' });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error('[agent-monitor-cloud]', e);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'internal error' });
  });
});

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(PORT, HOST, () => {
    console.log(`任务进度监控程序云端中转：http://${HOST}:${PORT}`);
    console.log(`  统一账号：${AUTH_URL}（应用标识 ${APP_ID}）`);
    console.log(`  数据目录：${DATA_DIR}`);
    if (!SYNC_KEY) console.warn('  警告：未设置 MONITOR_SYNC_KEY，本机推送将被拒绝');
  });
}

// 测试可导入：export { server, verifyToken, readState }
export { server, verifyToken, readState };