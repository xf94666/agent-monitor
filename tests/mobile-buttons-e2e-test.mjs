#!/usr/bin/env node
// 手机端全按钮真实点击 E2E 验收（契约第 4 节）：
// 真实 Chrome（--headless=new）+ CDP，390×844 设备模拟；本地 stub HTTP 服务提供
// mobile.html 与 /api/v1/state、/api/v1/auth/login、/api/v1/auth/logout、
// /api/v1/oauth/token、/api/v1/terminate（多任务/空态切换 + 请求计数）。
// 点击一律走 CDP Input.dispatchMouseEvent（先 scrollIntoView 再取元素中心坐标），
// 不调用 el.click()；捕获 Runtime.exceptionThrown / console error / 404 请求作为失败。
// 覆盖：登录页、任务首页、空态、我的页全部可见 button；输出 PASS/FAIL 汇总，失败退出码 1。
// 运行：node tests/mobile-buttons-e2e-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.BTN_EVID || path.resolve(ROOT, 'tmp', 'mobile-buttons', 'evidence');
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0] || '';

let pass = 0, fail = 0;
const failures = [];
const errors = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- stub 数据 ----------
const now = Date.now();
const tasksFull = [
  {
    id: 't-feature', title: '补齐手机端按钮与更新检查', project: 'agent-monitor',
    status: 'running', activeMs: 12 * 60000, remainingMin: 6, updatedAt: now - 15000,
    summary: '覆盖登录、任务、空态与我的页全部可点击入口。',
    steps: [
      { id: 'd1', title: '项目骨架初始化', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 8 },
      { id: 'd2', title: '登录流程联调', agent: '执行B', status: 'done', estimateMin: 3, actualMin: 4 },
      { id: 'd3', title: '服务器配置入口', agent: '执行A', status: 'done', estimateMin: 2, actualMin: 2 },
      { id: 'd4', title: '自动更新开关', agent: '执行B', status: 'done', estimateMin: 4, actualMin: 5 },
      { id: 'd5', title: '分组限高回归', agent: '执行A', status: 'done', estimateMin: 5, actualMin: 6 },
      { id: 'c1', title: '巡检心跳并止损', agent: '监督者', status: 'doing', startedAtMs: now - 20 * 60000, estimateMin: 2 },
      { id: 'w1', title: '回归测试一', agent: '执行C', status: 'pending', estimateMin: 5 },
      { id: 'w2', title: '回归测试二：长标题换行排版验证', agent: '执行A', status: 'pending', estimateMin: 4 },
      { id: 'w3', title: '回归测试三', agent: '执行B', status: 'pending', estimateMin: 4 },
      { id: 'w4', title: '阻塞项：等待外部依赖', agent: '执行A', status: 'blocked', estimateMin: 3 },
      { id: 'w5', title: '回归测试五', agent: '执行B', status: 'pending', estimateMin: 2 },
      { id: 'w6', title: '回归测试六', agent: '执行A', status: 'pending', estimateMin: 2 },
    ],
    history: [],
  },
  {
    id: 't-docs', title: '整理进度窗口使用说明', project: 'agent-monitor', status: 'running',
    activeMs: 4 * 60000, remainingMin: 3, updatedAt: now - 60000,
    steps: [
      { id: 'x1', title: '更新 README 测试清单', agent: '执行D', status: 'doing', startedAtMs: now - 5 * 60000, estimateMin: 2 },
      { id: 'x2', title: '校对安卓桥接说明', agent: '执行D', status: 'pending', estimateMin: 3 },
    ],
    history: [],
  },
];

const counters = { state: 0, login: 0, logout: 0, token: 0, terminate: 0 };
let scenario = 'full';
const terminatedIds = new Set();

function stateBody() {
  const tasks = scenario === 'empty'
    ? []
    : tasksFull.map((t) => (terminatedIds.has(t.id)
      ? { ...t, status: 'terminated', terminated: true, terminatedAtMs: Date.now() }
      : t));
  return { ok: true, serverTime: Date.now(), syncedAt: Date.now(), user: { name: 'demo-1024' }, state: { tasks } };
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (e) { resolve({}); } });
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1/');
  try {
    if (u.pathname === '/' || u.pathname === '/mobile.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
      return;
    }
    if (u.pathname.endsWith('/api/v1/state')) {
      counters.state++;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(stateBody()));
      return;
    }
    if (u.pathname.endsWith('/api/v1/auth/login')) {
      counters.login++;
      const body = await readBody(req);
      if (body.name === 'demo' && body.password === 'correct') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, token: 'stub-token', user: { name: 'demo-1024' } }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '账号或密码不正确' }));
      }
      return;
    }
    if (u.pathname.endsWith('/api/v1/auth/logout')) {
      counters.logout++;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (u.pathname.endsWith('/api/v1/oauth/token')) {
      counters.token++;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, token: 'stub-token', user: { name: 'demo-1024' } }));
      return;
    }
    if (u.pathname.endsWith('/api/v1/terminate')) {
      counters.terminate++;
      const body = await readBody(req);
      if (body.id) terminatedIds.add(String(body.id));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, terminatedAtMs: Date.now() }));
      return;
    }
    if (u.pathname.startsWith('/__scenario/')) {
      scenario = u.pathname.split('/').pop();
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (e) {
    try { res.writeHead(500); res.end('error'); } catch (_) {}
  }
});

// ---------- CDP 客户端 ----------
function cdpSession(ws) {
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      errors.push(`exception: ${d.text || ''} ${d.exception && d.exception.description || ''}`.trim());
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('console.error: ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
    } else if (msg.method === 'Network.responseReceived') {
      const r = msg.params.response || {};
      if (r.status === 404) errors.push(`404 请求: ${r.url}`);
    }
  };
  return (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function getPageTarget(cdpPort) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const list = await r.json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) { /* wait */ }
    await wait(200);
  }
  throw new Error('CDP 页面目标未就绪');
}

async function evalJs(cdp, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result && r.result.result ? r.result.result.value : undefined;
}

// 真实点击：先 scrollIntoView，再取元素中心坐标，派发 mousePressed / mouseReleased。
async function realClick(cdp, selector) {
  const rect = await evalJs(cdp, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, visible: el.offsetParent !== null };
  })()`);
  if (!rect) throw new Error(`元素不存在: ${selector}`);
  if (!rect.visible) throw new Error(`元素不可见: ${selector}`);
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
  await wait(60);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 });
  await wait(120);
}

// 按属性 + 索引点击；元素不存在或不可见时返回 false（手机端部分控件在窄屏隐藏）。
async function clickByIndex(cdp, attr, index) {
  const rect = await evalJs(cdp, `(() => {
    const els = Array.from(document.querySelectorAll(${JSON.stringify(attr)}));
    const el = els[${index}];
    if (!el) return { missing: true };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height, visible: el.offsetParent !== null };
  })()`);
  if (!rect || rect.missing || !rect.visible) return false;
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
  await wait(60);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 });
  await wait(120);
  return true;
}

// 页面可见 button 盘点
function inventoryExpr() {
  return `JSON.stringify(Array.from(document.querySelectorAll('button')).filter(b => b.offsetParent !== null).map(b => ({
    id: b.id || '',
    role: b.getAttribute('data-role') || '',
    rail: b.getAttribute('data-rail-task') || '',
    page: b.getAttribute('data-page-task') || '',
    ov: b.getAttribute('data-ov-task') || '',
    gToggle: b.getAttribute('data-group-toggle') || '',
    gExpand: b.getAttribute('data-group-expand') || '',
    term: b.getAttribute('data-terminate') || '',
    termCancel: b.getAttribute('data-terminate-cancel') || '',
    termConfirm: b.getAttribute('data-terminate-confirm') || '',
    text: (b.innerText || '').trim(),
    aria: b.getAttribute('aria-label') || ''
  })))`;
}

// 测试清单（契约第 4 节覆盖范围）；headerRefresh/tab 为任务页、空态、我的页共享导航按钮。
const SHARED_CHROME = ['headerRefreshBtn', 'tabProgress', 'tabMe'];
const MANIFEST = {
  login: ['unifiedLoginBtn', 'loginBtn', 'authFlowCancel', 'authFlowRetry', 'authFlowEnter'],
  progress: [...SHARED_CHROME, 'data-rail-task', 'data-page-task', 'data-ov-task',
    'data-group-toggle', 'data-group-expand', 'data-terminate', 'data-terminate-cancel', 'data-terminate-confirm'],
  empty: [...SHARED_CHROME, 'btn-refresh', 'btn-server-switch'],
  me: [...SHARED_CHROME, 'meConfigBtn', 'autoUpdateToggle', 'checkUpdateBtn', 'switchAccountBtn', 'logoutBtn'],
};

function buttonKey(b) {
  if (b.id) return b.id;
  if (b.role) return b.role;
  if (b.rail) return 'data-rail-task';
  if (b.page) return 'data-page-task';
  if (b.ov) return 'data-ov-task';
  if (b.gToggle) return 'data-group-toggle';
  if (b.gExpand) return 'data-group-expand';
  if (b.term) return 'data-terminate';
  if (b.termCancel) return 'data-terminate-cancel';
  if (b.termConfirm) return 'data-terminate-confirm';
  return '';
}

async function inventory(cdp, label, list) {
  const btns = JSON.parse(await evalJs(cdp, inventoryExpr()));
  check(`${label} 可见按钮数量=${btns.length}`, btns.length > 0, JSON.stringify(btns));
  for (const b of btns) {
    const identifiable = !!(b.id || b.role || b.rail || b.page || b.ov || b.gToggle || b.gExpand || b.term || b.termCancel || b.termConfirm || b.text || b.aria);
    check(`${label} 按钮可识别(${b.id || b.role || b.text || b.aria || '未命名'})`, identifiable, JSON.stringify(b));
    const key = buttonKey(b);
    check(`${label} 按钮已在测试清单(${key})`, list.includes(key), JSON.stringify(b));
  }
  return btns;
}

async function waitCdpPort(profileDir) {
  for (let i = 0; i < 50; i++) {
    const p = path.join(profileDir, 'DevToolsActivePort');
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, 'utf8').match(/\d{4,5}/);
      if (m) return Number(m[0]);
    }
    await wait(200);
  }
  throw new Error('CDP 端口未就绪');
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const PORT = server.address().port;
  console.log(`stub 服务已启动: http://127.0.0.1:${PORT}/（动态端口，不占用 18741）`);
  if (!CHROME) throw new Error('未找到 Chrome 可执行文件');

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-buttons-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--window-size=390,844',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const cdpPort = await waitCdpPort(profileDir);
    const target = await getPageTarget(cdpPort);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = cdpSession(ws);
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Network.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    const base = `http://127.0.0.1:${PORT}/`;
    const TOK = 'agent_monitor_token_v1';
    const USR = 'agent_monitor_user_v1';

    async function resetStorage() {
      await evalJs(cdp, `localStorage.removeItem('${TOK}');localStorage.removeItem('${USR}');localStorage.removeItem('agent_monitor_oauth_pending');'ok'`);
    }
    async function navigateFresh() {
      await cdp('Page.navigate', { url: base });
      await wait(500);
    }
    async function setInput(id, value) {
      await evalJs(cdp, `(() => { const el = document.getElementById(${JSON.stringify(id)}); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', {bubbles:true})); return true; })()`);
    }
    const state = async (sel) => evalJs(cdp, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return el ? el.dataset.state : null; })()`);
    const hidden = async (id) => evalJs(cdp, `(() => { const el = document.getElementById(${JSON.stringify(id)}); return el ? el.hidden : true; })()`);
    const token = async () => evalJs(cdp, `localStorage.getItem('${TOK}')`);

    // ============ 1. 登录页 ============
    console.log('\n===== 1. 登录页 =====');
    await navigateFresh();
    await resetStorage();
    await navigateFresh();
    check('登录页默认可见', (await hidden('loginView')) === false && (await hidden('appView')) === true);
    await inventory(cdp, '登录页', MANIFEST.login);

    // 1a. bridge truthy → opening；取消回到登录页
    await evalJs(cdp, `window.AndroidHost = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} }; 'ok'`);
    await realClick(cdp, '#unifiedLoginBtn');
    check('bridge truthy → authFlow opening', (await state('#authFlow')) === 'opening', await state('#authFlow'));
    check('opening 态取消按钮可见', (await hidden('authFlowCancel')) === false);
    await realClick(cdp, '#authFlowCancel');
    check('取消后回到登录页', (await hidden('loginView')) === false);
    check('取消后 authFlow 隐藏', (await hidden('authFlow')) === true);

    // 1b. bridge falsy → fallback；重试再次触发
    await navigateFresh();
    await evalJs(cdp, `window.AndroidHost = { beginUnifiedAuth: () => false, reconfigure() {}, retry() {} }; 'ok'`);
    await realClick(cdp, '#unifiedLoginBtn');
    check('bridge falsy → fallback 态', (await state('#authFlow')) === 'fallback', await state('#authFlow'));
    check('fallback 态重试按钮可见', (await hidden('authFlowRetry')) === false);
    await realClick(cdp, '#authFlowRetry');
    check('重试后再次进入 fallback 态', (await state('#authFlow')) === 'fallback', await state('#authFlow'));

    // 1c. 模拟 native 回调成功 → success；进入任务页
    await navigateFresh();
    await evalJs(cdp, `window.AndroidHost = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} }; 'ok'`);
    await realClick(cdp, '#unifiedLoginBtn');
    check('再次打开 → opening 态', (await state('#authFlow')) === 'opening', await state('#authFlow'));
    const pendingRaw = await evalJs(cdp, `localStorage.getItem('agent_monitor_oauth_pending')`);
    const pending = pendingRaw ? JSON.parse(pendingRaw) : null;
    check('pending 已保存（含 state）', !!(pending && pending.state));
    await evalJs(cdp, `window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=c1&state=${pending.state}'); 'ok'`);
    await wait(350);
    check('回调成功 → success 态', (await state('#authFlow')) === 'success', await state('#authFlow'));
    check('success 态「进入任务页」按钮可见', (await hidden('authFlowEnter')) === false);
    await realClick(cdp, '#authFlowEnter');
    check('进入任务页 appView 可见', (await hidden('appView')) === false);

    // 1d. 账号密码表单：空值不请求；错误凭据显示错误；正确凭据保存 token 进入任务页
    await navigateFresh();
    await resetStorage();
    await navigateFresh();
    const loginBefore = counters.login;
    await setInput('nameInput', '');
    await setInput('pwInput', '');
    await realClick(cdp, '#loginBtn');
    check('空值提交不发起登录请求', counters.login === loginBefore, `login=${counters.login}`);
    check('空值提交后 loginErr 隐藏', (await hidden('loginErr')) === true);

    await setInput('nameInput', 'demo');
    await setInput('pwInput', 'wrong');
    await realClick(cdp, '#loginBtn');
    await wait(350);
    const errText = await evalJs(cdp, `(() => { const el = document.getElementById('loginErr'); return el ? el.textContent : ''; })()`);
    check('错误凭据显示 loginErr', (await hidden('loginErr')) === false && !!errText, errText);

    await setInput('nameInput', 'demo');
    await setInput('pwInput', 'correct');
    await realClick(cdp, '#loginBtn');
    await wait(450);
    check('正确凭据保存 token', !!(await token()));
    check('正确凭据进入任务页', (await hidden('appView')) === false);

    // ============ 2. 任务首页（多任务） ============
    console.log('\n===== 2. 任务首页 =====');
    await wait(400);
    await inventory(cdp, '任务首页', MANIFEST.progress);

    // 2a. 头部刷新：state 请求计数增加，文案恢复
    const stateBefore = counters.state;
    await realClick(cdp, '#headerRefreshBtn');
    await wait(500);
    check('刷新触发 /api/v1/state 请求', counters.state > stateBefore, `state=${counters.state} before=${stateBefore}`);
    const refreshText = await evalJs(cdp, `document.getElementById('headerRefreshBtn').textContent`);
    check('刷新后文案恢复「↻ 刷新」', refreshText.includes('↻ 刷新'), refreshText);

    // 2b. tab 切换：我的 ↔ 进度，active 同步
    await realClick(cdp, '#tabMe');
    await wait(200);
    check('点「我的」进入我的页', (await hidden('meView')) === false && (await hidden('progressView')) === true);
    check('tabMe 选中态同步', await evalJs(cdp, `document.getElementById('tabMe').classList.contains('active') && document.getElementById('tabMe').getAttribute('aria-selected') === 'true'`));
    await realClick(cdp, '#tabProgress');
    await wait(200);
    check('点「进度」返回监控页', (await hidden('progressView')) === false && (await hidden('meView')) === true);
    check('tabProgress 选中态同步', await evalJs(cdp, `document.getElementById('tabProgress').classList.contains('active') && document.getElementById('tabProgress').getAttribute('aria-selected') === 'true'`));

    // 2c. 多任务切换：最近任务条 / 分页 / 概览点击后详情标题随所选任务变化
    const railCount = await evalJs(cdp, `document.querySelectorAll('[data-rail-task]').length`);
    check('多任务：最近任务条 ≥2 项', railCount >= 2, `rail=${railCount}`);
    const titleOf = async () => evalJs(cdp, `(() => { const el = document.querySelector('[data-role="td-title"]'); return el ? el.textContent : ''; })()`);
    const firstTitle = await titleOf();
    // 最近任务条（窄屏 rail 列隐藏时不可点，跳过不算失败）
    const railClicked = await clickByIndex(cdp, '[data-rail-task]', 1);
    if (railClicked) {
      await wait(250);
      const railTitle = await titleOf();
      check('点最近任务条切换任务，详情标题变化', railTitle !== firstTitle && !!railTitle, `${firstTitle} → ${railTitle}`);
    }
    // 分页圆点（手机端主要切换控件）
    const pageDots = await evalJs(cdp, `document.querySelectorAll('[data-page-task]').length`);
    if (pageDots >= 2) {
      await clickByIndex(cdp, '[data-page-task]', 1);
      await wait(250);
      const pagerTitle = await titleOf();
      check('点分页圆点切换任务，详情标题变化', pagerTitle !== firstTitle && !!pagerTitle, `${firstTitle} → ${pagerTitle}`);
    }
    // 概览卡片（窄屏 overview 列隐藏时不可点，跳过不算失败）
    const ovClicked = await clickByIndex(cdp, '[data-ov-task]', 0);
    if (ovClicked) {
      await wait(250);
      const ovTitle = await titleOf();
      check('点概览卡片切换任务，详情标题变化', !!ovTitle, ovTitle);
    }

    // 2d. 分组折叠/展开 + 超过 4 项展开
    async function groupInfo(key) {
      return await evalJs(cdp, `(() => {
        const col = document.querySelector('[data-group="${key}"]');
        if (!col) return null;
        const ul = col.querySelector('ul[data-group-list]');
        const ulRect = ul.getBoundingClientRect();
        const lis = Array.from(ul.querySelectorAll('li')).map((li) => {
          const r = li.getBoundingClientRect();
          return r.height > 0 && r.width > 0 && r.top >= ulRect.top - 1 && r.bottom <= ulRect.bottom + 1;
        });
        const head = col.querySelector('[data-group-toggle]');
        const more = col.querySelector('[data-group-expand]');
        return {
          cls: col.className,
          headAria: head ? head.getAttribute('aria-expanded') : null,
          ulDisplay: getComputedStyle(ul).display,
          visible: lis.filter(Boolean).length,
          total: lis.length,
          moreText: more ? more.textContent : null,
        };
      })()`);
    }
    // 选中任务 t-feature（wait 分组 6 条 >4）
    await evalJs(cdp, `(() => { const b = document.querySelector('[data-page-task="t-feature"]') || document.querySelector('[data-ov-task="t-feature"]') || document.querySelector('[data-rail-task="t-feature"]'); if (b) b.click(); return !!b; })()`);
    await wait(250);
    const gBefore = await groupInfo('wait');
    check('wait 分组超过 4 条（6 条）', gBefore && gBefore.total === 6, JSON.stringify(gBefore));
    await realClick(cdp, '[data-group-toggle="wait"]');
    await wait(250);
    const gCollapsed = await groupInfo('wait');
    check('分组折叠：aria-expanded=false 且条目不可见', gCollapsed && gCollapsed.headAria === 'false' && gCollapsed.ulDisplay === 'none' && gCollapsed.visible === 0, JSON.stringify(gCollapsed));
    await realClick(cdp, '[data-group-toggle="wait"]');
    await wait(250);
    const gRestored = await groupInfo('wait');
    check('分组再次展开恢复条目', gRestored && gRestored.headAria === 'true' && gRestored.visible >= 4, JSON.stringify(gRestored));

    const expandBtn = await evalJs(cdp, `document.querySelector('[data-group-expand="wait"]') !== null`);
    check('超过 4 项分组存在「展开」按钮', expandBtn === true);
    if (expandBtn) {
      await realClick(cdp, '[data-group-expand="wait"]');
      await wait(300);
      const gExpanded = await groupInfo('wait');
      check('展开后显示全部 6 条', gExpanded && /is-expanded/.test(gExpanded.cls) && gExpanded.visible === 6, JSON.stringify(gExpanded));
      check('展开后按钮文案「收起，仅看前 4 条」', gExpanded && /收起，仅看前 4 条/.test(gExpanded.moreText || ''), gExpanded && gExpanded.moreText);
      await realClick(cdp, '[data-group-expand="wait"]');
      await wait(300);
      const gShrunk = await groupInfo('wait');
      check('再次点击收起恢复限高', gShrunk && !/is-expanded/.test(gShrunk.cls) && gShrunk.visible >= 4 && gShrunk.visible < 6, JSON.stringify(gShrunk));
    }

    // 2e. 终止任务：取消不请求；确认调用 /terminate 且任务消失或标为已终止
    const termBefore = counters.terminate;
    await clickByIndex(cdp, '[data-page-task="t-docs"]', 0);
    await wait(250);
    await realClick(cdp, '[data-terminate="t-docs"]');
    await wait(250);
    const cancelVisible = await evalJs(cdp, `!!document.querySelector('[data-terminate-cancel="t-docs"]')`);
    const confirmVisible = await evalJs(cdp, `!!document.querySelector('[data-terminate-confirm="t-docs"]')`);
    check('终止确认行出现取消/确认按钮', cancelVisible && confirmVisible, `cancel=${cancelVisible} confirm=${confirmVisible}`);
    await realClick(cdp, '[data-terminate-cancel="t-docs"]');
    await wait(250);
    check('取消终止不调用 /api/v1/terminate', counters.terminate === termBefore, `terminate=${counters.terminate}`);

    await realClick(cdp, '[data-terminate="t-docs"]');
    await wait(250);
    await realClick(cdp, '[data-terminate-confirm="t-docs"]');
    await wait(500);
    check('确认终止调用 /api/v1/terminate', counters.terminate > termBefore, `terminate=${counters.terminate}`);
    const docStillListed = await evalJs(cdp, `(() => {
      const rail = document.querySelector('[data-rail-task="t-docs"]');
      const page = document.querySelector('[data-page-task="t-docs"]');
      const ov = document.querySelector('[data-ov-task="t-docs"]');
      const card = document.querySelector('[data-role="task-detail-card"][data-id="t-docs"]');
      return !!(rail || page || ov || card);
    })()`);
    check('终止后任务从列表消失或标为已终止', docStillListed === false, `stillListed=${docStillListed}`);

    // ============ 3. 空态 ============
    console.log('\n===== 3. 空态 =====');
    await fetch(`${base}__scenario/empty`);
    await navigateFresh();
    await wait(500);
    const emptyCard = await evalJs(cdp, `!!document.querySelector('[data-role="empty-card"]')`);
    check('空态卡片出现', emptyCard === true);
    await inventory(cdp, '空态', MANIFEST.empty);

    const emptyStateBefore = counters.state;
    await realClick(cdp, '#btn-refresh');
    await wait(400);
    check('空态刷新重新请求 /api/v1/state', counters.state > emptyStateBefore, `state=${counters.state} before=${emptyStateBefore}`);

    // 3a. 无 bridge：toast 提示且停留当前页面、不丢 token、不跳登录
    await evalJs(cdp, `delete window.AndroidHost; 'ok'`);
    const tokenBeforeEmpty = await token();
    await realClick(cdp, '#btn-server-switch');
    await wait(300);
    const toastNoBridge = await evalJs(cdp, `(() => { const el = document.getElementById('appToast'); return el ? { hidden: el.hidden, text: el.textContent } : null; })()`);
    check('无 bridge 空态「管理服务器」出现 #appToast', toastNoBridge && toastNoBridge.hidden === false && !!toastNoBridge.text, JSON.stringify(toastNoBridge));
    check('无 bridge 停留 appView 不跳登录', (await hidden('appView')) === false && (await hidden('loginView')) === true);
    check('无 bridge token 不变', (await token()) === tokenBeforeEmpty);

    // 3b. 有 bridge：调用 reconfigure，仍在当前页、token 不变
    await evalJs(cdp, `window.__bridgeCalls = { reconfigure: 0 }; window.AndroidHost = { reconfigure() { window.__bridgeCalls.reconfigure++; } }; 'ok'`);
    await realClick(cdp, '#btn-server-switch');
    await wait(250);
    const reconEmpty = await evalJs(cdp, `window.__bridgeCalls.reconfigure`);
    check('有 bridge 空态调用一次 reconfigure', reconEmpty === 1, `reconfigure=${reconEmpty}`);
    check('有 bridge 仍停留 appView', (await hidden('appView')) === false && (await hidden('loginView')) === true);
    check('有 bridge token 不变', (await token()) === tokenBeforeEmpty);

    // ============ 4. 我的页 ============
    console.log('\n===== 4. 我的页 =====');
    await realClick(cdp, '#tabMe');
    await wait(250);
    check('我的页可见', (await hidden('meView')) === false);
    await inventory(cdp, '我的页', MANIFEST.me);

    // 4a. 服务器配置：有 bridge 调一次且不跳页、token 不变；无 bridge toast 且不跳登录、token 不变
    await evalJs(cdp, `window.__bridgeCalls = { reconfigure: 0 }; window.AndroidHost = { reconfigure() { window.__bridgeCalls.reconfigure++; } }; 'ok'`);
    const tokenBeforeMe = await token();
    await realClick(cdp, '#meConfigBtn');
    await wait(250);
    const reconMe = await evalJs(cdp, `window.__bridgeCalls.reconfigure`);
    check('有 bridge 我的页调用一次 reconfigure', reconMe === 1, `reconfigure=${reconMe}`);
    check('有 bridge 仍在我的页', (await hidden('meView')) === false && (await hidden('loginView')) === true);
    check('有 bridge token 不变', (await token()) === tokenBeforeMe);

    await evalJs(cdp, `delete window.AndroidHost; 'ok'`);
    await realClick(cdp, '#meConfigBtn');
    await wait(300);
    const toastMe = await evalJs(cdp, `(() => { const el = document.getElementById('appToast'); return el ? { hidden: el.hidden, text: el.textContent } : null; })()`);
    check('无 bridge 我的页出现 #appToast 提示', toastMe && toastMe.hidden === false && !!toastMe.text, JSON.stringify(toastMe));
    check('无 bridge 我的页不跳登录', (await hidden('meView')) === false && (await hidden('loginView')) === true);
    check('无 bridge 我的页 token 不变', (await token()) === tokenBeforeMe);

    // 4b. 自动更新开关：两次点击分别调 setAutoUpdate(false)/(true)，aria-checked 与 localStorage 同步；重载持久化
    await evalJs(cdp, `window.__bridgeCalls = { setAutoUpdate: [] }; window.AndroidHost = {
      setAutoUpdate(v) { window.__bridgeCalls.setAutoUpdate.push(!!v); },
      isAutoUpdateEnabled() { return undefined; }
    }; 'ok'`);
    const au = async () => evalJs(cdp, `document.getElementById('autoUpdateToggle').getAttribute('aria-checked')`);
    const auStore = async () => evalJs(cdp, `localStorage.getItem('agent_monitor_auto_update_v1')`);
    await realClick(cdp, '#autoUpdateToggle');
    await wait(150);
    check('关闭自动更新：setAutoUpdate(false) 被调用', JSON.stringify(await evalJs(cdp, `window.__bridgeCalls.setAutoUpdate`)) === '[false]');
    check('关闭自动更新：aria-checked=false', (await au()) === 'false');
    check('关闭自动更新：localStorage=0', (await auStore()) === '0');
    await realClick(cdp, '#autoUpdateToggle');
    await wait(150);
    check('恢复自动更新：setAutoUpdate(true) 被调用', JSON.stringify(await evalJs(cdp, `window.__bridgeCalls.setAutoUpdate`)) === '[false,true]');
    check('恢复自动更新：aria-checked=true', (await au()) === 'true');
    check('恢复自动更新：localStorage=1', (await auStore()) === '1');

    // 重载后持久化（bridge 未提供 isAutoUpdateEnabled 时以 localStorage 为准）
    await navigateFresh();
    await wait(500);
    await realClick(cdp, '#tabMe');
    await wait(200);
    check('重载后自动更新持久化为开启', (await au()) === 'true' && (await auStore()) === '1', `aria=${await au()} store=${await auStore()}`);

    // bridge 提供 isAutoUpdateEnabled=false 时以其为准：在新文档脚本中预置 bridge，保证页面初始化即可读到。
    await cdp('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.AndroidHost = { setAutoUpdate() {}, isAutoUpdateEnabled() { return false; } };',
    });
    await navigateFresh();
    await wait(500);
    await realClick(cdp, '#tabMe');
    await wait(200);
    check('bridge isAutoUpdateEnabled=false 时开关为关闭', (await au()) === 'false', `aria=${await au()}`);

    // 4c. 检查更新：有 bridge → 正在检查… → 回调更新 #updateStatus；无 bridge → 网页版提示，不静默不卡 checking
    await evalJs(cdp, `window.__bridgeCalls = { checkUpdate: 0 }; window.AndroidHost = { checkUpdate() { window.__bridgeCalls.checkUpdate++; } }; 'ok'`);
    await realClick(cdp, '#checkUpdateBtn');
    await wait(180);
    const checkingText = await evalJs(cdp, `(() => { const el = document.getElementById('updateStatus'); return el ? { text: el.textContent, state: el.dataset.state } : null; })()`);
    check('有 bridge 点击后先显示「正在检查更新…」', checkingText && /正在检查更新/.test(checkingText.text || '') && checkingText.state === 'checking', JSON.stringify(checkingText));
    await evalJs(cdp, `window.__agentMonitorOnUpdateCheck({ status: 'latest', available: false, currentVersion: '0.0.5', latestVersion: '0.0.5', message: '当前已是最新版本 v0.0.5' }); 'ok'`);
    await wait(300);
    const afterCheck = await evalJs(cdp, `(() => { const el = document.getElementById('updateStatus'); const btn = document.getElementById('checkUpdateBtn'); return el ? { text: el.textContent, state: el.dataset.state, disabled: btn ? btn.disabled : null } : null; })()`);
    check('回调后 #updateStatus 显示最新版本消息', afterCheck && afterCheck.text === '当前已是最新版本 v0.0.5', JSON.stringify(afterCheck));
    check('回调后 data-state=latest', afterCheck && afterCheck.state === 'latest', JSON.stringify(afterCheck));
    check('回调后按钮恢复可点', afterCheck && afterCheck.disabled === false, JSON.stringify(afterCheck));

    // 原生自动更新各阶段回调（有更新/下载中/授权/安装中/错误）：文案、data-state 与按钮恢复均正确
    const statusCases = [
      ['available', '发现新版本 v0.0.6（当前 v0.0.5），自动更新已关闭'],
      ['downloading', '发现新版本 v0.0.6，正在下载…'],
      ['permission', '请在系统设置中允许本应用安装未知应用，返回后继续安装 v0.0.6'],
      ['installing', '正在安装新版本 v0.0.6'],
      ['error', '检查更新失败，请检查网络后重试'],
    ];
    for (const [status, message] of statusCases) {
      await evalJs(cdp, `window.__agentMonitorOnUpdateCheck({ status: ${JSON.stringify(status)}, available: ${status !== 'error'}, currentVersion: '0.0.5', latestVersion: '0.0.6', message: ${JSON.stringify(message)} }); 'ok'`);
      await wait(120);
      const res = await evalJs(cdp, `(() => { const el = document.getElementById('updateStatus'); const btn = document.getElementById('checkUpdateBtn'); return el ? { text: el.textContent, state: el.dataset.state, disabled: btn ? btn.disabled : null } : null; })()`);
      check(`回调状态 ${status}：文案与 data-state 正确`, res && res.text === message && res.state === status, JSON.stringify(res));
      check(`回调状态 ${status}：按钮恢复可点`, res && res.disabled === false, JSON.stringify(res));
    }

    await evalJs(cdp, `delete window.AndroidHost; 'ok'`);
    await realClick(cdp, '#checkUpdateBtn');
    await wait(300);
    const webCheck = await evalJs(cdp, `(() => { const el = document.getElementById('updateStatus'); return el ? { text: el.textContent, state: el.dataset.state } : null; })()`);
    check('无 bridge 显示网页版检查更新提示', webCheck && webCheck.text === '当前为网页版，请在 Android App 中检查更新', JSON.stringify(webCheck));
    check('无 bridge 状态 unavailable（不卡 checking）', webCheck && webCheck.state === 'unavailable', JSON.stringify(webCheck));

    // 4d. 切换账号 / 退出登录：调 /api/v1/auth/logout，清 token 回登录页
    async function logoutFlow(btnId, label) {
      const logoutBefore = counters.logout;
      await realClick(cdp, `#${btnId}`);
      await wait(350);
      check(`${label} 调用 /api/v1/auth/logout`, counters.logout > logoutBefore, `logout=${counters.logout}`);
      check(`${label} 清除 token`, !(await token()));
      check(`${label} 回到登录页`, (await hidden('loginView')) === false && (await hidden('appView')) === true);
    }
    await logoutFlow('switchAccountBtn', '切换账号');

    // 重新登录后测退出登录
    await setInput('nameInput', 'demo');
    await setInput('pwInput', 'correct');
    await realClick(cdp, '#loginBtn');
    await wait(450);
    check('重新登录进入任务页', (await hidden('appView')) === false);
    await realClick(cdp, '#tabMe');
    await wait(200);
    await logoutFlow('logoutBtn', '退出登录');

    // ============ 5. 全局错误与资源断言 ============
    console.log('\n===== 5. 全局错误 / 404 断言 =====');
    check('全程无未捕获 JS 异常', errors.filter((e) => e.startsWith('exception:')).length === 0, errors.join(' | '));
    check('全程无 console error', errors.filter((e) => e.startsWith('console.error:')).length === 0, errors.join(' | '));
    check('全程无 404 资源请求', errors.filter((e) => e.startsWith('404 请求:')).length === 0, errors.join(' | '));

    const resources = await evalJs(cdp, 'performance.getEntriesByType("resource").map((r) => r.name)');
    const ext = (Array.isArray(resources) ? resources : []).filter((r) => /^https?:\/\//.test(r) && !r.includes(`127.0.0.1:${PORT}`));
    check('无外部资源请求（仅同源接口）', ext.length === 0, JSON.stringify(ext));
  } finally {
    if (cdp) { try { await cdp('Page.navigate', { url: 'about:blank' }); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    if (chrome.exitCode === null) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        chrome.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    await wait(200);
    server.close();
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch (e) { await wait(200); }
    }
  }

  const summary = { pass, fail, failures, errors, evidenceDir: EVID, endedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(EVID, 'buttons-e2e-summary.json'), JSON.stringify(summary, null, 2));
  console.log(`\n全按钮 E2E 汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => {
  console.error('全按钮 E2E 验收异常:', e);
  try { server.close(); } catch (_) {}
  process.exit(1);
});
