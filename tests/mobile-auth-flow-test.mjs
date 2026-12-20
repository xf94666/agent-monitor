#!/usr/bin/env node
// mobile.html App 优先统一登录闭环自检：
//  1) 普通浏览器（无 AndroidHost）保持 https 回跳并直接跳转；
//  2) 有 beginUnifiedAuth：truthy → 05 opening；falsy / 抛错 → 06 fallback，约 650ms 后自动跳 webUrl；
//  3) deepLink=authcenter://authorize?...、redirect_uri=agentmonitor://auth/callback、pending/PKCE 参数正确；
//  4) __agentMonitorOnNativeAuthCallback 成功 / error / state 不匹配 / 无 pending 四条分支；
//  5) 成功态先展示 07，≥700ms 后进入任务页，可点「进入任务页」立即进入；重试 / 取消可用；旧密码登录仍可用。
// 运行：node tests/mobile-auth-flow-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

const TOK = 'agent_monitor_token_v1';
const USR = 'agent_monitor_user_v1';
const PENDING = 'agent_monitor_oauth_pending';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEl(id) {
  return {
    id, innerHTML: '', textContent: '', value: '', hidden: false, disabled: false,
    dataset: {}, style: {}, className: '', _listeners: {},
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { this._listeners[type] = fn; },
    closest() { return null; },
    getAttribute(name) { const k = String(name).replace(/^data-/, ''); return this.dataset[k] != null ? this.dataset[k] : null; },
    querySelector() { return null; }, querySelectorAll() { return []; },
  };
}
function makeDoc() {
  const els = new Map();
  return {
    body: { dataset: {} }, hidden: false, visibilityState: 'visible',
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); },
    querySelector() { return makeEl('q'); }, querySelectorAll() { return []; }, addEventListener() {},
  };
}
function makeStore() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
}

function loadSandbox(androidHost, tokenBody) {
  const doc = makeDoc();
  const store = makeStore();
  const session = makeStore();
  const location = { search: '', hash: '', href: 'http://localhost/', pathname: '/', origin: 'http://localhost' };
  const fetchCalls = [];
  const tokenBodyRes = tokenBody || { ok: true, token: 't-token', user: { name: 'demo-1024' } };
  const fetchImpl = (url) => {
    const u = String(url).replace(/^\//, '');
    if (u.includes('api/v1/auth/login')) return Promise.resolve({ status: 200, json: async () => tokenBodyRes });
    if (u.includes('api/v1/oauth/token')) return Promise.resolve({ status: 200, json: async () => tokenBodyRes });
    return Promise.resolve({ status: 200, json: async () => ({ ok: true, state: { tasks: [] } }) });
  };
  const sandbox = {
    console, document: doc,
    localStorage: store, sessionStorage: session,
    navigator: {}, location, history: { replaceState() {} },
    fetch: (url, opts) => { fetchCalls.push({ url, options: opts }); return fetchImpl(url, opts); },
    addEventListener: () => {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    AbortSignal: { timeout: () => ({}) }, AbortController, TextEncoder, URL, URLSearchParams,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Date, Math, JSON, Number, String, Array, Object, Boolean, Set, Map, RegExp, Error, Promise,
    isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
  };
  sandbox.window = sandbox;
  if (androidHost) sandbox.AndroidHost = androidHost;
  vm.createContext(sandbox);
  const html = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error('mobile.html 未找到内联 script');
  vm.runInContext(m[1], sandbox, { filename: 'mobile.html' });
  return { sandbox, M: sandbox.__amMobile, doc, store, session, location, fetchCalls };
}

function qsOf(url) {
  const q = String(url).split('?')[1] || '';
  return new URLSearchParams(q);
}

// ---------- 1. 普通浏览器：无 AndroidHost → 直接跳转，redirect_uri 保持 https ----------
{
  const s = loadSandbox(null);
  await s.M.startUnifiedLogin();
  check('普通浏览器直接跳转 authorize', s.location.href.includes('/auth/authorize?'), s.location.href);
  const q = qsOf(s.location.href);
  check('redirect_uri 保持普通浏览器回跳', q.get('redirect_uri') === 'http://localhost/', q.get('redirect_uri'));
  check('client_id=agent-monitor', q.get('client_id') === 'agent-monitor');
  check('response_type=code', q.get('response_type') === 'code');
  check('code_challenge_method=S256', q.get('code_challenge_method') === 'S256');
  check('code_challenge 已生成', !!q.get('code_challenge'));
  check('state 已生成', !!q.get('state'));
  check('scope=profile', q.get('scope') === 'profile');
  const pending = s.M.readOauthPending();
  check('pending 已保存且字段齐全', !!pending && !!pending.verifier && pending.state === q.get('state') && pending.redirectUri === 'http://localhost/');
  check('authFlow 保持隐藏', s.doc.getElementById('authFlow').hidden === true);
}

// ---------- 2. Bridge truthy → 05 opening；取消回登录页并清 pending ----------
{
  const beginCalls = [];
  const host = {
    beginUnifiedAuth: (web, deep) => { beginCalls.push({ web, deep }); return true; },
    reconfigure() {}, retry() {},
  };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  const flow = s.doc.getElementById('authFlow');
  check('truthy → opening 态', flow.hidden === false && flow.dataset.state === 'opening', `state=${flow.dataset.state}`);
  check('opening 标题「正在打开统一账号 App…」', s.doc.getElementById('authFlowTitle').textContent === '正在打开统一账号 App…');
  check('opening 说明文案', s.doc.getElementById('authFlowDesc').textContent === '若未安装，将自动切换到网页授权');
  check('truthy 时不直接跳转网页', s.location.href === 'http://localhost/');
  check('deepLink 以 authcenter://authorize 开头', beginCalls[0].deep.startsWith('authcenter://authorize?'));
  const dq = qsOf(beginCalls[0].deep);
  check('deepLink 回调为 agentmonitor://auth/callback', dq.get('redirect_uri') === 'agentmonitor://auth/callback');
  check('webUrl 与 deepLink 同 qs', qsOf(beginCalls[0].web).toString() === dq.toString());
  s.M.cancelFlow();
  check('取消后回登录页', s.doc.getElementById('loginView').hidden === false && flow.hidden === true);
  check('取消后 pending 已清除', !s.M.readOauthPending());
}

// ---------- 3. Bridge falsy / 抛错 → 06 fallback，约 650ms 后自动跳 webUrl ----------
{
  let calls = 0;
  const host = { beginUnifiedAuth: () => { calls++; return false; } };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  const flow = s.doc.getElementById('authFlow');
  check('falsy → fallback 态', flow.dataset.state === 'fallback');
  check('fallback 标题「正在打开网页授权…」', s.doc.getElementById('authFlowTitle').textContent === '正在打开网页授权…');
  const steps = s.doc.getElementById('authFlowSteps').innerHTML;
  check('三步进度：尝试打开 App / 回退网页 / 完成授权',
    steps.includes('尝试打开 App') && steps.includes('回退网页') && steps.includes('完成授权'));
  check('fallback 重试按钮可见', s.doc.getElementById('authFlowRetry').hidden === false);
  check('fallback 立即未跳转', s.location.href === 'http://localhost/');
  await sleep(800);
  check('约 650ms 后自动跳转 webUrl', s.location.href.includes('/auth/authorize?'), s.location.href);

  // 抛错同样走 fallback
  const hostThrow = { beginUnifiedAuth: () => { throw new Error('ActivityNotFoundException'); } };
  const s2 = loadSandbox(hostThrow);
  await s2.M.startUnifiedLogin();
  check('bridge 抛错 → fallback 态', s2.doc.getElementById('authFlow').dataset.state === 'fallback');
}

// ---------- 4. 重试：首次 falsy → fallback，重试 truthy → opening ----------
{
  let calls = 0;
  const host = { beginUnifiedAuth: () => { calls++; return calls >= 2; } };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  check('首次 falsy → fallback', s.doc.getElementById('authFlow').dataset.state === 'fallback');
  await s.M.retryFlow();
  check('重试后 truthy → opening', s.doc.getElementById('authFlow').dataset.state === 'opening');
  const pending = s.M.readOauthPending();
  check('重试重新生成 pending/state', !!pending && pending.state.length > 0);
}

// ---------- 5. 回调成功：07 先展示，token/pending 正确，≥700ms 后进入任务页 ----------
{
  const host = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  const pending = s.M.readOauthPending();
  s.sandbox.window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=code-123&state=' + pending.state);
  await sleep(60);
  const flow = s.doc.getElementById('authFlow');
  check('成功 → success 态先展示', flow.dataset.state === 'success');
  check('success 标题「登录成功」', s.doc.getElementById('authFlowTitle').textContent === '登录成功');
  check('success 账号行展示当前账号', s.doc.getElementById('authFlowSteps').innerHTML.includes('demo-1024'));
  check('token 已保存', s.store.getItem(TOK) === 't-token');
  check('user 已保存', JSON.parse(s.store.getItem(USR) || 'null').name === 'demo-1024');
  check('pending 已清除', !s.M.readOauthPending());
  const tokCall = s.fetchCalls.find((c) => String(c.url).includes('/api/v1/oauth/token'));
  check('存在 token 交换请求', !!tokCall);
  if (tokCall) {
    const body = JSON.parse(tokCall.options.body);
    check('token 请求使用 pending.redirectUri', body.redirect_uri === 'agentmonitor://auth/callback', body.redirectUri);
    check('token 请求使用 code_verifier', body.code_verifier === pending.verifier);
    check('token 请求 code=code-123', body.code === 'code-123');
    check('token 请求 client_id=agent-monitor', body.client_id === 'agent-monitor');
  }
  check('成功后暂未进入任务页（过渡态）', s.doc.getElementById('appView').hidden === true);
  await sleep(800);
  check('≥700ms 后自动进入任务页', s.doc.getElementById('appView').hidden === false);
}

// ---------- 5b. 成功态点「进入任务页」立即进入 ----------
{
  const host = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  const pending = s.M.readOauthPending();
  s.sandbox.window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=code-456&state=' + pending.state);
  await sleep(60);
  check('进入按钮可见', s.doc.getElementById('authFlowEnter').hidden === false);
  s.M.enterApp();
  check('点击进入任务页立即展示', s.doc.getElementById('appView').hidden === false);
}

// ---------- 6. 回调 error → 回登录页「已取消授权」 ----------
{
  const host = { beginUnifiedAuth: () => true };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  const pending = s.M.readOauthPending();
  s.sandbox.window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?error=access_denied&state=' + pending.state);
  await sleep(60);
  check('error 回登录页', s.doc.getElementById('loginView').hidden === false);
  check('错误提示「已取消授权」', s.doc.getElementById('loginErr').textContent === '已取消授权');
  check('error 后 pending 已清除', !s.M.readOauthPending());
}

// ---------- 7. state 不匹配 → 清 pending + 校验失败提示 ----------
{
  const host = { beginUnifiedAuth: () => true };
  const s = loadSandbox(host);
  await s.M.startUnifiedLogin();
  s.sandbox.window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=code-789&state=wrong-state');
  await sleep(60);
  check('state 不匹配回登录页', s.doc.getElementById('loginView').hidden === false);
  check('提示「登录状态校验失败，请重试」', s.doc.getElementById('loginErr').textContent === '登录状态校验失败，请重试');
  check('state 不匹配后 pending 已清除', !s.M.readOauthPending());
}

// ---------- 8. 无 pending → 「没有待完成的统一登录」 ----------
{
  const s = loadSandbox(null);
  s.sandbox.window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=code-xyz&state=abc');
  await sleep(60);
  check('无 pending 回登录页', s.doc.getElementById('loginView').hidden === false);
  check('提示「没有待完成的统一登录」', s.doc.getElementById('loginErr').textContent === '没有待完成的统一登录');
}

// ---------- 9. 旧密码登录仍可用 ----------
{
  const s = loadSandbox(null);
  const nameInput = s.doc.getElementById('nameInput');
  const pwInput = s.doc.getElementById('pwInput');
  nameInput.value = 'demo-1024';
  pwInput.value = 'pw-123';
  const form = s.doc.getElementById('loginForm');
  form._listeners.submit({ preventDefault() {} });
  await sleep(60);
  check('密码登录保存 token', s.store.getItem(TOK) === 't-token');
  check('密码登录进入任务页', s.doc.getElementById('appView').hidden === false);
  const loginCall = s.fetchCalls.find((c) => String(c.url).includes('auth/login'));
  check('存在账号密码登录请求', !!loginCall);
  if (loginCall) {
    const body = JSON.parse(loginCall.options.body);
    check('登录请求携带 name/password', body.name === 'demo-1024' && body.password === 'pw-123');
  }
}

console.log(`\n自检汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
