#!/usr/bin/env node
// 豆包工作个人插件 Hooks 配置与上报脚本行为测试。
// 覆盖：hooks.json 结构/白名单/脚本路径、plugin.json 与 project.json 合法性、
// 真实 stdin 上报（隐私字段不转发、截断、可达/不可达/非法 stdin 容错）、脚本语法检查。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_DIR = path.join(ROOT, 'doubao-work-plugin');
const PLUGIN_JSON = path.join(PLUGIN_DIR, 'plugin.json');
const PROJECT_JSON = path.join(PLUGIN_DIR, 'project.json');
const HOOKS_JSON = path.join(PLUGIN_DIR, 'com.doubao', 'hooks', 'hooks.json');
const SCRIPT = path.join(PLUGIN_DIR, 'com.doubao', 'hooks', 'scripts', 'report-activity.mjs');

const ALLOWED_KEYS = new Set([
  'source', 'event', 'session_id', 'turn_id', 'agent_id', 'agent_type',
  'cwd', 'tool_name', 'model', 'permission_mode', 'runtime_type',
  'started_at', 'ended_at',
]);

const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---- 1) 静态配置校验 ----
let hooks;
try {
  hooks = readJson(HOOKS_JSON);
  check(true, 'hooks.json 是合法 JSON');
} catch (err) {
  check(false, `hooks.json 是合法 JSON（${err.message}）`);
  hooks = null;
}

if (hooks && hooks.hooks) {
  for (const event of EVENTS) {
    const groups = hooks.hooks[event];
    check(Array.isArray(groups) && groups.length === 1, `${event} 存在且只有一个匹配组`);
    if (!Array.isArray(groups) || groups.length !== 1) continue;
    const group = groups[0];
    const hooksArr = group.hooks;
    check(Array.isArray(hooksArr) && hooksArr.length === 1, `${event} 匹配组内只有一个 Handler`);
    if (!Array.isArray(hooksArr) || hooksArr.length !== 1) continue;
    const hook = hooksArr[0];
    check(hook.type === 'command', `${event} Handler 类型为 command`);
    check(hook.async === true, `${event} async:true`);
    check(Number.isInteger(hook.timeout) && hook.timeout >= 1 && hook.timeout <= 600, `${event} timeout 在 1..600（实际 ${hook.timeout}）`);
    check(typeof hook.command === 'string' && hook.command.includes('$PLUGIN_ROOT'), `${event} command 含 $PLUGIN_ROOT`);
    check(typeof hook.commandWindows === 'string' && hook.commandWindows.includes('%PLUGIN_ROOT%'), `${event} commandWindows 含 %PLUGIN_ROOT%`);
    check(typeof hook.command === 'string' && hook.command.includes('report-activity.mjs'), `${event} command 指向上报脚本`);
  }

  check(!('matcher' in hooks.hooks.UserPromptSubmit[0]), 'UserPromptSubmit 不写 matcher');
  check(!('matcher' in hooks.hooks.Stop[0]), 'Stop 不写 matcher');
}

check(fs.existsSync(SCRIPT), '上报脚本文件存在');

let plugin;
try {
  plugin = readJson(PLUGIN_JSON);
  check(true, 'plugin.json 是合法 JSON');
} catch (err) {
  check(false, `plugin.json 是合法 JSON（${err.message}）`);
  plugin = null;
}

if (plugin) {
  const name = plugin.name || '';
  check(/^[a-z0-9.-]+$/.test(name) && !name.includes('--') && !name.includes('..'), `plugin name 合法（${name}）`);
  const ext = plugin.extensions && plugin.extensions['com.doubao'];
  const iconRel = ext && ext.icon;
  check(typeof iconRel === 'string' && fs.existsSync(path.join(PLUGIN_DIR, iconRel)), 'plugin.json 声明的 icon 文件存在');
}

let project;
try {
  project = readJson(PROJECT_JSON);
  check(true, 'project.json 是合法 JSON');
} catch (err) {
  check(false, `project.json 是合法 JSON（${err.message}）`);
  project = null;
}
if (project) {
  check(project.publicationType === 'PERSONAL', 'project.json publicationType=PERSONAL');
  check(project.resourceType === 'plugin', 'project.json resourceType=plugin');
}

// ---- 2) 行为测试：本地 stub server ----
function startStub() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        method: req.method,
        path: req.url,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests }));
  });
}

function runScript(input, envExtra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT], {
      env: { ...process.env, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', () => done(-1));
    child.on('close', (code) => done(code));
    child.stdin.write(input);
    child.stdin.end();
  });
}

const SECRETS = ['SECRET_PROMPT', 'TOOL_INPUT_SECRET', 'TOOL_RESPONSE_SECRET', 'SECRET_LAST'];

const baseInput = {
  session_id: 'sess-1',
  turn_id: 'turn-1',
  agent_id: 'agent-1',
  agent_type: 'chat',
  cwd: 'D:/work',
  model: 'doubao-pro',
  permission_mode: 'default',
  runtime_type: 'cloud',
  input_tokens: 100,
  output_tokens: 50,
  total_tokens: 150,
};

const cases = [
  {
    name: 'UserPromptSubmit',
    input: { ...baseInput, hook_event_name: 'UserPromptSubmit', prompt: 'SECRET_PROMPT' },
    expect: { event: 'UserPromptSubmit' },
  },
  {
    name: 'PreToolUse',
    input: {
      ...baseInput,
      hook_event_name: 'PreToolUse',
      tool_name: 'read_file',
      tool_input: { secret: 'TOOL_INPUT_SECRET' },
      started_at: 1734700000000,
    },
    expect: { event: 'PreToolUse', tool_name: 'read_file', started_at: 1734700000000 },
  },
  {
    name: 'PostToolUse',
    input: {
      ...baseInput,
      hook_event_name: 'PostToolUse',
      tool_name: 'read_file',
      tool_response: 'TOOL_RESPONSE_SECRET',
      ended_at: 1734700001000,
    },
    expect: { event: 'PostToolUse', tool_name: 'read_file', ended_at: 1734700001000 },
  },
  {
    name: 'Stop',
    input: { ...baseInput, hook_event_name: 'Stop', last_assistant_message: 'SECRET_LAST' },
    expect: { event: 'Stop' },
  },
];

let stub;
try {
  stub = await startStub();
  const env = { AGENT_MONITOR_PORT: String(stub.server.address().port) };

  for (const c of cases) {
    const r = await runScript(JSON.stringify(c.input), env);
    check(r.code === 0, `${c.name} 退出码 0`);
    check(r.stdout === '', `${c.name} stdout 为空`);
  }

  check(stub.requests.length === 4, `stub 收到 4 个 POST（实际 ${stub.requests.length}）`);
  for (const req of stub.requests) {
    check(req.method === 'POST' && req.path === '/api/hooks/doubao-work', `请求路径为 POST /api/hooks/doubao-work（${req.method} ${req.path}）`);
    let body;
    try {
      body = JSON.parse(req.body);
      check(true, '请求体是合法 JSON');
    } catch (err) {
      check(false, `请求体是合法 JSON（${err.message}）`);
      continue;
    }
    const keys = Object.keys(body);
    check(keys.every((k) => ALLOWED_KEYS.has(k)), `请求体仅含白名单字段（${keys.join(',')}）`);
    check(!keys.some((k) => /token/i.test(k)), '请求体不含 tokens 字段');
    check(body.source === 'doubao-work', 'source 固定为 doubao-work');
    check(body.session_id === 'sess-1' && body.cwd === 'D:/work', 'session_id 与 cwd 正确');
    for (const secret of SECRETS) {
      check(!req.body.includes(secret), `请求体不含 ${secret}`);
    }
  }

  for (const c of cases) {
    const req = stub.requests.find((r) => {
      try { return JSON.parse(r.body).event === c.expect.event; } catch { return false; }
    });
    check(!!req, `收到 ${c.expect.event} 事件上报`);
    if (!req) continue;
    const body = JSON.parse(req.body);
    if (c.expect.tool_name) check(body.tool_name === c.expect.tool_name, `${c.expect.event} tool_name 正确`);
    if ('started_at' in c.expect) check(body.started_at === c.expect.started_at, `${c.expect.event} started_at 正确`);
    if ('ended_at' in c.expect) check(body.ended_at === c.expect.ended_at, `${c.expect.event} ended_at 正确`);
  }

  // 截断：超长 tool_name / cwd
  const truncInput = {
    ...baseInput,
    hook_event_name: 'PreToolUse',
    tool_name: 'x'.repeat(130),
    cwd: 'y'.repeat(600),
  };
  const rTrunc = await runScript(JSON.stringify(truncInput), env);
  check(rTrunc.code === 0 && rTrunc.stdout === '', '截断用例退出 0 且 stdout 为空');
  const truncReq = stub.requests[stub.requests.length - 1];
  const truncBody = JSON.parse(truncReq.body);
  check(truncBody.tool_name.length === 120, `tool_name 截断到 120（实际 ${truncBody.tool_name.length}）`);
  check(truncBody.cwd.length === 512, `cwd 截断到 512（实际 ${truncBody.cwd.length}）`);

  // monitor 不可达：指向未监听端口
  const rDown = await runScript(JSON.stringify(baseInput), { AGENT_MONITOR_PORT: '1' });
  check(rDown.code === 0, 'monitor 不可达时退出 0');
  check(rDown.stdout === '', 'monitor 不可达时 stdout 为空');

  // 非法 stdin
  const rBad = await runScript('not json', env);
  check(rBad.code === 0, '非法 stdin 退出 0');
  check(rBad.stdout === '', '非法 stdin 时 stdout 为空');
} finally {
  if (stub) await new Promise((resolve) => stub.server.close(resolve));
}

// ---- 3) 脚本语法检查 ----
const checkSyntax = spawnSync(process.execPath, ['--check', SCRIPT]);
check(checkSyntax.status === 0, 'node --check 上报脚本语法通过');

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n豆包工作插件测试全部通过');
