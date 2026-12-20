#!/usr/bin/env node
// 电脑端前两刀回归：observations 仅真实变化写盘；任务文件按 mtime/size 缓存跳过未变读取解析。
// 运行：node tests/monitor-idle-cache-test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const MONITOR = path.join(ROOT, 'monitor.mjs');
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

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log('  ✓ ' + name);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-monitor-idle-'));
  const tasksDir = path.join(tmp, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const taskFile = path.join(tasksDir, 'cache-task.json');
  const secondFile = path.join(tasksDir, 'second-task.json');
  const doneFile = path.join(tasksDir, 'done-task.json');
  fs.writeFileSync(taskFile, JSON.stringify({
    title: '空闲写盘与缓存测试',
    project: 'test',
    status: 'running',
    summary: '',
    steps: [{ id: 's1', title: '等待中', agent: '执行A', status: 'pending', tags: ['dev'], scope: 'small', complexity: 1 }],
    history: [],
  }));
  fs.writeFileSync(secondFile, JSON.stringify({ title: '第二个任务', project: 'test', status: 'running', steps: [], history: [] }));
  fs.writeFileSync(doneFile, JSON.stringify({
    title: '已完成任务',
    project: 'test',
    status: 'completed',
    steps: [{ id: 'd1', title: '已完成步骤', agent: '执行A', status: 'done', tags: ['dev'], scope: 'small', complexity: 1 }],
    history: [],
  }));

  const port = await freePort();
  const proc = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: tmp,
      QB_MONITOR_PORT: String(port),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_PUSH_URL: '',
      QB_MONITOR_PUSH_KEY: '',
    },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const state = async () => {
    const r = await fetch(base + '/api/state');
    assert.equal(r.status, 200);
    return r.json();
  };
  const health = async () => {
    const r = await fetch(base + '/api/health');
    assert.equal(r.status, 200);
    return r.json();
  };

  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { await health(); ready = true; break; } catch {}
      await sleep(100);
    }
    assert.equal(ready, true, '临时监控服务应启动');
    const obsFile = path.join(tmp, 'observations.json');
    let initialEtag = '';

    await test('首次读取建立 observations 并写入缓存统计', async () => {
      const data = await state();
      assert.equal(data.tasks.length, 3);
      await sleep(600);
      assert.equal(fs.existsSync(obsFile), true, 'observations.json 应落盘');
      await state(); // 观察台账首次落盘后可能触发一次历史/快照刷新，先预热
      const h = await health();
      assert.equal(h.taskCache.misses, 3);
      assert.equal(h.taskCache.entries, 3);
      assert.equal(h.taskCache.normalizedEntries, 1, '仅完成态任务进入归一化缓存');
    });

    await test('本地 /api/state 返回 ETag/版本号并支持 304 无正文', async () => {
      const r1 = await fetch(base + '/api/state');
      assert.equal(r1.status, 200);
      const j1 = await r1.json();
      initialEtag = r1.headers.get('etag') || '';
      assert.ok(j1.revision, '应返回 revision');
      assert.equal(initialEtag, '"' + j1.revision + '"');
      assert.equal(r1.headers.get('x-monitor-revision'), j1.revision);
      const r2 = await fetch(base + '/api/state', { headers: { 'If-None-Match': initialEtag } });
      assert.equal(r2.status, 304);
      assert.equal(await r2.text(), '', '304 不应返回正文');
      assert.equal(r2.headers.get('etag'), initialEtag);
    });

    await test('空闲轮询不重写 observations.json 且命中任务解析与归一化缓存', async () => {
      const before = fs.statSync(obsFile);
      const beforeJson = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
      const h0 = await health();
      for (let i = 0; i < 4; i++) {
        await state();
        await sleep(250);
      }
      await sleep(500);
      const after = fs.statSync(obsFile);
      const afterJson = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
      assert.equal(after.mtimeMs, before.mtimeMs, 'observations.json 修改时间不应变化');
      assert.equal(afterJson.updatedAt, beforeJson.updatedAt, 'observations.updatedAt 不应变化');
      const h = await health();
      assert.ok(h.taskCache.hits >= h0.taskCache.hits + 12, '空闲轮询应命中解析缓存，实际 hits=' + h.taskCache.hits);
      assert.equal(h.taskCache.misses, 3, '三个任务文件只应各解析一次');
      assert.ok(h.taskCache.normalizedHits >= h0.taskCache.normalizedHits + 4, '已完成任务应命中归一化缓存，实际 normalizedHits=' + h.taskCache.normalizedHits);
      assert.equal(h.taskCache.historyLoads, h0.taskCache.historyLoads, '空闲轮询不应重复读取历史样本');
      assert.ok(h.taskCache.historyHits > h0.taskCache.historyHits, '空闲轮询应命中历史缓存');
    });

    await test('步骤真实变化时重新解析并写入 observations.json', async () => {
      const before = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
      await sleep(30);
      fs.writeFileSync(taskFile, JSON.stringify({
        title: '空闲写盘与缓存测试',
        project: 'test',
        status: 'running',
        summary: '',
        steps: [{ id: 's1', title: '等待中', agent: '执行A', status: 'doing', tags: ['dev'], scope: 'small', complexity: 1 }],
        history: [],
      }));
      const r = await fetch(base + '/api/state', { headers: { 'If-None-Match': initialEtag } });
      assert.equal(r.status, 200, '任务变化后条件请求应返回 200');
      const data = await r.json();
      const task = data.tasks.find((t) => t.id === 'cache-task');
      assert.equal(task.steps[0].status, 'doing');
      assert.notEqual(r.headers.get('etag'), initialEtag, '任务变化后 ETag 应变化');
      const h = await health();
      assert.equal(h.taskCache.misses, 4, '修改后的任务文件应重新解析一次');
      await sleep(700);
      const after = JSON.parse(fs.readFileSync(obsFile, 'utf8'));
      assert.notEqual(after.updatedAt, before.updatedAt, 'observations.json 应更新');
      assert.equal(after.steps['cache-task|s1'].lastStatus, 'doing');
    });

    await test('任务文件删除后清理缓存', async () => {
      fs.unlinkSync(secondFile);
      const data = await state();
      assert.equal(data.tasks.length, 2);
      const h = await health();
      assert.equal(h.taskCache.entries, 2);
      assert.ok(h.taskCache.evictions >= 1);
    });
  } finally {
    try { proc.kill(); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      proc.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
  console.log(`\n通过 ${passed} 项`);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});