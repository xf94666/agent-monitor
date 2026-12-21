#!/usr/bin/env node
// scripts/hook-bridge.mjs / scripts/trae-hook.mjs 行为测试：
// 起本地 stub HTTP server 当 monitor，真实 spawn 桥接脚本并喂真实 stdin JSON。
// 覆盖：--source 路由、白名单字段、隐私字段不外泄、标准事件直传、未映射事件跳过、
//       未知 source 跳过、monitor 未运行快速退出、旧 trae-hook.mjs 薄壳兼容。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'scripts', 'hook-bridge.mjs');
const TRAE_HOOK = path.join(ROOT, 'scripts', 'trae-hook.mjs');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

// stub monitor：记录收到的请求，回 200 {"ok":true}
function startStub() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, received, port: server.address().port }));
  });
}
function stopStub(stub) {
  return new Promise((resolve) => {
    try { stub.server.closeAllConnections?.(); } catch {}
    stub.server.close(() => resolve());
  });
}

function hookEnv(port) {
  const env = { ...process.env, AGENT_MONITOR_PORT: String(port) };
  delete env.AGENT_MONITOR_HOOK_DEBUG;
  return env;
}

function runScript(script, args, payload, port, extraEnv = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const started = Date.now();
  const r = spawnSync(process.execPath, [script, ...args], {
    env: { ...hookEnv(port), ...extraEnv },
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - started };
}

function runBridge(sourceId, payload, port, extraEnv = {}) {
  return runScript(BRIDGE, ['--source', sourceId], payload, port, extraEnv);
}

// 等待 stub 收到请求（脚本退出后请求已在 server 侧处理完，但保险起见做短轮询）
async function waitForRequests(stub, expected, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (stub.received.length >= expected) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const ALLOWED_KEYS = new Set(['source', 'event', 'session_id', 'cwd', 'tool_name', 'task_id']);
const SENSITIVE_KEYS = ['prompt', 'tool_input', 'tool_response', 'last_assistant_message', 'workspace_roots', 'transcript_path'];

function parseBody(got) {
  if (!got) return {};
  try {
    return JSON.parse(got.body);
  } catch {
    return {};
  }
}

async function main() {
  for (const [label, file] of [['hook-bridge.mjs', BRIDGE], ['trae-hook.mjs', TRAE_HOOK]]) {
    if (!fs.existsSync(file)) {
      console.error(`缺少脚本：${file}`);
      process.exit(1);
      return;
    }
    check(`脚本存在：${label}`, true);
  }

  const stub = await startStub();
  try {
    // ── 用例 1：原始事件名 UserPromptSubmit → /api/hooks/trae，只发白名单字段 ──
    const payload1 = {
      session_id: 'sess-bridge-1',
      cwd: 'D:\\Code\\Project\\vibe\\agent-monitor',
      hook_event_name: 'UserPromptSubmit',
      workspace_roots: ['D:\\Code\\Project\\vibe\\agent-monitor'],
      prompt: 'SECRET_PROMPT',
      tool_input: { command: 'SECRET_INPUT' },
      tool_response: 'SECRET_RESPONSE',
      last_assistant_message: 'SECRET_LAST_MESSAGE',
      tool_use_id: 'toolu_1',
      llm_tool_name: 'Read',
      transcript_path: 'C:\\secret\\transcript.jsonl',
    };
    const r1 = runBridge('trae', payload1, stub.port);
    check('用例1：退出码 0', r1.status === 0, `status=${r1.status} stderr=${r1.stderr}`);
    check('用例1：stdout 为空', r1.stdout === '', JSON.stringify(r1.stdout));
    check('用例1：stderr 无输出', r1.stderr === '', JSON.stringify(r1.stderr));
    const got1 = (await waitForRequests(stub, 1)) ? stub.received[0] : null;
    check('用例1：收到 1 个请求', !!got1 && stub.received.length === 1, `count=${stub.received.length}`);
    check('用例1：POST /api/hooks/trae', !!got1 && got1.method === 'POST' && got1.url === '/api/hooks/trae', got1 && `${got1.method} ${got1.url}`);
    check('用例1：Content-Type 为 application/json', !!got1 && String(got1.headers['content-type']).includes('application/json'), got1 && got1.headers['content-type']);
    const body1 = parseBody(got1);
    check('用例1：source 为 trae', body1.source === 'trae', JSON.stringify(body1));
    check('用例1：event 保留原始事件名', body1.event === 'UserPromptSubmit', JSON.stringify(body1));
    check('用例1：保留 session_id / cwd', body1.session_id === 'sess-bridge-1' && body1.cwd === 'D:\\Code\\Project\\vibe\\agent-monitor', JSON.stringify(body1));
    check('用例1：payload 只含白名单键', Object.keys(body1).every((k) => ALLOWED_KEYS.has(k)), JSON.stringify(Object.keys(body1)));
    const raw1 = got1 ? got1.body : '';
    check(
      '用例1：不含任何隐私内容',
      !/SECRET_PROMPT|SECRET_INPUT|SECRET_RESPONSE|SECRET_LAST_MESSAGE|toolu_1|transcript\.jsonl/.test(raw1),
      raw1,
    );
    check('用例1：隐私字段名不出现在 payload 里', SENSITIVE_KEYS.every((k) => !Object.hasOwn(body1, k)), JSON.stringify(Object.keys(body1)));

    // ── 用例 2：标准事件名 tool_start 直传 ──
    const r2 = runBridge('trae', { session_id: 'sess-bridge-2', cwd: 'D:\\x', event: 'tool_start', tool_name: 'read_file', tool_input: { path: 'SECRET_INPUT' } }, stub.port);
    check('用例2：退出码 0 且 stdout 为空', r2.status === 0 && r2.stdout === '', `status=${r2.status} stdout=${r2.stdout}`);
    await waitForRequests(stub, 2);
    const got2 = stub.received[1];
    const body2 = parseBody(got2);
    check('用例2：标准事件 tool_start 也被转发', body2.event === 'tool_start' && body2.source === 'trae', JSON.stringify(body2));
    check('用例2：tool_name 正常转发且丢弃 tool_input', body2.tool_name === 'read_file' && !(got2 ? got2.body : '').includes('SECRET_INPUT'), got2 && got2.body);

    // ── 用例 3：cwd 缺失时回退 workspace_roots[0] ──
    const r3 = runBridge('trae', { session_id: 'sess-bridge-3', hook_event_name: 'PreToolUse', workspace_roots: ['D:\\root-first', 'D:\\other'], tool_name: 'bash' }, stub.port);
    check('用例3：退出码 0 且 stdout 为空', r3.status === 0 && r3.stdout === '', `status=${r3.status} stdout=${r3.stdout}`);
    await waitForRequests(stub, 3);
    const body3 = parseBody(stub.received[2]);
    check('用例3：cwd 回退为 workspace_roots[0]', body3.cwd === 'D:\\root-first', JSON.stringify(body3));
    check('用例3：不转发 workspace_roots 数组本身', !Object.hasOwn(body3, 'workspace_roots'), JSON.stringify(Object.keys(body3)));

    // ── 用例 4：task_id 可选转发 ──
    const r4 = runBridge('trae', { session_id: 'sess-bridge-4', cwd: 'D:\\x', hook_event_name: 'Stop', task_id: 't-123' }, stub.port);
    check('用例4：退出码 0 且 stdout 为空', r4.status === 0 && r4.stdout === '', `status=${r4.status} stdout=${r4.stdout}`);
    await waitForRequests(stub, 4);
    const body4 = parseBody(stub.received[3]);
    check('用例4：task_id 转发', body4.task_id === 't-123' && body4.event === 'Stop', JSON.stringify(body4));

    // ── 用例 5：未映射事件（SessionStart / 未知）不发请求 ──
    const before5 = stub.received.length;
    const r5a = runBridge('trae', { session_id: 'sess-bridge-5', cwd: 'D:\\x', hook_event_name: 'SessionStart', prompt: 'SECRET_PROMPT' }, stub.port);
    const r5b = runBridge('trae', { session_id: 'sess-bridge-5', cwd: 'D:\\x', hook_event_name: 'Notification', message: 'hi' }, stub.port);
    const r5c = runBridge('trae', { session_id: 'sess-bridge-5', cwd: 'D:\\x', hook_event_name: 'PostCompact' }, stub.port);
    for (const [label, r] of [['SessionStart', r5a], ['Notification', r5b], ['PostCompact', r5c]]) {
      check(`用例5：${label} 退出 0 且 stdout 为空`, r.status === 0 && r.stdout === '', `status=${r.status} stdout=${r.stdout}`);
    }
    await new Promise((r) => setTimeout(r, 300));
    check('用例5：未映射事件不发请求', stub.received.length === before5, `count=${stub.received.length} before=${before5}`);

    // ── 用例 6：非法 stdin 不请求 ──
    const before6 = stub.received.length;
    const r6a = runBridge('trae', '', stub.port);
    const r6b = runBridge('trae', 'not-json{', stub.port);
    const r6c = runBridge('trae', { cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit', prompt: 'x' }, stub.port); // 缺 session_id
    const r6d = runBridge('trae', { session_id: 'sess-bridge-6', cwd: 'D:\\x' }, stub.port); // 缺事件
    const r6e = runBridge('trae', '[]', stub.port);
    for (const [label, r] of [['空 stdin', r6a], ['坏 JSON', r6b], ['缺 session_id', r6c], ['缺事件', r6d], ['数组 JSON', r6e]]) {
      check(`用例6：${label} 退出 0 且 stdout 为空`, r.status === 0 && r.stdout === '', `status=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    }
    await new Promise((r) => setTimeout(r, 300));
    check('用例6：非法 stdin 不发请求', stub.received.length === before6, `count=${stub.received.length} before=${before6}`);

    // ── 用例 7：未知 source / 缺 --source 不发请求 ──
    const before7 = stub.received.length;
    const r7a = runBridge('unknown-app', { session_id: 'sess-bridge-7', cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit' }, stub.port);
    const r7b = runScript(BRIDGE, [], { session_id: 'sess-bridge-7', cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit' }, stub.port);
    check('用例7：未知 source 退出 0 且 stdout 为空', r7a.status === 0 && r7a.stdout === '', `status=${r7a.status} stdout=${r7a.stdout}`);
    check('用例7：缺 --source 退出 0 且 stdout 为空', r7b.status === 0 && r7b.stdout === '', `status=${r7b.status} stdout=${r7b.stdout}`);
    await new Promise((r) => setTimeout(r, 300));
    check('用例7：未知 source 不发请求', stub.received.length === before7, `count=${stub.received.length} before=${before7}`);

    // ── 用例 8：旧 trae-hook.mjs 薄壳仍 POST /api/hooks/trae ──
    const before8 = stub.received.length;
    const r8 = runScript(TRAE_HOOK, [], { session_id: 'sess-shell-1', cwd: 'D:\\x', hook_event_name: 'PreToolUse', tool_name: 'read_file', prompt: 'SECRET_PROMPT' }, stub.port);
    check('用例8：薄壳退出 0 且 stdout 为空', r8.status === 0 && r8.stdout === '', `status=${r8.status} stdout=${r8.stdout}`);
    await waitForRequests(stub, before8 + 1);
    const got8 = stub.received[stub.received.length - 1];
    const body8 = parseBody(got8);
    check('用例8：薄壳仍 POST /api/hooks/trae', got8 && got8.method === 'POST' && got8.url === '/api/hooks/trae', got8 && `${got8.method} ${got8.url}`);
    check('用例8：薄壳 payload 只有白名单且 source 为 trae', body8.source === 'trae' && body8.event === 'PreToolUse' && Object.keys(body8).every((k) => ALLOWED_KEYS.has(k)), JSON.stringify(body8));
    check('用例8：薄壳不泄露 prompt', !(got8 ? got8.body : '').includes('SECRET_PROMPT'), got8 && got8.body);
  } finally {
    await stopStub(stub);
  }

  // ── 用例 9：monitor 未运行 → 3 秒内退出 0、stdout 为空 ──
  const deadPort = await freePort();
  const r9 = runBridge('trae', { session_id: 'sess-bridge-9', cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit' }, deadPort);
  check('用例9：monitor 未运行仍退出码 0', r9.status === 0, `status=${r9.status} stderr=${r9.stderr}`);
  check('用例9：stdout 为空', r9.stdout === '', JSON.stringify(r9.stdout));
  check('用例9：3 秒内退出', r9.ms < 3000, `${r9.ms}ms`);

  // ── 用例 10：DEBUG 只写 stderr，stdout 仍为空 ──
  const r10 = runBridge('trae', { session_id: '', hook_event_name: 'UserPromptSubmit' }, deadPort, { AGENT_MONITOR_HOOK_DEBUG: '1' });
  check('用例10：调试模式下 stdout 仍为空且退出 0', r10.status === 0 && r10.stdout === '', `status=${r10.status} stdout=${r10.stdout}`);
  check('用例10：调试模式下 stderr 有诊断输出', r10.stderr.trim().length > 0, JSON.stringify(r10.stderr));

  console.log(`\nHook 桥接测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常：' + ((e && e.stack) || e));
  process.exit(1);
});
