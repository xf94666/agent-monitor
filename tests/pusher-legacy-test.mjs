#!/usr/bin/env node
// 旧服务端兼容：云端 ingest 返回无 epoch/rev 时，电脑端保持旧全量协议且无变化不重复推送。
// 运行：node tests/pusher-legacy-test.mjs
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
const MONITOR = path.join(ROOT, 'monitor.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitFor(fn, timeoutMs = 8000, step = 120) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  throw new Error('等待超时');
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-legacy-push-'));
  const tasksDir = path.join(dir, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const writeTask = (name, title) => fs.writeFileSync(path.join(tasksDir, name), JSON.stringify({ title, project: 'test', status: 'completed', summary: '', steps: [], history: [] }));
  writeTask('a.json', '旧协议任务A');
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        let buf = Buffer.concat(chunks);
        if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
        const body = JSON.parse(buf.toString('utf8'));
        received.push({ url: req.url, method: req.method, body });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        // 模拟旧云端：只返回 ok/receivedAt/taskCount，没有 epoch/rev
        res.end(JSON.stringify({ ok: true, receivedAt: Date.now(), taskCount: Array.isArray(body.tasks) ? body.tasks.length : 0 }));
      } catch (e) {
        res.writeHead(400); res.end('{"ok":false}');
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const fakePort = server.address().port;
  const port = await freePort();
  const proc = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: dir,
      QB_MONITOR_PORT: String(port),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_PUSH_URL: `http://127.0.0.1:${fakePort}/api/v1/ingest`,
      QB_MONITOR_PUSH_KEY: 'legacy-key',
    },
    stdio: 'ignore',
  });
  try {
    await test('旧服务端首连发送旧全量快照（含 tasks，无 protocol 字段）', async () => {
      const first = await waitFor(() => received[0]);
      assert.equal(first.url, '/api/v1/ingest');
      assert.ok(Array.isArray(first.body.tasks));
      assert.equal(first.body.tasks.length, 1);
      assert.equal(first.body.protocol, undefined);
    });
    await test('旧服务端下内容没变时不重复全量推送', async () => {
      await sleep(3200);
      assert.equal(received.length, 1, '无变化时不应 2 秒一次重发全量');
    });
    await test('旧服务端下任务变化时重新发送全量快照', async () => {
      writeTask('b.json', '旧协议任务B');
      await waitFor(() => received.length >= 2);
      const last = received[received.length - 1];
      assert.equal(last.body.tasks.length, 2);
      assert.equal(last.body.protocol, undefined);
    });
  } finally {
    proc.kill();
    server.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\npusher-legacy-test: 全部通过（${passed} 项）`);
}
main().catch((e) => { console.error('\npusher-legacy-test 失败：', e); process.exit(1); });