#!/usr/bin/env node
// launcher-feedback.ps1 真实行为测试：起临时 stub /api/health 与 /api/focus-window，
// 经 powershell.exe 实际调用反馈脚本，断言真实输出的状态与文案；不做静态匹配/占位断言。
// 运行：node tests/launcher-feedback-test.mjs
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
const PS1 = path.join(ROOT, 'launcher-feedback.ps1');
const NODE_DEFAULT = 'C:\\Users\\lenovo\\.workbuddy\\binaries\\node\\versions\\22.22.2-6\\node.exe';
const NODE = fs.existsSync(NODE_DEFAULT) ? NODE_DEFAULT : process.execPath;
const POWERSHELL = process.env.POWERSHELL || 'powershell.exe';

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

function makeStub({ app = 'agent-progress-monitor', focused = true } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, app, pid: 4321, port: 0 }));
    } else if (req.url === '/api/focus-window') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, focused }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function runPs(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      POWERSHELL,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, ...args],
      { windowsHide: true }
    );
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      let json = null;
      const lines = out.trim().split(/\r?\n/).filter(Boolean);
      for (const line of lines.reverse()) {
        try { json = JSON.parse(line); break; } catch { /* keep looking */ }
      }
      resolve({ code, out, err, json });
    });
  });
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-fb-'));
const stubServer = path.join(tmpDir, 'stub-server.mjs');
fs.writeFileSync(stubServer, [
  "import http from 'node:http';",
  "const port = Number(process.env.QB_MONITOR_PORT || 18741);",
  "http.createServer((req, res) => {",
  "  if (req.url === '/api/health') {",
  "    res.writeHead(200, { 'Content-Type': 'application/json' });",
  "    res.end(JSON.stringify({ ok: true, app: 'agent-progress-monitor', pid: process.pid, port }));",
  "  } else { res.writeHead(404); res.end(); }",
  "}).listen(port, '127.0.0.1');",
  ''
].join('\n'));
const exitScript = path.join(tmpDir, 'exit-now.mjs');
fs.writeFileSync(exitScript, 'process.exit(0);\n');
const argvScript = path.join(tmpDir, 'argv-server.mjs');
fs.writeFileSync(argvScript, [
  "import fs from 'node:fs';",
  "import http from 'node:http';",
  "const port = Number(process.env.QB_MONITOR_PORT || 18741);",
  "if (process.env.ARGV_OUT) fs.writeFileSync(process.env.ARGV_OUT, JSON.stringify(process.argv.slice(2)));",
  "http.createServer((req, res) => {",
  "  if (req.url === '/api/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, app: 'agent-progress-monitor', pid: process.pid, port })); }",
  "  else { res.writeHead(404); res.end(); }",
  "}).listen(port, '127.0.0.1');",
  ''
].join('\n'));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log('  ✓ ' + name);
}

const stubs = [];
async function main() {
  // 1. service：健康接口命中本应用 → 已在运行，回传 PID/端口。
  await test('service 已运行 → RUNNING（已在运行，含 PID/端口）', async () => {
    const stub = await makeStub({ app: 'agent-progress-monitor', focused: true });
    stubs.push(stub);
    const r = await runPs(['-Mode', 'service', '-Port', String(stub.port), '-NoPopup', '-EmitResult']);
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'RUNNING');
    assert.match(r.json.message, /已在运行/);
    assert.equal(r.json.pid, 4321);
    assert.equal(r.json.port, stub.port);
  });

  // 2. service：app 不匹配视为未运行，子进程立即退出 → 启动失败（退出码 2）。
  await test('service app 不匹配 + 子进程退出 → FAILED（启动失败，退出码 2）', async () => {
    const stub = await makeStub({ app: 'other-app' });
    stubs.push(stub);
    const r = await runPs([
      '-Mode', 'service', '-Port', String(stub.port),
      '-NodeExe', NODE, '-MonitorScript', exitScript,
      '-TimeoutSec', '2', '-NoPopup', '-EmitResult'
    ]);
    assert.equal(r.code, 2);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'FAILED');
    assert.match(r.json.message, /^任务进度监控程序\s*启动失败：/);
  });

  // 3. service：真实拉起子进程 stub，健康轮询通过 → 已启动；结束后清理子进程。
  await test('service 未运行 → STARTED（真实拉起子进程并通过健康轮询）', async () => {
    const port = await freePort();
    const r = await runPs([
      '-Mode', 'service', '-Port', String(port),
      '-NodeExe', NODE, '-MonitorScript', stubServer,
      '-TimeoutSec', '5', '-NoPopup', '-EmitResult'
    ]);
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'STARTED');
    assert.match(r.json.message, /已启动/);
    assert.equal(r.json.port, port);
    const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((x) => x.json()).catch(() => null);
    if (h && h.pid) { try { process.kill(h.pid); } catch { /* already gone */ } }
  });

  // 4. service：子进程立刻退出 → 启动失败。
  await test('service 子进程立即退出 → FAILED', async () => {
    const port = await freePort();
    const r = await runPs([
      '-Mode', 'service', '-Port', String(port),
      '-NodeExe', NODE, '-MonitorScript', exitScript,
      '-TimeoutSec', '2', '-NoPopup', '-EmitResult'
    ]);
    assert.equal(r.code, 2);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'FAILED');
    assert.match(r.json.message, /启动失败/);
  });

  // 5. page：服务已在运行且聚焦成功 → 已切换到页面。
  await test('page 已在运行且聚焦成功 → SWITCHED（已切换到页面）', async () => {
    const stub = await makeStub({ app: 'agent-progress-monitor', focused: true });
    stubs.push(stub);
    const r = await runPs(['-Mode', 'page', '-Port', String(stub.port), '-NoPopup', '-NoBrowser', '-EmitResult']);
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'SWITCHED');
    assert.match(r.json.message, /已切换到任务进度监控程序\s*页面/);
  });

  // 6. page：服务已在运行但聚焦失败 → 已打开页面（测试下跳过真实浏览器）。
  await test('page 聚焦失败 → OPENED（已打开页面）', async () => {
    const stub = await makeStub({ app: 'agent-progress-monitor', focused: false });
    stubs.push(stub);
    const r = await runPs(['-Mode', 'page', '-Port', String(stub.port), '-NoPopup', '-NoBrowser', '-EmitResult']);
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'OPENED');
    assert.match(r.json.message, /已打开任务进度监控程序\s*页面/);
  });

  // 7. page：服务未运行 → 拉起服务时带 --open 并由 monitor 自己打开页面。
  await test('page 服务未运行 → OPENED 且拉起子进程带 --open', async () => {
    const port = await freePort();
    const argvOut = path.join(tmpDir, 'argv-out.json');
    try { fs.unlinkSync(argvOut); } catch { /* none */ }
    process.env.ARGV_OUT = argvOut;
    const r = await runPs([
      '-Mode', 'page', '-Port', String(port),
      '-NodeExe', NODE, '-MonitorScript', argvScript,
      '-TimeoutSec', '5', '-NoPopup', '-NoBrowser', '-EmitResult'
    ]);
    delete process.env.ARGV_OUT;
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'OPENED');
    assert.match(r.json.message, /已打开任务进度监控程序\s*页面/);
    const argv = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
    assert.ok(argv.includes('--open'), 'page 启动的子进程参数包含 --open：' + JSON.stringify(argv));
    const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((x) => x.json()).catch(() => null);
    if (h && h.pid) { try { process.kill(h.pid); } catch { /* already gone */ } }
  });

  // 8. 默认参数（不传 -NodeExe / -Root）：能自动定位 node 并拉起服务。
  await test('默认参数自动定位 node 与仓库目录 → STARTED', async () => {
    const port = await freePort();
    const r = await runPs([
      '-Mode', 'service', '-Port', String(port), '-MonitorScript', stubServer,
      '-TimeoutSec', '5', '-NoPopup', '-EmitResult'
    ]);
    assert.equal(r.code, 0, 'exit 0；stderr=' + r.err);
    assert.ok(r.json, '输出包含 JSON 结果');
    assert.equal(r.json.status, 'STARTED');
    const h = await fetch(`http://127.0.0.1:${port}/api/health`).then((x) => x.json()).catch(() => null);
    if (h && h.pid) { try { process.kill(h.pid); } catch { /* already gone */ } }
  });

  console.log(`\n通过 ${passed} 个用例`);
}

main()
  .then(() => {
    for (const s of stubs) { try { s.server.close(); } catch { /* noop */ } }
    console.log('PASS');
    process.exit(0);
  })
  .catch((e) => {
    for (const s of stubs) { try { s.server.close(); } catch { /* noop */ } }
    console.error('FAIL：' + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
