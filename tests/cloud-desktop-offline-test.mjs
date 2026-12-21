#!/usr/bin/env node
// 云端「电脑端在线/离线」判定自检：真实启动 cloud.mjs 子进程 + 假 auth 中心，走真实 HTTP。
// 覆盖：
//   ① 刚启动无记录 → desktopOnline=false、lastSeenAt=0
//   ② POST heartbeat / ingest 后 → desktopOnline=true
//   ③ 短阈值超时后自动判定离线（无需下一动作触发心跳）
//   ④ 再次 heartbeat 恢复在线
//   ⑤ 在线→离线翻转时带旧 ETag 请求 ?since=&epoch= 不再 304，而是 200 携带新状态；恢复后复验
//   ⑥ 全量 / unchanged 响应均携带 desktopOnline 布尔字段
//   ⑦ 未设环境变量时走默认阈值路径（心跳后在线；默认 60s 时长不做等待，避免脆弱定时断言）
// 运行：node tests/cloud-desktop-offline-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLOUD = path.join(ROOT, 'cloud.mjs');
const KEY = 'offline-test-key';
const TOKEN = 'tok-offline-valid';
// 短阈值驱动测试：默认值为 60000ms，这里用环境变量压到 400ms 以便快速验证超时翻转。
const TIMEOUT_MS = 400;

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 假统一账号中心 ─────────────────────────────────────────
const authServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    let body = {};
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/api/v1/verify' && body.token === TOKEN && body.app === 'agent-monitor') {
      return json(200, { ok: true, user: { id: 'u1', name: '离线测试用户', role: 'admin', mustChangePassword: false } });
    }
    return json(401, { ok: false, error: 'invalid token' });
  });
});

let child = null;
async function stopCloud() {
  if (!child) return;
  const p = child;
  child = null;
  p.kill();
  await new Promise((r) => p.once('exit', r));
}

async function startCloud(dataDir, extraEnv = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, [CLOUD], {
    env: {
      ...process.env,
      MONITOR_CLOUD_HOST: '127.0.0.1',
      MONITOR_CLOUD_PORT: String(port),
      MONITOR_CLOUD_DATA: dataDir,
      MONITOR_SYNC_KEY: KEY,
      MONITOR_AUTH_URL: `http://127.0.0.1:${authServer.address().port}`,
      MONITOR_APP_ID: 'agent-monitor',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  proc.stdout.on('data', (d) => (log += d));
  proc.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/v1/health');
      if (r.ok) return { proc, base, log: () => log };
    } catch {}
    if (proc.exitCode !== null) throw new Error('cloud.mjs 提前退出：\n' + log);
    await sleep(80);
  }
  proc.kill();
  throw new Error('cloud.mjs 启动超时：\n' + log);
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('  ✓ ' + name);
}

async function main() {
  await new Promise((r) => authServer.listen(0, '127.0.0.1', r));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cloud-offline-'));
  let base = '';
  try {
    let cur = await startCloud(tmpDir, { MONITOR_DESKTOP_ONLINE_TIMEOUT_MS: String(TIMEOUT_MS) });
    child = cur.proc;
    base = cur.base;
    const auth = { Authorization: 'Bearer ' + TOKEN };
    const hb = () => fetch(base + '/api/v1/heartbeat', { method: 'POST', headers: { 'X-Monitor-Key': KEY } });

    await test('① 刚启动无记录：health 与 state 均离线且 lastSeenAt=0', async () => {
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, false);
      assert.equal(h.lastSeenAt, 0);

      const r = await fetch(base + '/api/v1/state', { headers: auth });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.desktopOnline, false);
      assert.equal(j.lastSeenAt, 0);
    });

    await test('② heartbeat 与 ingest 后判定在线', async () => {
      const hbRes = await hb();
      assert.equal(hbRes.status, 200);
      let h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, true);
      assert.ok(h.lastSeenAt > 0);

      const ing = await fetch(base + '/api/v1/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Monitor-Key': KEY },
        body: JSON.stringify({ tasks: [{ id: 'o1', title: '在线任务', status: 'running' }] }),
      });
      assert.equal(ing.status, 200);
      h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, true);
      assert.ok(h.lastSeenAt > 0);
    });

    await test('③ 超过短阈值后自动离线（无需再次心跳）', async () => {
      await sleep(TIMEOUT_MS + 200);
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, false);
      assert.ok(h.lastSeenAt > 0, '离线后 lastSeenAt 应保留最后心跳/推送时间');

      const r = await fetch(base + '/api/v1/state', { headers: auth });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.desktopOnline, false);
      assert.ok(j.lastSeenAt > 0);
    });

    await test('④ 再次 heartbeat 后恢复在线', async () => {
      await hb();
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, true);
      assert.ok(h.lastSeenAt > 0);
    });

    await test('⑤ 在线翻转后旧 ETag 不再 304，返回 200 新状态；未变状态仍可 304', async () => {
      const h0 = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h0.desktopOnline, true);
      const epoch = h0.epoch;
      const rev = h0.rev;
      const query = `?since=${rev}&epoch=${encodeURIComponent(epoch)}`;

      // 在线状态下取 unchanged 响应与 ETag
      const r1 = await fetch(base + '/api/v1/state' + query, { headers: auth });
      assert.equal(r1.status, 200);
      const j1 = await r1.json();
      assert.equal(j1.unchanged, true);
      assert.equal(j1.desktopOnline, true);
      const etagOnline = r1.headers.get('etag');
      assert.ok(etagOnline, '响应应携带 ETag');

      // 状态未变：旧 ETag 仍可命中 304（回归保护）
      const r2 = await fetch(base + '/api/v1/state' + query, { headers: { ...auth, 'If-None-Match': etagOnline } });
      assert.equal(r2.status, 304);

      // 等待离线翻转
      await sleep(TIMEOUT_MS + 200);
      const r3 = await fetch(base + '/api/v1/state' + query, { headers: { ...auth, 'If-None-Match': etagOnline } });
      assert.equal(r3.status, 200, '在线翻转后旧 ETag 不得再返回 304');
      const j3 = await r3.json();
      assert.equal(j3.desktopOnline, false);
      assert.ok(j3.lastSeenAt > 0);

      // 恢复在线：旧 ETag 同样不得再 304
      await hb();
      const r4 = await fetch(base + '/api/v1/state' + query, { headers: { ...auth, 'If-None-Match': etagOnline } });
      assert.equal(r4.status, 200, '恢复在线后旧 ETag 不得再返回 304');
      const j4 = await r4.json();
      assert.equal(j4.desktopOnline, true);
    });

    await test('⑥ 全量与 unchanged 响应均携带 desktopOnline 布尔字段', async () => {
      const rf = await fetch(base + '/api/v1/state', { headers: auth });
      assert.equal(rf.status, 200);
      const jf = await rf.json();
      assert.equal(typeof jf.desktopOnline, 'boolean');

      const h = await (await fetch(base + '/api/v1/health')).json();
      const ru = await fetch(base + `/api/v1/state?since=${h.rev}&epoch=${encodeURIComponent(h.epoch)}`, { headers: auth });
      assert.equal(ru.status, 200);
      const ju = await ru.json();
      assert.equal(ju.unchanged, true);
      assert.equal(typeof ju.desktopOnline, 'boolean');
    });

    await test('⑦ 未设环境变量时走默认阈值路径：心跳后在线（60s 时长不等待）', async () => {
      await stopCloud();
      const def = await startCloud(tmpDir, {});
      child = def.proc;
      base = def.base;
      const hbRes = await fetch(base + '/api/v1/heartbeat', { method: 'POST', headers: { 'X-Monitor-Key': KEY } });
      assert.equal(hbRes.status, 200);
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.desktopOnline, true);
      assert.ok(h.lastSeenAt > 0);
    });
  } catch (e) {
    if (child) {
      try { console.error('cloud 输出：', child.stderr.read && child.stderr.read().toString()); } catch {}
    }
    throw e;
  } finally {
    await stopCloud();
    authServer.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\ncloud-desktop-offline-test: 全部通过（${passed} 项）`);
}

main().catch((e) => {
  console.error('\ncloud-desktop-offline-test 失败：', e);
  process.exit(1);
});
