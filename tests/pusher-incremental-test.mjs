#!/usr/bin/env node
// 电脑端推送到云端 v2：首连全量、后续增量、空闲只发心跳、云端 epoch 变化回退全量。
// 运行：node tests/pusher-incremental-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MONITOR = path.join(ROOT, 'monitor.mjs');
const CLOUD = path.join(ROOT, 'cloud.mjs');
const KEY = 'test-push-key';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
async function waitFor(fn, timeoutMs = 12000, stepMs = 150) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
    await sleep(stepMs);
  }
  throw new Error('等待超时' + (last ? '：' + last.message : ''));
}
let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('  ✓ ' + name);
}

let cloudProc = null;
async function stopCloud() {
  if (!cloudProc) return;
  const p = cloudProc;
  cloudProc = null;
  p.kill();
  await new Promise((r) => p.once('exit', r));
}
async function startCloud(dataDir, port) {
  const proc = spawn(process.execPath, [CLOUD], {
    env: {
      ...process.env,
      MONITOR_CLOUD_HOST: '127.0.0.1',
      MONITOR_CLOUD_PORT: String(port),
      MONITOR_CLOUD_DATA: dataDir,
      MONITOR_SYNC_KEY: KEY,
      MONITOR_AUTH_URL: 'http://127.0.0.1:1',
      MONITOR_APP_ID: 'agent-monitor',
    },
    stdio: 'ignore',
  });
  cloudProc = proc;
  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    const r = await fetch(base + '/api/v1/health');
    return r.ok;
  }, 8000, 100);
  return base;
}
function cloudTasks(dataDir) {
  const dir = path.join(dataDir, 'tasks');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).task);
}
function cloudTombstones(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'tombstones.json'), 'utf8')).tombstones || []; } catch { return []; }
}
function writeTask(dir, name, obj) {
  fs.writeFileSync(path.join(dir, name), JSON.stringify({ project: 'test', summary: '', steps: [], history: [], ...obj }));
}
function task(id, title, status = 'completed') {
  return { id, title, status };
}

async function main() {
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-push-cloud-'));
  const monitorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-push-mon-'));
  const tasksDir = path.join(monitorDir, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  writeTask(tasksDir, 'task-a.json', { title: '已完成A', status: 'completed' });
  writeTask(tasksDir, 'task-b.json', { title: '已完成B', status: 'completed' });
  let monitorProc = null;
  let monLog = '';
  try {
    const cloudPort = await freePort();
    const monitorPort = await freePort();
    let cloudBase = await startCloud(cloudDir, cloudPort);
    monitorProc = spawn(process.execPath, [MONITOR], {
      env: {
        ...process.env,
        QB_AGENT_MONITOR_DIR: monitorDir,
        QB_MONITOR_PORT: String(monitorPort),
        QB_MONITOR_NO_WINDOW: '1',
        QB_MONITOR_PUSH_URL: cloudBase + '/api/v1/ingest',
        QB_MONITOR_PUSH_KEY: KEY,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    monitorProc.stdout.on('data', (d) => { monLog += d.toString(); });
    monitorProc.stderr.on('data', (d) => { monLog += d.toString(); });

    await test('电脑端首次连接发送全量快照，云端建立 v2 数据', async () => {
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.hasState && j.taskCount === 2 ? j : null;
      });
      assert.equal(h.rev, 1);
      assert.equal(cloudTasks(cloudDir).length, 2);
      assert.equal(fs.existsSync(path.join(cloudDir, 'meta.json')), true);
    });

    await test('空闲轮询不反复发全量：版本号保持稳定', async () => {
      await sleep(4500);
      const h = await (await fetch(cloudBase + '/api/v1/health')).json();
      assert.equal(h.rev, 1, '无变化时不应重复触发云端写入');
    });

    await test('新增任务只推送增量，版本号加一', async () => {
      writeTask(tasksDir, 'task-c.json', { title: '新增C', status: 'completed' });
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.taskCount === 3 && j.rev === 2 ? j : null;
      });
      const list = cloudTasks(cloudDir);
      assert.equal(list.length, 3);
      assert.ok(list.some((t) => t.title === '新增C'));
      assert.equal(h.rev, 2);
    });

    await test('删除任务通过 delete/tombstone 增量同步', async () => {
      fs.unlinkSync(path.join(tasksDir, 'task-a.json'));
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.taskCount === 2 && j.rev === 3 ? j : null;
      });
      const tomb = cloudTombstones(cloudDir);
      assert.ok(tomb.length >= 1, '应记录删除 tombstone');
      const list = cloudTasks(cloudDir);
      assert.equal(list.some((t) => t.title === '已完成A'), false);
      assert.equal(h.rev, 3);
    });

    await test('长时间无变化只发送心跳：lastSeenAt 前进而版本号不变', async () => {
      const before = await (await fetch(cloudBase + '/api/v1/health')).json();
      const updated = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.lastSeenAt > (before.lastSeenAt || 0) ? j : null;
      }, 26000, 500);
      assert.equal(updated.rev, 3, '心跳不应推进版本号');
      assert.equal(updated.taskCount, 2);
    });

    await test('云端重建（epoch 变化）后自动回退全量，数据恢复完整', async () => {
      const oldEpoch = (await (await fetch(cloudBase + '/api/v1/health')).json()).epoch;
      await stopCloud();
      fs.rmSync(cloudDir, { recursive: true, force: true });
      fs.mkdirSync(cloudDir, { recursive: true });
      cloudBase = await startCloud(cloudDir, cloudPort);
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.hasState && j.taskCount === 2 && j.epoch !== oldEpoch ? j : null;
      }, 32000, 300);
      assert.notEqual(h.epoch, oldEpoch);
      assert.equal(cloudTasks(cloudDir).length, 2);
    });
  } catch (e) {
    console.error('monitor 日志：\n' + monLog);
    throw e;
  } finally {
    if (monitorProc) monitorProc.kill();
    await stopCloud();
    try { fs.rmSync(cloudDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(monitorDir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\npusher-incremental-test: 全部通过（${passed} 项）`);
}

main().catch((e) => {
  console.error('\npusher-incremental-test 失败：', e);
  process.exit(1);
});