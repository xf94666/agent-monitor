#!/usr/bin/env node
// 豆包工作 Hooks 活动上报脚本。
// 仅把白名单字段轻量 POST 到本机 monitor；任何错误静默退出 0，stdout 保持为空。
// 不转发 prompt / tool_input / tool_response / last_assistant_message / tokens 等隐私字段。

import http from 'node:http';

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const DEBUG = process.env.AGENT_MONITOR_HOOK_DEBUG === '1';

const STRING_LIMITS = {
  session_id: 200,
  turn_id: 100,
  agent_id: 100,
  agent_type: 64,
  cwd: 512,
  tool_name: 120,
  model: 64,
  permission_mode: 32,
  runtime_type: 16,
};

const NUMBER_FIELDS = ['started_at', 'ended_at'];

function dbg(msg) {
  if (DEBUG) process.stderr.write(`[report-activity] ${msg}\n`);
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
      // 超过上限后继续消耗流，避免上游管道阻塞；超出部分不落盘、不解析。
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
  if (typeof event !== 'string' || event.length === 0) return null;

  const body = { source: 'doubao-work', event };

  for (const [key, limit] of Object.entries(STRING_LIMITS)) {
    const value = data[key];
    if (value == null) continue;
    if (typeof value === 'string') {
      body[key] = truncate(value, limit);
    }
  }

  for (const key of NUMBER_FIELDS) {
    const value = data[key];
    if (typeof value === 'number' && Number.isFinite(value)) body[key] = value;
  }

  if (typeof body.session_id !== 'string' || body.session_id.length === 0) return null;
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
        path: '/api/hooks/doubao-work',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 1200,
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
      dbg('skip: invalid stdin or missing session_id/event');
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
