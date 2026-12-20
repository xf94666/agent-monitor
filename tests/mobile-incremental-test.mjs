#!/usr/bin/env node
// 手机端增量同步真实浏览器验收（隔离端口 HTTP 18782 / CDP 9252）：
// 全量 → 304 → since 增量合并 upsert/delete → unchanged 不重绘 → needFull/epoch 变化 → 旧服务端全量兼容。
// 运行：node tests/mobile-incremental-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.MOBILE_INC_PORT || 18782);
const CDP_PORT = Number(process.env.MOBILE_INC_CDP || 9252);
const CHROME = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean).find((p) => fs.existsSync(p));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}

const now = () => Date.now();
function mkTask(id, title, status = 'completed') {
  return { id, title, project: 'agent-monitor', status, updatedAt: now() - 1000, steps: [], history: [] };
}
const user = { id: 'u1', name: '增量用户', role: 'admin', mustChangePassword: false };
let serverMode = 'v2';
let rev = 1;
let epoch = 'epoch-1';
let tasks = [mkTask('t1', '原始任务一'), mkTask('t2', '待删除任务')];
let forceUnchangedOnce = false;
let nextDelta = null;
const requests = [];
const etagFor = () => '"' + epoch + '-' + rev + '"';

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
    return;
  }
  if (!u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{"ok":false}');
    return;
  }
  const rec = {
    url: req.url,
    since: u.searchParams.get('since'),
    epoch: u.searchParams.get('epoch'),
    inm: req.headers['if-none-match'] || '',
  };
  requests.push(rec);
  const send = (code, obj, extra = {}) => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra };
    res.writeHead(code, headers);
    res.end(obj == null ? '' : JSON.stringify(obj));
  };
  if (serverMode === 'legacy') {
    send(200, { ok: true, serverTime: now(), syncedAt: now(), user, state: { tasks } });
    return;
  }
  const base = { ok: true, rev, epoch, serverTime: now(), syncedAt: now(), lastSeenAt: now(), user };
  const headers = { ETag: etagFor(), 'X-Monitor-Rev': String(rev), 'X-Monitor-Epoch': epoch };
  if (rec.since === null) {
    if (rec.inm && rec.inm === etagFor()) { send(304, null, headers); return; }
    send(200, { ...base, state: { tasks, activeCount: tasks.filter((t) => ['planning', 'running', 'waiting', 'completing'].includes(t.status)).length, totalCount: tasks.length, staleCount: 0, sourceName: 'pc', errors: [] } }, headers);
    return;
  }
  if (rec.epoch !== epoch || Number(rec.since) > rev) {
    send(200, { ...base, needFull: true, state: { tasks, activeCount: 0, totalCount: tasks.length, staleCount: 0, sourceName: 'pc', errors: [] } }, headers);
    return;
  }
  if (Number(rec.since) === rev) {
    if (forceUnchangedOnce) {
      forceUnchangedOnce = false;
      send(200, { ...base, unchanged: true, meta: { sourceName: 'pc', errors: [], activeCount: 0, totalCount: tasks.length, staleCount: 0 } }, headers);
      return;
    }
    if (rec.inm && rec.inm === etagFor()) { send(304, null, headers); return; }
    send(304, null, headers);
    return;
  }
  if (nextDelta) {
    const d = nextDelta;
    nextDelta = null;
    send(200, { ...base, delta: true, upsert: d.upsert, delete: d.delete, meta: { sourceName: 'pc', errors: [], activeCount: 0, totalCount: tasks.length, staleCount: 0 } }, headers);
    return;
  }
  send(200, { ...base, delta: true, upsert: [], delete: [], meta: { sourceName: 'pc', errors: [], activeCount: 0, totalCount: tasks.length, staleCount: 0 } }, headers);
});

function cdpSession(ws) {
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
  };
  return (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function getPageTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) {}
    await wait(150);
  }
  throw new Error('CDP 页面目标未就绪');
}
async function evalJs(cdp, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  return r.result && r.result.result ? r.result.result.value : undefined;
}
const cards = (cdp) => evalJs(cdp, 'JSON.parse(JSON.stringify(Array.from(document.querySelectorAll(\'[data-role="task-card"]\')).map(el => el.getAttribute("data-id"))))');
const titles = (cdp) => evalJs(cdp, 'JSON.stringify(Array.from(document.querySelectorAll(\'[data-role="task-card"]\')).map(el => el.innerText))');

async function main() {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-mobile-inc-'));
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`,
    '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });
  let ws = null;
  try {
    const target = await getPageTarget();
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = cdpSession(ws);
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    const base = `http://127.0.0.1:${PORT}/`;
    await cdp('Page.navigate', { url: base });
    await wait(500);
    await evalJs(cdp, 'localStorage.setItem("agent_monitor_token_v1", "tok-inc"); localStorage.setItem("agent_monitor_user_v1", JSON.stringify({ name: "增量用户" })); "ok"');
    await cdp('Page.reload');
    await wait(900);

    await (async () => {
      const r = requests.find((x) => x.since === null);
      check('首次无 token 缓存时请求全量 state', !!r, JSON.stringify(requests));
      const ids = await cards(cdp);
      check('全量渲染 2 张任务卡', ids.length === 2 && ids.includes('t1') && ids.includes('t2'), JSON.stringify(ids));
      const text = await titles(cdp);
      check('全量任务标题正确', text.includes('原始任务一') && text.includes('待删除任务'), text);
    })();

    await wait(2300);
    await (async () => {
      const r = requests[requests.length - 1];
      check('后续请求携带 since=1 与 epoch', r && r.since === '1' && r.epoch === epoch, JSON.stringify(r));
      check('后续请求携带 If-None-Match', r && r.inm === etagFor(), JSON.stringify(r));
      const etagReq = requests.find((x) => x.since === '1');
      check('已发出增量条件请求', !!etagReq, JSON.stringify(requests));
    })();

    // 304 不重绘：记录 list 直接子节点变化次数
    await evalJs(cdp, 'window.__listMuts = 0; window.__obs = new MutationObserver(function(ms){ window.__listMuts += ms.length; }); window.__obs.observe(document.getElementById("list"), { childList: true }); "ok"');
    await wait(2300);
    const muts304 = await evalJs(cdp, 'window.__listMuts');
    check('304 响应不重绘任务列表', muts304 === 0, 'muts=' + muts304);

    // 进入增量：服务端 rev2，t1 更新、t2 删除、t3 新增
    const t1New = mkTask('t1', '更新后的任务一');
    const t3New = mkTask('t3', '新增任务三');
    tasks = [t1New, t3New];
    rev = 2;
    nextDelta = { upsert: [t1New, t3New], delete: ['t2'] };
    await wait(2500);
    await (async () => {
      const r = requests[requests.length - 1];
      const deltaReq = requests.find((x) => x.since === '1' && x.epoch === epoch);
      check('增量请求仍带旧 since=1 与 epoch', !!deltaReq, JSON.stringify(requests));
      const ids = await cards(cdp);
      check('增量合并后为 t1 + t3（t2 已删除）', ids.length === 2 && ids.includes('t1') && ids.includes('t3') && !ids.includes('t2'), JSON.stringify(ids));
      const text = await titles(cdp);
      check('增量更新了 t1 标题并新增 t3', text.includes('更新后的任务一') && text.includes('新增任务三') && !text.includes('待删除任务'), text);
      let nextReq = null;
      for (let i = 0; i < 20 && !nextReq; i++) {
        await wait(200);
        nextReq = requests.find((x) => x.since === '2' && x.epoch === epoch);
      }
      check('增量后下一次请求使用 since=2 与新 ETag', !!nextReq && nextReq.inm === etagFor(), JSON.stringify(nextReq || requests[requests.length - 1]));
    })();

    // unchanged 响应不重绘
    await evalJs(cdp, 'window.__listMuts = 0; "ok"');
    forceUnchangedOnce = true;
    await wait(2400);
    const mutsUnchanged = await evalJs(cdp, 'window.__listMuts');
    check('unchanged 响应不重绘任务列表', mutsUnchanged === 0, 'muts=' + mutsUnchanged);
    const idsAfterUnchanged = await cards(cdp);
    check('unchanged 后任务仍完整', idsAfterUnchanged.length === 2 && idsAfterUnchanged.includes('t1') && idsAfterUnchanged.includes('t3'), JSON.stringify(idsAfterUnchanged));

    // epoch 变化 needFull：全量替换
    epoch = 'epoch-2';
    rev = 3;
    tasks = [mkTask('t4', '新纪元任务')];
    await wait(2500);
    await (async () => {
      const needReq = requests.find((x) => x.since === '2' && x.epoch === 'epoch-1');
      check('epoch 变化前请求带旧 epoch', !!needReq, JSON.stringify(requests));
      const ids = await cards(cdp);
      check('needFull 后全量替换为新任务 t4', ids.length === 1 && ids[0] === 't4', JSON.stringify(ids));
      const text = await titles(cdp);
      check('needFull 新任务标题正确', text.includes('新纪元任务') && !text.includes('更新后的任务一'), text);
      await wait(2300);
      const r = requests[requests.length - 1];
      check('needFull 后请求切换为新 epoch 与 since=3', r && r.epoch === 'epoch-2' && r.since === '3', JSON.stringify(r));
    })();

    // 旧服务端兼容：返回无 rev/epoch 的旧全量结构
    serverMode = 'legacy';
    tasks = [mkTask('old1', '旧服务端任务')];
    await wait(2500);
    await (async () => {
      const ids = await cards(cdp);
      check('旧服务端全量响应正常渲染', ids.length === 1 && ids[0] === 'old1', JSON.stringify(ids));
      await wait(2300);
      const r = requests[requests.length - 1];
      check('旧服务端下不再携带 since/epoch/条件请求', r && r.since === null && r.epoch === null && r.inm === '', JSON.stringify(r));
    })();
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    chrome.kill();
    await wait(200);
    server.close();
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`\nmobile-incremental-test 汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}
main().catch((e) => { console.error('mobile-incremental-test 异常:', e); try { server.close(); } catch (_) {} process.exit(1); });