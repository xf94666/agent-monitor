#!/usr/bin/env node
// 全链路验收（隔离临时环境）：真实 monitor.mjs → 真实 cloud.mjs → headless Chrome 打开云端 mobile.html。
// 覆盖：首连全量、手机端 304/增量无感更新、电脑端任务更新/删除/新增、云端 rev 精确递增。
// 运行：node tests/full-chain-test.mjs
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
const MONITOR = path.join(ROOT, 'monitor.mjs');
const CLOUD = path.join(ROOT, 'cloud.mjs');
const KEY = 'full-chain-key';
const TOKEN = 'chain-token';
const CDP_PORT = Number(process.env.FULL_CHAIN_CDP || 9253);
const CHROME = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean).find((p) => fs.existsSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitFor(fn, timeoutMs = 15000, step = 200) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(step);
  }
  throw new Error('等待超时' + (lastErr ? '：' + lastErr.message : ''));
}
let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log('  ✓ ' + name); }

function cdpSession(ws) {
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  return (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function getPageTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) {}
    await sleep(150);
  }
  throw new Error('CDP 页面目标未就绪');
}
async function evalJs(cdp, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result && r.result.result ? r.result.result.value : undefined;
}

async function main() {
  const cloudDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-chain-cloud-'));
  const monitorDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-chain-mon-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-chain-chrome-'));
  const tasksDir = path.join(monitorDir, 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  const writeTask = (name, title) => fs.writeFileSync(path.join(tasksDir, name), JSON.stringify({ title, sourceApp: '豆包工作', project: 'full-chain', status: 'completed', summary: '', steps: [], history: [] }));
  writeTask('a.json', '链路任务A');
  writeTask('b.json', '链路任务B');

  const authServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
      const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/api/v1/verify' && body.token === TOKEN && body.app === 'agent-monitor') {
        return json(200, { ok: true, user: { id: 'u-chain', name: '链路验收用户', role: 'admin', mustChangePassword: false } });
      }
      return json(401, { ok: false, error: 'invalid token' });
    });
  });
  await new Promise((r) => authServer.listen(0, '127.0.0.1', r));
  const authPort = authServer.address().port;
  const cloudPort = await freePort();
  const monitorPort = await freePort();
  const cloudBase = `http://127.0.0.1:${cloudPort}`;
  const cloudProc = spawn(process.execPath, [CLOUD], {
    env: {
      ...process.env,
      MONITOR_CLOUD_HOST: '127.0.0.1',
      MONITOR_CLOUD_PORT: String(cloudPort),
      MONITOR_CLOUD_DATA: cloudDir,
      MONITOR_SYNC_KEY: KEY,
      MONITOR_AUTH_URL: `http://127.0.0.1:${authPort}`,
      MONITOR_APP_ID: 'agent-monitor',
    },
    stdio: 'ignore',
  });
  let monitorProc = null;
  let chrome = null;
  let ws = null;
  try {
    await waitFor(async () => (await fetch(cloudBase + '/api/v1/health')).ok, 8000, 100);
    monitorProc = spawn(process.execPath, [MONITOR], {
      env: {
        ...process.env,
        QB_AGENT_MONITOR_DIR: monitorDir,
        QB_MONITOR_PORT: String(monitorPort),
        QB_MONITOR_NO_WINDOW: '1',
        QB_MONITOR_PUSH_URL: cloudBase + '/api/v1/ingest',
        QB_MONITOR_PUSH_KEY: KEY,
      },
      stdio: 'ignore',
    });
    await waitFor(async () => {
      const h = await (await fetch(cloudBase + '/api/v1/health')).json();
      return h.hasState && h.taskCount === 2 && h.rev === 1;
    }, 12000, 200);

    chrome = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`,
      '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--window-size=390,844', 'about:blank',
    ], { stdio: 'ignore' });
    const target = await getPageTarget();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = cdpSession(ws);
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.navigate', { url: cloudBase + '/' });
    await sleep(500);
    await evalJs(cdp, `localStorage.setItem("agent_monitor_token_v1", "${TOKEN}"); localStorage.setItem("agent_monitor_user_v1", JSON.stringify({ name: "链路验收用户" })); "ok"`);
    await cdp('Page.reload');

    const cardIds = () => evalJs(cdp, 'JSON.stringify(Array.from(document.querySelectorAll(\'[data-role="task-card"]\')).map(el => el.getAttribute("data-id")).sort())');
    const bodyText = () => evalJs(cdp, 'document.body.innerText');

    await test('电脑端首推全量 → 云端 → 手机端显示 2 个任务', async () => {
      const ids = JSON.parse(await waitFor(async () => {
        const v = await cardIds();
        const arr = v ? JSON.parse(v) : [];
        return arr.length === 2 ? v : null;
      }, 10000, 300));
      const txt = await bodyText();
      assert.ok(ids.includes('a') && ids.includes('b'));
      assert.ok(txt.includes('链路任务A') && txt.includes('链路任务B'));
      assert.ok(txt.includes('豆包工作') && txt.includes('full-chain'));
    });

    await test('空闲期间云端版本稳定，手机端 304 轮询无写入', async () => {
      await sleep(5000);
      const h = await (await fetch(cloudBase + '/api/v1/health')).json();
      assert.equal(h.rev, 1);
      assert.equal(h.taskCount, 2);
    });

    await test('电脑端更新/删除/新增 → 增量到云端 (rev=2) 并只更新手机端变化卡片', async () => {
      await sleep(120); // 避免与上一轮同一毫秒 mtime
      writeTask('a.json', '链路任务A-已更新为更长标题');
      fs.unlinkSync(path.join(tasksDir, 'b.json'));
      writeTask('c.json', '链路任务C');
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.taskCount === 2 && j.rev === 2 ? j : null;
      }, 15000, 300);
      assert.equal(h.rev, 2);
      const ids = JSON.parse(await waitFor(async () => {
        const v = await cardIds();
        const arr = v ? JSON.parse(v) : [];
        return arr.length === 2 && arr.includes('a') && arr.includes('c') && !arr.includes('b') ? v : null;
      }, 12000, 300));
      const txt = await bodyText();
      assert.ok(ids.includes('a') && ids.includes('c'));
      assert.ok(txt.includes('链路任务A-已更新为更长标题') && txt.includes('链路任务C'));
      assert.ok(!txt.includes('链路任务B'));
    });

    await test('手机端更新后云端版本保持 rev=2，没有反复全量写入', async () => {
      await sleep(4500);
      const h = await (await fetch(cloudBase + '/api/v1/health')).json();
      assert.equal(h.rev, 2);
      assert.equal(h.taskCount, 2);
    });

    await test('电脑端继续删除任务 → 手机端卡片消失且云端 rev=3', async () => {
      fs.unlinkSync(path.join(tasksDir, 'c.json'));
      const h = await waitFor(async () => {
        const j = await (await fetch(cloudBase + '/api/v1/health')).json();
        return j.taskCount === 1 && j.rev === 3 ? j : null;
      }, 15000, 300);
      assert.equal(h.rev, 3);
      await waitFor(async () => {
        const v = await cardIds();
        return v === JSON.stringify(['a']);
      }, 10000, 300);
      const txt = await bodyText();
      assert.ok(txt.includes('链路任务A-已更新为更长标题') && !txt.includes('链路任务C'));
    });
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    if (chrome) chrome.kill();
    if (monitorProc) monitorProc.kill();
    cloudProc.kill();
    authServer.close();
    await sleep(300);
    try { fs.rmSync(cloudDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(monitorDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
  console.log(`\nfull-chain-test: 全部通过（${passed} 项）`);
}
main().catch((e) => { console.error('\nfull-chain-test 失败：', e); process.exit(1); });