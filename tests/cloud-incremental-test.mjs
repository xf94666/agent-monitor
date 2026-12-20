#!/usr/bin/env node
// 云端增量协议自检：gzip/ETag/304、protocol2 增量、since、tombstone、batchId 幂等、重启持久化、旧协议兼容与旧数据迁移。
// 运行：node tests/cloud-incremental-test.mjs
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
const KEY = 'test-sync-key-inc';
const TOKEN = 'tok-inc-valid';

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
function gz(obj) {
  return zlib.gzipSync(Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)));
}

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
      return json(200, { ok: true, user: { id: 'u1', name: '测试用户', role: 'admin', mustChangePassword: false } });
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
function rawGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('  ✓ ' + name);
}

async function main() {
  await new Promise((r) => authServer.listen(0, '127.0.0.1', r));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cloud-inc-'));
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-cloud-mig-'));
  try {
    let cur = await startCloud(tmpDir);
    child = cur.proc;
    let base = cur.base;
    const auth = { Authorization: 'Bearer ' + TOKEN };
    const ingest = async (body, compressed = true) => {
      const r = await fetch(base + '/api/v1/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Monitor-Key': KEY,
          ...(compressed ? { 'Content-Encoding': 'gzip' } : {}),
        },
        body: compressed ? gz(body) : JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };
    const getState = async (query = '', headers = {}) => {
      const r = await fetch(base + '/api/v1/state' + query, { headers: { ...auth, ...headers } });
      return { status: r.status, headers: r.headers, json: r.status === 304 ? null : await r.json() };
    };

    let epoch = '';

    await test('旧全量 ingest 写入 v2 目录结构并兼容 state.json', async () => {
      const res = await ingest({
        serverTime: Date.now(),
        sourceName: 'pc-one',
        tasks: [{ id: 't1', title: '任务A', status: 'running' }, { id: 't2', title: '任务B', status: 'running' }],
        errors: [],
      });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.rev, 1);
      epoch = res.json.epoch;
      assert.ok(epoch);
      assert.equal(fs.existsSync(path.join(tmpDir, 'meta.json')), true);
      assert.equal(fs.existsSync(path.join(tmpDir, 'tombstones.json')), true);
      assert.equal(fs.existsSync(path.join(tmpDir, 'state.json')), true);
      assert.equal(fs.readdirSync(path.join(tmpDir, 'tasks')).filter((f) => f.endsWith('.json')).length, 2);
    });

    await test('全量 state 支持 gzip 与 If-None-Match 304', async () => {
      const r1 = await rawGet(base + '/api/v1/state', { ...auth, 'Accept-Encoding': 'gzip' });
      assert.equal(r1.status, 200);
      assert.match(r1.headers['content-encoding'] || '', /gzip/);
      const etag = r1.headers.etag;
      assert.ok(etag);
      const j = JSON.parse(zlib.gunzipSync(r1.body).toString('utf8'));
      assert.equal(j.rev, 1);
      assert.equal(j.epoch, epoch);
      assert.equal(j.state.tasks.length, 2);
      assert.equal(j.state.sourceName, 'pc-one');
      const r2 = await rawGet(base + '/api/v1/state', { ...auth, 'Accept-Encoding': 'gzip', 'If-None-Match': etag });
      assert.equal(r2.status, 304);
      assert.equal(r2.body.length, 0);
    });

    await test('protocol2 增量 upsert/delete 生效且 batchId 幂等', async () => {
      const delta = {
        protocol: 2,
        batchId: 'batch-1',
        upsert: [{ id: 't1', title: '任务A2', status: 'running' }],
        delete: ['t2'],
        meta: { sourceName: 'pc-one', activeCount: 1, totalCount: 1, errors: [] },
      };
      const r1 = await ingest(delta);
      assert.equal(r1.status, 200);
      assert.equal(r1.json.ok, true);
      assert.equal(r1.json.rev, 2);
      assert.equal(r1.json.upserted, 1);
      assert.equal(r1.json.deleted, 1);
      assert.equal(fs.readdirSync(path.join(tmpDir, 'tasks')).filter((f) => f.endsWith('.json')).length, 1);
      const r2 = await ingest(delta);
      assert.equal(r2.status, 200);
      assert.equal(r2.json.duplicate, true);
      assert.equal(r2.json.rev, 2, '重复批次不应增加版本');
    });

    await test('since 增量只返回变化任务与删除 tombstone', async () => {
      const r = await getState(`?since=1&epoch=${encodeURIComponent(epoch)}`);
      assert.equal(r.status, 200);
      assert.equal(r.json.delta, true);
      assert.equal(r.json.rev, 2);
      assert.equal(r.json.upsert.length, 1);
      assert.equal(r.json.upsert[0].id, 't1');
      assert.equal(r.json.upsert[0].title, '任务A2');
      assert.deepEqual(r.json.delete, ['t2']);
      assert.equal(r.json.meta.sourceName, 'pc-one');
      assert.equal(r.json.state, undefined, '增量响应不应携带完整 state');
    });

    await test('since=当前版本返回 unchanged，支持 304；ETag 随版本变化', async () => {
      const r1 = await getState('?since=2&epoch=' + encodeURIComponent(epoch));
      assert.equal(r1.status, 200);
      assert.equal(r1.json.unchanged, true);
      assert.equal(r1.json.delta, undefined);
      const etag = r1.headers.get('etag');
      const r2 = await getState('?since=2&epoch=' + encodeURIComponent(epoch), { 'If-None-Match': etag });
      assert.equal(r2.status, 304);
    });

    await test('epoch 不匹配或 since 超前返回 needFull 与完整 state', async () => {
      const r1 = await getState('?since=1&epoch=old-epoch');
      assert.equal(r1.status, 200);
      assert.equal(r1.json.needFull, true);
      assert.equal(r1.json.state.tasks.length, 1);
      const r2 = await getState('?since=999&epoch=' + encodeURIComponent(epoch));
      assert.equal(r2.status, 200);
      assert.equal(r2.json.needFull, true);
      assert.equal(r2.json.state.tasks.length, 1);
    });

    await test('新增任务 + 删除不存在任务会推进版本并返回正确增量', async () => {
      const r = await ingest({ protocol: 2, batchId: 'batch-2', upsert: [{ id: 't3', title: '任务C', status: 'running' }], delete: ['t9'], meta: { sourceName: 'pc-one', activeCount: 2, totalCount: 2, errors: [] } });
      assert.equal(r.status, 200);
      assert.equal(r.json.rev, 3);
      const d = await getState('?since=2&epoch=' + encodeURIComponent(epoch));
      assert.equal(d.json.delta, true);
      assert.deepEqual(d.json.upsert.map((t) => t.id), ['t3']);
      assert.deepEqual(d.json.delete, ['t9']);
    });

    await test('服务器重启后 epoch/rev/任务/幂等批次持久化', async () => {
      await stopCloud();
      const restarted = await startCloud(tmpDir);
      child = restarted.proc;
      base = restarted.base;
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.rev, 3);
      assert.equal(h.epoch, epoch);
      assert.equal(h.taskCount, 2);
      const full = await getState();
      assert.equal(full.json.state.tasks.length, 2);
      assert.deepEqual(full.json.state.tasks.map((t) => t.id).sort(), ['t1', 't3']);
      const dup = await ingest({ protocol: 2, batchId: 'batch-2', upsert: [{ id: 't3', title: '重复', status: 'running' }], delete: [] });
      assert.equal(dup.json.duplicate, true);
      assert.equal(dup.json.rev, 3);
    });

    await test('旧全量覆盖后 since 返回新任务与移除任务，未变任务不重复下发', async () => {
      const r = await ingest({ sourceName: 'pc-two', tasks: [{ id: 't1', title: '任务A2', status: 'running' }, { id: 't4', title: '任务D', status: 'running' }], errors: [] });
      assert.equal(r.status, 200);
      assert.equal(r.json.rev, 4);
      const d = await getState('?since=3&epoch=' + encodeURIComponent(epoch));
      assert.equal(d.json.delta, true);
      assert.deepEqual(d.json.upsert.map((t) => t.id), ['t4']);
      assert.ok(d.json.delete.includes('t3'));
      assert.equal(d.json.meta.sourceName, 'pc-two');
    });

    await test('旧 state.json 目录首次启动自动迁移', async () => {
      await stopCloud();
      const legacyPath = path.join(legacyDir, 'state.json');
      fs.writeFileSync(legacyPath, JSON.stringify({
        receivedAt: Date.now() - 1000,
        snapshot: {
          sourceName: 'legacy-pc',
          tasks: [{ id: 'm1', title: '旧任务1', status: 'running' }, { id: 'm2', title: '旧任务2', status: 'running' }],
          errors: [],
        },
      }));
      const mig = await startCloud(legacyDir);
      child = mig.proc;
      base = mig.base;
      assert.equal(fs.existsSync(path.join(legacyDir, 'meta.json')), true);
      assert.equal(fs.existsSync(path.join(legacyDir, 'tasks')), true);
      const h = await (await fetch(base + '/api/v1/health')).json();
      assert.equal(h.hasState, true);
      assert.equal(h.rev, 1);
      assert.equal(h.taskCount, 2);
      const full = await getState();
      assert.equal(full.json.state.tasks.length, 2);
      assert.equal(full.json.state.sourceName, 'legacy-pc');
    });
  } catch (e) {
    if (child && child.stderr) {
      try { console.error('cloud 输出：', child.stderr.read && child.stderr.read().toString()); } catch {}
    }
    throw e;
  } finally {
    await stopCloud();
    authServer.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(legacyDir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\ncloud-incremental-test: 全部通过（${passed} 项）`);
}

main().catch((e) => {
  console.error('\ncloud-incremental-test 失败：', e);
  process.exit(1);
});