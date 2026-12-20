#!/usr/bin/env node
// Trae CN Hooks 活动上报脚本。
// Trae 的 Hook 是同步阻塞执行的（配置里没有 async 字段），所以本脚本必须极快：
// 只把白名单字段轻量 POST 到本机 monitor，任何错误/超时都静默 exit 0，stdout 始终为空。
// 绝对不转发 prompt / tool_input / tool_response / last_assistant_message / workspace_roots 等隐私字段。

import http from 'node:http';

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 800;
const DEBUG = process.env.AGENT_MONITOR_HOOK_DEBUG === '1';

// Trae 事件白名单：其他事件（SessionStart / Notification / PostCompact 等）静默跳过，不发请求。
const EVENT_WHITELIST = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);

// 转发字段白名单与长度上限。
const STRING_LIMITS = {
  session_id: 200,
  cwd: 512,
  tool_name: 120,
};

function dbg(msg) {
  if (DEBUG) process.stderr.write(`[trae-hook] ${msg}\n`);
}

function truncate(value, limit) {
  const s = String(value);
  return s.length > limit ? s.slice(0, limit) : s;
}

function collectStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      resolve(Buffer.concat(chunks));
    };
    process.stdin.on('data', (chunk) => {
      if (finished) return;
      size += chunk.length;
      // 超过上限后继续消耗流避免上游管道阻塞；超出部分不解析。
      if (size <= MAX_STDIN_BYTES) chunks.push(chunk);
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
  });
}

function extractBody(raw) {
  let data;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const event = data.hook_event_name;
  if (typeof event !== 'string' || !EVENT_WHITELIST.has(event)) return null;

  if (typeof data.session_id !== 'string' || data.session_id.length === 0) return null;

  const body = { source: 'trae', event };

  for (const [key, limit] of Object.entries(STRING_LIMITS)) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) body[key] = truncate(value, limit);
  }

  // cwd 缺失时回退到 workspace_roots[0]（只取字符串值，不回传数组本身）。
  if (!body.cwd && Array.isArray(data.workspace_roots)) {
    const first = data.workspace_roots.find((v) => typeof v === 'string' && v.length > 0);
    if (first) body.cwd = truncate(first, STRING_LIMITS.cwd);
  }

  return body;
}

function post(body) {
  return new Promise((resolve) => {
    const port = Number(process.env.AGENT_MONITOR_PORT) || 18741;
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/hooks/trae',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
        res.on('error', resolve);
      },
    );
    req.on('error', () => resolve());
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.write(payload);
    req.end();
  });
}

async function main() {
  try {
    const raw = await collectStdin();
    const body = extractBody(raw);
    if (!body) {
      dbg('skip: invalid stdin, unknown event or missing session_id');
      return;
    }
    await post(body);
  } catch (err) {
    dbg(`error: ${err && err.message}`);
  } finally {
    process.exit(0);
  }
}

main();
