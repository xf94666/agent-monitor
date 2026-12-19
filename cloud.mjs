#!/usr/bin/env node
// Agent 实时进度 · 云端中转服务（手机端在线版）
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

// ── 快照存储 ────────────────────────────────────────────────
let stateCache = { mtimeMs: 0, data: null };
function readState() {
  try {
    const st = fs.statSync(STATE_FILE);
    if (st.mtimeMs !== stateCache.mtimeMs) {
      stateCache = { mtimeMs: st.mtimeMs, data: JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
    }
    return stateCache.data;
  } catch (e) {
    return null;
  }
}

function writeState(snapshot) {
  const payload = { receivedAt: Date.now(), snapshot };
  const tmp = STATE_FILE + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, STATE_FILE);
  stateCache = { mtimeMs: fs.statSync(STATE_FILE).mtimeMs, data: payload };
  return payload;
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

async function handle(req, res) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;

  if (p === '/api/v1/health') {
    const st = readState();
    return sendJson(res, 200, {
      ok: true,
      service: 'agent-monitor-cloud',
      app: APP_ID,
      time: Date.now(),
      hasState: !!st,
      stateAt: st ? st.receivedAt : 0,
      taskCount: st && st.snapshot && Array.isArray(st.snapshot.tasks) ? st.snapshot.tasks.length : 0,
    });
  }

  // 本机 monitor 推送快照
  if (p === '/api/v1/ingest') {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
    if (!SYNC_KEY) return sendJson(res, 503, { ok: false, error: 'sync key not configured' });
    const key = String(req.headers['x-monitor-key'] || bearer(req) || '');
    if (!safeEqual(key, SYNC_KEY)) return sendJson(res, 401, { ok: false, error: 'bad sync key' });
    let snapshot;
    try {
      const buf = await readBody(req);
      snapshot = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      return sendJson(res, e.status || 400, { ok: false, error: String(e.message || e) });
    }
    if (!snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.tasks)) {
      return sendJson(res, 400, { ok: false, error: 'bad snapshot: tasks[] required' });
    }
    if (snapshot.tasks.length > 500) snapshot.tasks = snapshot.tasks.slice(0, 500);
    const saved = writeState(snapshot);
    return sendJson(res, 200, { ok: true, receivedAt: saved.receivedAt, taskCount: snapshot.tasks.length });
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

  // 手机端拉取状态：必须统一账号 token
  if (p === '/api/v1/state' && req.method === 'GET') {
    const user = await verifyToken(bearer(req));
    if (!user) return sendJson(res, 401, { ok: false, error: '请先登录', code: 'unauthorized' });
    const st = readState();
    return sendJson(res, 200, {
      ok: true,
      serverTime: Date.now(),
      syncedAt: st ? st.receivedAt : 0,
      state: st ? st.snapshot : null,
      user: { id: user.id, name: user.name, role: user.role, mustChangePassword: !!user.mustChangePassword },
    });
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
    console.log(`Agent 实时进度云端中转：http://${HOST}:${PORT}`);
    console.log(`  统一账号：${AUTH_URL}（应用标识 ${APP_ID}）`);
    console.log(`  数据目录：${DATA_DIR}`);
    if (!SYNC_KEY) console.warn('  警告：未设置 MONITOR_SYNC_KEY，本机推送将被拒绝');
  });
}

// 测试可导入：export { server, verifyToken, readState }
export { server, verifyToken, readState };