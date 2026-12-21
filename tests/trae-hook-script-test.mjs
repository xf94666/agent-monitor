#!/usr/bin/env node
// scripts/trae-hook.mjs 行为测试：起本地 stub HTTP server 作为 monitor，真实 spawn 上报脚本并喂真实 stdin JSON。
// 覆盖：请求路径、白名单字段、隐私字段不外泄、workspace_roots 回退、未知事件跳过、非法 stdin 跳过、monitor 未运行快速退出。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'trae-hook.mjs');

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

const HOOK_ENV = (port) => {
  const env = { ...process.env, AGENT_MONITOR_PORT: String(port) };
  delete env.AGENT_MONITOR_HOOK_DEBUG;
  return env;
};

function runHook(payload, port, extraEnv = {}) {
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const started = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT], {
    env: { ...HOOK_ENV(port), ...extraEnv },
    input,
    encoding: 'utf8',
    timeout: 15000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', ms: Date.now() - started };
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
  // 先占一个端口再释放，得到一个大概率无人监听的端口
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const ALLOWED_KEYS = new Set(['source', 'event', 'session_id', 'cwd', 'tool_name']);

async function main() {
  if (!fs.existsSync(SCRIPT)) {
    console.error(`缺少脚本：${SCRIPT}`);
    process.exit(1);
  }

  const stub = await startStub();
  try {
    // ── 用例 1：UserPromptSubmit 正常转发，只发白名单字段 ──
    const payload1 = {
      session_id: 'sess-trae-1',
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
    const r1 = runHook(payload1, stub.port);
    check('用例1：退出码 0', r1.status === 0, `status=${r1.status} stderr=${r1.stderr}`);
    check('用例1：stdout 为空', r1.stdout === '', JSON.stringify(r1.stdout));
    const got1 = (await waitForRequests(stub, 1)) ? stub.received[0] : null;
    check('用例1：收到 1 个请求', !!got1 && stub.received.length === 1, `count=${stub.received.length}`);
    check('用例1：请求方法 POST 且路径为 /api/hooks/trae', !!got1 && got1.method === 'POST' && got1.url === '/api/hooks/trae', got1 && `${got1.method} ${got1.url}`);
    check('用例1：Content-Type 为 application/json', !!got1 && String(got1.headers['content-type']).includes('application/json'), got1 && got1.headers['content-type']);
    let body1 = {};
    try { body1 = JSON.parse(got1 ? got1.body : '{}'); } catch {}
    check('用例1：source 为 trae', body1.source === 'trae', JSON.stringify(body1));
    check('用例1：event 来自 hook_event_name', body1.event === 'UserPromptSubmit', JSON.stringify(body1));
    check('用例1：保留 session_id / cwd', body1.session_id === 'sess-trae-1' && body1.cwd === 'D:\\Code\\Project\\vibe\\agent-monitor', JSON.stringify(body1));
    const extraKeys = Object.keys(body1).filter((k) => !ALLOWED_KEYS.has(k));
    check('用例1：payload 只含白名单键', extraKeys.length === 0, JSON.stringify(extraKeys));
    const raw1 = got1 ? got1.body : '';
    check(
      '用例1：不含任何隐私内容',
      !/SECRET_PROMPT|SECRET_INPUT|SECRET_RESPONSE|SECRET_LAST_MESSAGE|toolu_1|transcript\.jsonl/.test(raw1),
      raw1,
    );

    // ── 用例 2：PreToolUse 带 tool_name，只转发 tool_name ──
    const r2 = runHook(
      {
        session_id: 'sess-trae-2',
        cwd: 'D:\\Code\\Project\\vibe\\agent-monitor',
        hook_event_name: 'PreToolUse',
        tool_use_id: 'toolu_2',
        tool_name: 'read_file',
        llm_tool_name: 'Read',
        tool_input: { path: 'SECRET_INPUT' },
      },
      stub.port,
    );
    check('用例2：退出码 0 且 stdout 为空', r2.status === 0 && r2.stdout === '', `status=${r2.status} stdout=${r2.stdout}`);
    const got2 = (await waitForRequests(stub, 2)) ? stub.received[1] : null;
    let body2 = {};
    try { body2 = JSON.parse(got2 ? got2.body : '{}'); } catch {}
    check('用例2：event/tool_name 转发正确', body2.event === 'PreToolUse' && body2.tool_name === 'read_file', JSON.stringify(body2));
    check('用例2：不含 tool_input 内容', !(got2 ? got2.body : '').includes('SECRET_INPUT'), got2 && got2.body);

    // ── 用例 3：cwd 缺失时回退 workspace_roots[0] ──
    const r3 = runHook(
      {
        session_id: 'sess-trae-3',
        hook_event_name: 'PostToolUse',
        workspace_roots: ['D:\\Code\\Project\\vibe\\agent-monitor', 'D:\\other'],
        tool_name: 'read_file',
        tool_response: 'SECRET_RESPONSE',
      },
      stub.port,
    );
    check('用例3：退出码 0 且 stdout 为空', r3.status === 0 && r3.stdout === '', `status=${r3.status} stdout=${r3.stdout}`);
    const got3 = (await waitForRequests(stub, 3)) ? stub.received[2] : null;
    let body3 = {};
    try { body3 = JSON.parse(got3 ? got3.body : '{}'); } catch {}
    check('用例3：cwd 回退为 workspace_roots[0]', body3.cwd === 'D:\\Code\\Project\\vibe\\agent-monitor', JSON.stringify(body3));
    check('用例3：不转发 workspace_roots 数组本身', !Object.hasOwn(body3, 'workspace_roots'), JSON.stringify(body3));

    // ── 用例 4：Stop 事件转发 ──
    const r4 = runHook({ session_id: 'sess-trae-4', cwd: 'D:\\x', hook_event_name: 'Stop', last_assistant_message: 'SECRET_LAST' }, stub.port);
    check('用例4：Stop 退出码 0', r4.status === 0 && r4.stdout === '', `status=${r4.status}`);
    const got4 = (await waitForRequests(stub, 4)) ? stub.received[3] : null;
    let body4 = {};
    try { body4 = JSON.parse(got4 ? got4.body : '{}'); } catch {}
    check('用例4：Stop 事件到达且不含消息正文', body4.event === 'Stop' && !(got4 ? got4.body : '').includes('SECRET_LAST'), JSON.stringify(body4));

    // ── 用例 5：未知事件不请求 ──
    const before5 = stub.received.length;
    const r5a = runHook({ session_id: 'sess-trae-5', cwd: 'D:\\x', hook_event_name: 'SessionStart', prompt: 'SECRET_PROMPT' }, stub.port);
    const r5b = runHook({ session_id: 'sess-trae-5', cwd: 'D:\\x', hook_event_name: 'Notification', message: 'hi' }, stub.port);
    const r5c = runHook({ session_id: 'sess-trae-5', cwd: 'D:\\x', hook_event_name: 'PostCompact' }, stub.port);
    for (const [label, r] of [['SessionStart', r5a], ['Notification', r5b], ['PostCompact', r5c]]) {
      check(`用例5：${label} 退出 0 且 stdout 为空`, r.status === 0 && r.stdout === '', `status=${r.status} stdout=${r.stdout}`);
    }
    await new Promise((r) => setTimeout(r, 300));
    check('用例5：未知事件不发请求', stub.received.length === before5, `count=${stub.received.length} before=${before5}`);

    // ── 用例 6：非法 stdin 不请求 ──
    const before6 = stub.received.length;
    const r6a = runHook('', stub.port);
    const r6b = runHook('not-json{', stub.port);
    const r6c = runHook({ cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit', prompt: 'x' }, stub.port); // 缺 session_id
    const r6d = runHook({ session_id: 'sess-trae-6', cwd: 'D:\\x' }, stub.port); // 缺 hook_event_name
    const r6e = runHook('[]', stub.port);
    for (const [label, r] of [['空 stdin', r6a], ['坏 JSON', r6b], ['缺 session_id', r6c], ['缺 hook_event_name', r6d], ['数组 JSON', r6e]]) {
      check(`用例6：${label} 退出 0 且 stdout 为空`, r.status === 0 && r.stdout === '', `status=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
    }
    await new Promise((r) => setTimeout(r, 300));
    check('用例6：非法 stdin 不发请求', stub.received.length === before6, `count=${stub.received.length} before=${before6}`);
  } finally {
    await stopStub(stub);
  }

  // ── 用例 7：monitor 未运行 → 3 秒内退出 0、stdout 为空 ──
  const deadPort = await freePort();
  const r7 = runHook({ session_id: 'sess-trae-7', cwd: 'D:\\x', hook_event_name: 'UserPromptSubmit', prompt: 'SECRET_PROMPT' }, deadPort);
  check('用例7：monitor 未运行仍退出码 0', r7.status === 0, `status=${r7.status} stderr=${r7.stderr}`);
  check('用例7：stdout 为空', r7.stdout === '', JSON.stringify(r7.stdout));
  check('用例7：3 秒内退出', r7.ms < 3000, `${r7.ms}ms`);

  // ── 用例 8：调试开关只写 stderr 一行，stdout 仍为空 ──
  const deadPort2 = await freePort();
  const r8 = runHook({ session_id: '', hook_event_name: 'UserPromptSubmit' }, deadPort2, { AGENT_MONITOR_HOOK_DEBUG: '1' });
  check('用例8：调试模式下 stdout 仍为空且退出 0', r8.status === 0 && r8.stdout === '', `status=${r8.status} stdout=${r8.stdout}`);
  check('用例8：调试模式下 stderr 有诊断输出', r8.stderr.trim().length > 0, JSON.stringify(r8.stderr));

  console.log(`\nTrae Hook 脚本测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error('测试异常：' + ((e && e.stack) || e));
  process.exit(1);
});
