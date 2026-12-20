#!/usr/bin/env node
// 手动终止真实浏览器验收（隔离端口 HTTP 19371 / CDP 19373）：
// 手机 390×844 与桌面 1440×900 均展示「终止任务」→「确认终止 / 取消」两段确认；
// 确认后任务从列表消失、请求打到对应终止接口，同时输出样式截图。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVID = process.env.TERMINATE_UI_EVID || path.resolve(ROOT, 'tmp', 'a1-implementation', 'evidence', 'manual-terminate');
const PORT = Number(process.env.TERMINATE_UI_PORT || 19371);
const CDP_PORT = Number(process.env.TERMINATE_UI_CDP || 19373);
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0] || '';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const now = Date.now();
function freshTasks() {
  return [
    {
      id: 'term-running', title: '统一进度入口与中断判定修复', project: 'agent-monitor', status: 'running',
      activeMs: 8 * 60000, remainingMin: 10, updatedAt: now - 10000, fileMtime: now - 10000,
      summary: '正在补齐手动终止并回归桌面、手机与云端', steps: [
        { id: 's1', title: '完成统一进度 CLI 与测试', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 4 },
        { id: 's2', title: '补齐手动终止并回归', agent: '执行A', status: 'doing', startedAtMs: now - 8 * 60000, estimateMin: 10 },
        { id: 's3', title: '部署与验收', agent: '执行B', status: 'pending', estimateMin: 5 },
      ], history: [{ time: '16:46', text: '开始执行' }],
    },
    {
      id: 'term-other', title: '旧中断记录占位', project: 'agent-monitor', status: 'stalled', stalled: true,
      updatedAt: now - 20 * 60000, fileMtime: now - 20 * 60000, summary: '不再需要，等待手动终止',
      steps: [{ id: 'x', title: '长步骤', agent: '执行A', status: 'doing', startedAtMs: now - 30 * 60000, estimateMin: 5 }], history: [],
    },
  ];
}
let tasks = freshTasks();
let revision = 0;
const received = [];
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  if (u.pathname === '/' || u.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
  }
  if (u.pathname === '/mobile' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
  }
  if (u.pathname === '/api/state') {
    const body = { ok: true, revision: String(++revision), serverTime: Date.now(), syncedAt: Date.now(), tasks, errors: [], activeCount: tasks.filter((t) => t.status === 'running').length, totalCount: tasks.length, staleCount: 0 };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ETag: '"' + body.revision + '"', 'X-Monitor-Revision': body.revision });
    return res.end(JSON.stringify(body));
  }
  if (u.pathname.endsWith('/api/v1/state')) {
    return json(200, { ok: true, serverTime: Date.now(), syncedAt: Date.now(), user: { name: 'demo-1024' }, state: { tasks, revision: String(++revision) } });
  }
  if (u.pathname === '/api/terminate' || u.pathname === '/api/v1/terminate') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let b = {};
      try { b = JSON.parse(raw || '{}'); } catch {}
      received.push({ path: u.pathname, id: b.id, auth: req.headers.authorization || '' });
      const hit = tasks.find((t) => t.id === b.id);
      if (!hit) return json(404, { ok: false, error: 'not found' });
      hit.status = 'terminated'; hit.terminated = true; hit.terminatedAtMs = Date.now();
      revision++;
      return json(200, { ok: true, id: b.id, terminatedAtMs: hit.terminatedAtMs, rev: revision });
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

function cdpSession(ws) {
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  return (method, params = {}) => new Promise((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}
async function getPageTarget() {
  for (let i = 0; i < 50; i++) {
    try { const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl); if (page) return page; } catch {}
    await wait(200);
  }
  throw new Error('CDP 页面目标未就绪');
}
async function evalJs(cdp, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails));
  return r.result && r.result.result ? r.result.result.value : undefined;
}
async function shoot(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 2 });
  const file = path.join(EVID, name);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  console.log(`  截图: ${file}`);
}
async function waitFor(cdp, expr, tries = 40) {
  for (let i = 0; i < tries; i++) { if (await evalJs(cdp, expr)) return true; await wait(150); }
  return false;
}

async function main() {
  if (!CHROME) throw new Error('未找到 Chrome');
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-terminate-chrome-'));
  const chrome = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`, '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--window-size=390,844', 'about:blank'], { stdio: 'ignore' });
  try {
    const target = await getPageTarget();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = cdpSession(ws);
    await cdp('Page.enable'); await cdp('Runtime.enable');
    const base = `http://127.0.0.1:${PORT}`;

    // ---- 手机 390×844：两段确认 + 调用 api/v1/terminate ----
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.navigate', { url: base + '/mobile' });
    await wait(500);
    await evalJs(cdp, `localStorage.setItem('agent_monitor_token_v1','stub-token'); localStorage.setItem('agent_monitor_user_v1', JSON.stringify({name:'demo-1024'})); 'ok'`);
    await cdp('Page.navigate', { url: base + '/mobile' });
    const cardsReady = await waitFor(cdp, 'document.querySelectorAll(\'[data-role="task-card"]\').length === 2');
    check('手机端渲染 2 张任务卡', cardsReady);
    check('手机端进行中任务显示「终止任务」', await evalJs(cdp, '!!document.querySelector(\'[data-terminate="term-running"]\')'));
    await evalJs(cdp, 'document.querySelector(\'[data-terminate="term-running"]\').click(); "ok"');
    await waitFor(cdp, '!!document.querySelector(\'[data-terminate-confirm="term-running"]\')');
    check('手机端点终止后出现「确认终止 / 取消」', await evalJs(cdp, '!!document.querySelector(\'[data-terminate-confirm="term-running"]\') && !!document.querySelector(\'[data-terminate-cancel="term-running"]\')'));
    check('手机端确认按钮文案与提示', await evalJs(cdp, 'document.querySelector(\'[data-terminate-confirm="term-running"]\').innerText.includes("确认终止") && document.body.innerText.includes("终止后该任务会从列表隐藏，电脑端同步生效")'));
    check('手机端确认态无横向溢出', await evalJs(cdp, 'document.documentElement.scrollWidth <= window.innerWidth + 1'));
    await shoot(cdp, 'mobile-confirm.png');
    await evalJs(cdp, 'document.querySelector(\'[data-terminate-confirm="term-running"]\').click(); "ok"');
    const goneM = await waitFor(cdp, 'document.querySelectorAll(\'[data-role="task-card"]\').length === 1 && !document.querySelector(\'[data-terminate="term-running"]\')');
    check('手机端确认后任务从列表消失', goneM);
    const recM = received.find((r) => r.path.endsWith('/api/v1/terminate') && r.id === 'term-running');
    check('手机端请求携带 Bearer token 命中 api/v1/terminate', !!recM && recM.auth === 'Bearer stub-token', JSON.stringify(received));
    check('手机端终止后仅剩 1 张任务卡', await evalJs(cdp, 'document.querySelectorAll(\'[data-role="task-card"]\').length === 1'));
    await shoot(cdp, 'mobile-after.png');

    // ---- 桌面 1440×900：两段确认 + 调用 /api/terminate ----
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.navigate', { url: base + '/' });
    const deskReady = await waitFor(cdp, 'document.querySelectorAll(\'#tasks .task-card\').length === 1 && !!document.querySelector(\'[data-terminate="term-other"]\')');
    check('桌面端列表不显示已终止任务且剩余任务有终止按钮', deskReady);
    await evalJs(cdp, 'document.querySelector(\'[data-terminate="term-other"]\').click(); "ok"');
    await waitFor(cdp, '!!document.querySelector(\'[data-terminate-confirm="term-other"]\')');
    check('桌面端点终止后出现「确认终止 / 取消」', await evalJs(cdp, '!!document.querySelector(\'[data-terminate-confirm="term-other"]\') && !!document.querySelector(\'[data-terminate-cancel="term-other"]\')'));
    check('桌面端确认按钮文案与提示', await evalJs(cdp, 'document.querySelector(\'[data-terminate-confirm="term-other"]\').innerText.includes("确认终止") && document.body.innerText.includes("终止后从列表隐藏，并同步到云端与手机")'));
    await shoot(cdp, 'desktop-confirm.png');
    await evalJs(cdp, 'document.querySelector(\'[data-terminate-confirm="term-other"]\').click(); "ok"');
    const goneD = await waitFor(cdp, 'document.querySelectorAll(\'#tasks .task-card\').length === 0 && document.body.innerText.includes("还没有任务") || (document.querySelectorAll(\'#tasks .task-card\').length === 0)');
    check('桌面端确认后任务从列表消失', goneD);
    const recD = received.find((r) => r.path === '/api/terminate' && r.id === 'term-other');
    check('桌面端请求命中本地 /api/terminate', !!recD, JSON.stringify(received));
    await shoot(cdp, 'desktop-after.png');
  } finally {
    try { chrome.kill(); } catch {}
    try { server.close(); } catch {}
    await wait(250);
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch {}
  }
}
main().then(() => { console.log(`\n手动终止界面验收汇总：PASS ${pass} / FAIL ${fail}`); process.exit(fail ? 1 : 0); }).catch((e) => { console.error(e); process.exit(1); });