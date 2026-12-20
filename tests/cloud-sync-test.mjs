#!/usr/bin/env node
// 云端中转 cloud.mjs 自检：本地起一个假的统一账号中心 + 真实启动 cloud.mjs 子进程，走通全部接口。
// 覆盖：health、页面托管、ingest（错密钥 / 未配置密钥 / 非 gzip / 错 JSON / 缺 tasks / 超大任务截断）、
//       state（无 token / 假 token / 有效 token / token 失效）、登录代理（app 注入、透传状态码）、
//       登出后缓存失效、快照更新后 state 立即反映。
// 运行：node tests/cloud-sync-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLOUD = path.join(ROOT, 'cloud.mjs');
const MOBILE = path.join(ROOT, 'mobile.html');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

// ── 假统一账号中心 ─────────────────────────────────────────
const VALID_TOKEN = 'tok-valid-u1';
const authCalls = [];
const authServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
    authCalls.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', body });
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/api/v1/verify') {
      if (body.token === VALID_TOKEN && body.app === 'agent-monitor') {
        return json(200, { ok: true, user: { id: 'u1', name: '测试用户', role: 'admin', mustChangePassword: false } });
      }
      return json(401, { ok: false, error: 'invalid token' });
    }
    if (req.url === '/api/v1/auth/login') {
      if (body.name === 'u1' && body.password === 'pw' && body.app === 'agent-monitor') {
        return json(200, { ok: true, token: VALID_TOKEN, user: { id: 'u1', name: '测试用户' } });
      }
      return json(401, { ok: false, error: '账号或密码错误' });
    }
    if (req.url === '/api/v1/auth/logout') return json(200, { ok: true });
    if (req.url === '/api/v1/auth/me') {
      if (req.headers.authorization === 'Bearer ' + VALID_TOKEN) return json(200, { ok: true, user: { id: 'u1', name: '测试用户', role: 'admin' } });
      return json(401, { ok: false, error: 'unauthorized' });
    }
    if (req.url === '/api/v1/auth/change-password') return json(200, { ok: true, got: body });
    if (req.url === '/api/v1/auth/status') return json(200, { ok: true, registration: true });
    return json(404, { ok: false, error: 'not found' });
  });
});

let child = null;
let cloudBase = '';
let tmpDir = '';

async function stopCloud() {
  if (!child) return;
  const p = child;
  child = null;
  p.kill();
  await new Promise((r) => p.once('exit', r));
}

async function startCloud(extraEnv = {}) {
  const port = await freePort();
  const env = {
    ...process.env,
    MONITOR_CLOUD_HOST: '127.0.0.1',
    MONITOR_CLOUD_PORT: String(port),
    MONITOR_CLOUD_DATA: tmpDir,
    MONITOR_SYNC_KEY: 'test-sync-key-123',
    MONITOR_AUTH_URL: `http://127.0.0.1:${authServer.address().port}`,
    MONITOR_APP_ID: 'agent-monitor',
    ...extraEnv,
  };
  const proc = spawn(process.execPath, [CLOUD], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/v1/health');
      if (r.ok) return { proc, base, log: () => log };
    } catch {}
    if (proc.exitCode !== null) throw new Error('cloud.mjs 提前退出：\n' + log);
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill();
  throw new Error('cloud.mjs 启动超时：\n' + log);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

async function main() {
  await new Promise((r) => authServer.listen(0, '127.0.0.1', r));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cloud-test-'));
  const { proc, base, log } = await startCloud();
  child = proc;
  cloudBase = base;
  const KEY = 'test-sync-key-123';
  const snapshot = {
    updatedAt: Date.now(),
    tasks: [
      { id: 't1', title: '手机端在线版', status: 'doing', agent: '主代理', progress: 42 },
      { id: 't2', title: 'Android 套壳', status: 'pending', agent: '子代理', progress: 0 },
    ],
  };
  const ingest = (body, headers = {}) =>
    fetch(base + '/api/v1/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Monitor-Key': KEY, ...headers },
      body,
    });
  const gz = (obj) => zlib.gzipSync(Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)));

  try {
    await test('GET /api/v1/health 返回服务信息且初始无快照', async () => {
      const r = await fetch(base + '/api/v1/health');
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.service, 'agent-monitor-cloud');
      assert.equal(j.app, 'agent-monitor');
      assert.equal(j.hasState, false);
    });

    await test('GET / 托管手机页 mobile.html', async () => {
      const r = await fetch(base + '/');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type') || '', /text\/html/);
      const html = await r.text();
      assert.equal(html, fs.readFileSync(MOBILE, 'utf8'));
      assert.match(r.headers.get('cache-control') || '', /no-store/);
    });

    await test('未知路径返回 404 JSON', async () => {
      const r = await fetch(base + '/nope');
      assert.equal(r.status, 404);
      assert.equal((await r.json()).ok, false);
    });

    await test('ingest：错误密钥 401', async () => {
      const r = await ingest(gz(snapshot), { 'X-Monitor-Key': 'wrong' });
      assert.equal(r.status, 401);
    });

    await test('ingest：缺少密钥 401', async () => {
      const r = await fetch(base + '/api/v1/ingest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: gz(snapshot) });
      assert.equal(r.status, 401);
    });

    await test('ingest：GET 方法 405', async () => {
      const r = await fetch(base + '/api/v1/ingest');
      assert.equal(r.status, 405);
    });

    await test('ingest：gzip 快照 200 并落盘 state.json', async () => {
      const r = await ingest(gz(snapshot), { 'Content-Encoding': 'gzip' });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.taskCount, 2);
      assert.ok(j.receivedAt > 0);
      const saved = JSON.parse(fs.readFileSync(path.join(tmpDir, 'state.json'), 'utf8'));
      assert.equal(saved.snapshot.tasks.length, 2);
      assert.equal(saved.snapshot.tasks[0].title, '手机端在线版');
    });

    await test('heartbeat：密钥校验、200 不写 state.json、health 更新 lastSeenAt', async () => {
      const stFile = path.join(tmpDir, 'state.json');
      const beforeStat = fs.statSync(stFile);
      const beforeBuf = fs.readFileSync(stFile);
      const noKey = await fetch(base + '/api/v1/heartbeat', { method: 'POST' });
      assert.equal(noKey.status, 401);
      const wrong = await fetch(base + '/api/v1/heartbeat', { method: 'POST', headers: { 'X-Monitor-Key': 'wrong' } });
      assert.equal(wrong.status, 401);
      const get = await fetch(base + '/api/v1/heartbeat');
      assert.equal(get.status, 405);
      const hb = await fetch(base + '/api/v1/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-Monitor-Key': KEY },
        body: gz({ sourceName: 'pc-test' }),
      });
      assert.equal(hb.status, 200);
      const j = await hb.json();
      assert.equal(j.ok, true);
      assert.ok(j.receivedAt > 0);
      const afterStat = fs.statSync(stFile);
      assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, '心跳不应重写 state.json');
      assert.deepEqual(fs.readFileSync(stFile), beforeBuf, 'state.json 内容不应变化');
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.ok(h.lastSeenAt >= j.receivedAt, 'health 应反映最后在线时间');
    });

    await test('ingest：也支持未压缩 JSON 与 Authorization Bearer 密钥', async () => {
      const r = await fetch(base + '/api/v1/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
        body: JSON.stringify(snapshot),
      });
      assert.equal(r.status, 200);
    });

    await test('ingest：坏 JSON 400、坏 gzip 400、缺 tasks 400', async () => {
      let r = await ingest('not-json');
      assert.equal(r.status, 400);
      r = await ingest(Buffer.from('not-gzip'), { 'Content-Encoding': 'gzip' });
      assert.equal(r.status, 400);
      r = await ingest(JSON.stringify({ hello: 1 }));
      assert.equal(r.status, 400);
      r = await ingest(JSON.stringify({ tasks: 'x' }));
      assert.equal(r.status, 400);
    });

    await test('ingest：超过 500 个任务会截断', async () => {
      const many = { tasks: Array.from({ length: 620 }, (_, i) => ({ id: 'x' + i, title: 't' + i })) };
      const r = await ingest(gz(many), { 'Content-Encoding': 'gzip' });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.taskCount, 500);
    });

    await test('state：无 token 401、假 token 401', async () => {
      let r = await fetch(base + '/api/v1/state');
      assert.equal(r.status, 401);
      assert.equal((await r.json()).code, 'unauthorized');
      r = await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer bogus' } });
      assert.equal(r.status, 401);
    });

    await test('state：有效 token 200，返回快照与用户信息', async () => {
      const r = await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.ok, true);
      assert.equal(j.user.id, 'u1');
      assert.equal(j.user.role, 'admin');
      assert.equal(j.state.tasks.length, 500);
      assert.ok(j.syncedAt > 0);
      assert.ok(j.serverTime > 0);
      const lastCall = authCalls.filter((c) => c.url === '/api/v1/verify').pop();
      assert.equal(lastCall.body.app, 'agent-monitor');
    });

    await test('state：verify 结果短期缓存（5s 内不重复调用账号中心）', async () => {
      const before = authCalls.filter((c) => c.url === '/api/v1/verify').length;
      // 第一次是假 token 的失败调用不计缓存；有效 token 已在上一用例验证过
      const r = await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(r.status, 200);
      const after = authCalls.filter((c) => c.url === '/api/v1/verify').length;
      assert.equal(after, before);
    });

    await test('auth/login 代理：注入 app=agent-monitor，成功返回 token，失败透传 401', async () => {
      const ok = await fetch(base + '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'u1', password: 'pw' }),
      });
      assert.equal(ok.status, 200);
      const oj = await ok.json();
      assert.equal(oj.token, VALID_TOKEN);
      const call = authCalls.filter((c) => c.url === '/api/v1/auth/login').pop();
      assert.equal(call.body.app, 'agent-monitor');
      assert.ok(call.body.deviceName);
      const bad = await fetch(base + '/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'u1', password: 'wrong' }),
      });
      assert.equal(bad.status, 401);
      const badJson = await fetch(base + '/api/v1/auth/login', { method: 'POST', body: '{oops' });
      assert.equal(badJson.status, 400);
    });

    await test('auth/me 透传 Authorization；auth/status 走 GET', async () => {
      const me = await fetch(base + '/api/v1/auth/me', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).user.id, 'u1');
      const me401 = await fetch(base + '/api/v1/auth/me');
      assert.equal(me401.status, 401);
      const st = await fetch(base + '/api/v1/auth/status');
      assert.equal(st.status, 200);
      assert.equal((await st.json()).registration, true);
    });

    await test('auth/logout 清理 token 缓存，需要重新 verify', async () => {
      await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } }); // 预热缓存
      const before = authCalls.filter((c) => c.url === '/api/v1/verify').length;
      const lo = await fetch(base + '/api/v1/auth/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(lo.status, 200);
      const r = await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(r.status, 200);
      const after = authCalls.filter((c) => c.url === '/api/v1/verify').length;
      assert.equal(after, before + 1);
    });

    await test('快照更新后 state 立即返回新内容', async () => {
      const next = { tasks: [{ id: 'n1', title: '新任务', status: 'done' }] };
      const r = await ingest(gz(next), { 'Content-Encoding': 'gzip' });
      assert.equal(r.status, 200);
      const s = await fetch(base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      const j = await s.json();
      assert.equal(j.state.tasks.length, 1);
      assert.equal(j.state.tasks[0].id, 'n1');
    });

    await test('未配置同步密钥时 ingest 返回 503', async () => {
      await stopCloud();
      const second = await startCloud({ MONITOR_SYNC_KEY: '' });
      child = second.proc;
      const r = await fetch(second.base + '/api/v1/ingest', { method: 'POST', headers: { 'X-Monitor-Key': 'anything' }, body: gz(snapshot) });
      assert.equal(r.status, 503);
      const h = await (await fetch(second.base + '/api/v1/health')).json();
      assert.equal(h.ok, true);
    });

    await test('账号中心不可用时 state 返回 401、auth 代理返回 502', async () => {
      await stopCloud();
      const third = await startCloud({ MONITOR_AUTH_URL: 'http://127.0.0.1:' + (await freePort()) });
      child = third.proc;
      const r = await fetch(third.base + '/api/v1/state', { headers: { Authorization: 'Bearer ' + VALID_TOKEN } });
      assert.equal(r.status, 401);
      const l = await fetch(third.base + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'u1', password: 'pw' }) });
      assert.equal(l.status, 502);
    });
  } catch (e) {
    console.error('\ncloud.mjs 输出：\n' + log());
    throw e;
  } finally {
    await stopCloud();
    authServer.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\ncloud-sync-test: 全部通过（${passed} 项）`);
}

main().catch((e) => {
  console.error('\ncloud-sync-test 失败：', e);
  process.exit(1);
});