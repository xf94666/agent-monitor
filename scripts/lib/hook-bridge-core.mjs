#!/usr/bin/env node
// 通用 Hook 桥接核心：任何支持 Hooks 的第三方软件都可以用它把活动上报给本机 monitor。
// 事件与字段差异集中在 hooks/sources.mjs，本文件只做「读 stdin → 白名单过滤 → POST」。
//
// 设计约束（与旧 scripts/trae-hook.mjs 行为一致）：
// - Hook 往往同步阻塞执行，本模块必须毫秒级返回；任何错误/超时/连不上都静默 exit 0。
// - stdout 恒为空，只有 AGENT_MONITOR_HOOK_DEBUG=1 时向 stderr 写一行诊断。
// - 绝不转发 prompt / tool_input / tool_response / last_assistant_message / workspace_roots 等隐私字段。

import http from 'node:http';
import { getHookSource, resolveHookEvent } from '../../hooks/sources.mjs';

const MAX_STDIN_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 800;

// 转发字段白名单与长度上限；其余字段一律不读取。
const STRING_LIMITS = {
  session_id: 200,
  cwd: 512,
  tool_name: 120,
  task_id: 200,
};

function isDebug(opts) {
  if (opts && opts.debug !== undefined) return Boolean(opts.debug);
  return process.env.AGENT_MONITOR_HOOK_DEBUG === '1';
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

// 从 stdin 原始字节里提取要 POST 的 body；返回 null 表示静默跳过。
function extractBody(raw, sourceId, source) {
  let data;
  try {
    data = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

  const rawEvent = data.hook_event_name || data.event;
  const canonical = resolveHookEvent(source, rawEvent);
  if (!canonical) return null;
  // 该源没有声明这个标准事件（例如 Trae 的 SessionStart）时同样跳过，不发请求。
  if (!Object.prototype.hasOwnProperty.call(source.events, canonical)) return null;

  if (typeof data.session_id !== 'string' || data.session_id.length === 0) return null;

  const body = { source: sourceId, event: String(rawEvent) };

  for (const [key, limit] of Object.entries(STRING_LIMITS)) {
    const value = data[key];
    if (typeof value === 'string' && value.length > 0) body[key] = truncate(value, limit);
  }

  // cwd 缺失时按源的声明回退到 workspace_roots[0]（只取字符串值，不回传数组本身）。
  if (!body.cwd && source.workspaceRootsFallback && Array.isArray(data.workspace_roots)) {
    const first = data.workspace_roots.find((v) => typeof v === 'string' && v.length > 0);
    if (first) body.cwd = truncate(first, STRING_LIMITS.cwd);
  }

  return body;
}

function post(sourceId, body) {
  return new Promise((resolve) => {
    const port = Number(process.env.AGENT_MONITOR_PORT) || 18741;
    const payload = JSON.stringify(body);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `/api/hooks/${sourceId}`,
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

// 桥接入口：sourceId 必须来自 hooks/sources.mjs；未知源直接静默退出。
export async function runHookBridge(sourceId, opts = {}) {
  const debug = isDebug(opts);
  const dbg = (msg) => {
    if (debug) process.stderr.write(`[hook-bridge] ${msg}\n`);
  };
  try {
    const id = String(sourceId == null ? '' : sourceId).trim();
    const source = getHookSource(id);
    if (!source) {
      dbg(`skip: unknown source "${id}"`);
      return;
    }
    const raw = await collectStdin();
    const body = extractBody(raw, id, source);
    if (!body) {
      dbg(`skip: invalid stdin, unmapped event or missing session_id (source=${id})`);
      return;
    }
    await post(id, body);
    dbg(`sent ${body.event} → /api/hooks/${id}`);
  } catch (err) {
    dbg(`error: ${err && err.message}`);
  } finally {
    process.exit(0);
  }
}
