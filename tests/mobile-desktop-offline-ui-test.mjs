#!/usr/bin/env node
// 手机端「电脑端离线醒目展示」真实浏览器验收（隔离端口 HTTP 18785 / CDP 9255）：
// 用本地 stub 服务提供 mobile.html 与 /api/v1/state，启动本机 Chrome，
// 验证在线 / 离线（有 lastSeenAt）/ 无记录三种顶栏文案与红点醒目样式，
// 以及 2s 自动刷新下在线→离线的切换（含 304 与 unchanged 响应场景）。
// 断言均读取真实 DOM 文本、class 与计算样式，不做静态/占位匹配。
// 截图写入 tmp/offline-evidence（不入库）。运行：node tests/mobile-desktop-offline-ui-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.OFFLINE_MOBILE_EVID || path.resolve(ROOT, 'tmp', 'offline-evidence');
const PORT = Number(process.env.OFFLINE_MOBILE_PORT || 18785);
const CDP_PORT = Number(process.env.OFFLINE_MOBILE_CDP || 9255);
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0] || '';

const RED = 'rgb(220, 38, 38)'; // 与 --red: #dc2626 对齐
const BOLD_WEIGHTS = ['600', '700', '800', 'bold'];

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- stub 数据 ----------
const task = {
  id: 'offline-t1', title: '验证电脑端离线醒目展示', project: 'agent-monitor',
  status: 'running', updatedAt: Date.now() - 1000,
  steps: [{ id: 's1', title: '巡检心跳并止损', agent: '监督者', status: 'doing', startedAtMs: Date.now() - 10 * 60000, estimateMin: 2 }],
  history: [],
};

// mode: online | offline | norecord | legacy-offline | flip-offline
let mode = 'online';
let flip304Sent = false;

function baseBody(over) {
  return Object.assign({
    ok: true, rev: 10, epoch: 'offline-epoch', serverTime: Date.now(), syncedAt: Date.now(),
    lastSeenAt: Date.now(), desktopOnline: true,
    user: { name: '离线测试' },
    state: { tasks: [task], activeCount: 1, totalCount: 1, staleCount: 0, sourceName: 'pc', errors: [] },
  }, over);
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
    return;
  }
  if (u.pathname.startsWith('/__scenario/')) {
    mode = u.pathname.split('/').pop();
    if (mode === 'flip-offline') flip304Sent = false;
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (!u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(404);
    res.end('not found');
    return;
  }

  const send = (code, obj, etag) => {
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
    if (etag) headers.ETag = etag;
    res.writeHead(code, headers);
    res.end(obj == null ? '' : JSON.stringify(obj));
  };

  if (mode === 'server-down') {
    res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: false, error: 'service unavailable' }));
    return;
  }
  if (mode === 'online') {
    send(200, baseBody(), '"etag-online"');
    return;
  }
  if (mode === 'offline') {
    send(200, baseBody({ desktopOnline: false, lastSeenAt: Date.now() - 25000 }), '"etag-offline"');
    return;
  }
  if (mode === 'norecord') {
    send(200, baseBody({ desktopOnline: false, lastSeenAt: 0 }), '"etag-norecord"');
    return;
  }
  if (mode === 'legacy-offline') {
    // 旧服务端：不带 desktopOnline，lastSeenAt 已超过 60 秒新鲜度，应按回退判定为离线。
    const body = baseBody({ lastSeenAt: Date.now() - 90000 });
    delete body.desktopOnline;
    send(200, body, '"etag-legacy"');
    return;
  }
  // flip-offline：第一次条件请求返回 304（沿用已保存的在线状态），第二次返回 unchanged 离线。
  const inm = req.headers['if-none-match'] || '';
  if (!flip304Sent && inm === '"etag-online"') {
    flip304Sent = true;
    send(304, null, '"etag-online"');
    return;
  }
  send(200, baseBody({
    unchanged: true, desktopOnline: false, lastSeenAt: Date.now() - 25000,
    meta: { sourceName: 'pc', errors: [], activeCount: 1, totalCount: 1, staleCount: 0 },
  }), '"etag-offline"');
});

// ---------- CDP 客户端 ----------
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
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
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
  const v = r.result && r.result.result ? r.result.result.value : undefined;
  return v;
}

async function readStatus(cdp) {
  return JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
    const dot = document.getElementById('syncDot');
    const line = dot ? dot.closest('.status-line') : null;
    const txt = document.getElementById('syncText');
    const cs = txt ? getComputedStyle(txt) : null;
    const h1 = document.querySelector('.header h1');
    const banner = document.getElementById('netBanner');
    return {
      text: txt ? txt.textContent : '',
      dotClass: dot ? dot.className : '',
      lineClass: line ? line.className : '',
      color: cs ? cs.color : '',
      weight: cs ? cs.fontWeight : '',
      h1: h1 ? h1.textContent : '',
      bannerHidden: banner ? banner.hidden : true,
      bannerText: banner ? banner.textContent : ''
    };
  })())`));
}

async function shoot(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 2 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  截图: ${path.join(EVID, name)}`);
}

function assertOnline(label, s) {
  check(`${label} 文案为「电脑端在线 · 最近在线 …」`, s.text.includes('电脑端在线') && s.text.includes('最近在线'), JSON.stringify(s));
  check(`${label} 状态点为在线绿色`, s.dotClass.includes('ok') && !s.dotClass.includes('offline'), JSON.stringify(s));
  check(`${label} 顶栏未加离线醒目样式`, !s.lineClass.includes('offline'), JSON.stringify(s));
  check(`${label} 文字非红色`, s.color !== RED, JSON.stringify(s));
}

function assertOffline(label, s, expectNoRecord) {
  if (expectNoRecord) {
    check(`${label} 文案为「电脑端未连接」`, s.text === '电脑端未连接', JSON.stringify(s));
  } else {
    check(`${label} 文案为「电脑端未运行 · 最近在线 …」`, /^电脑端未运行 · 最近在线 /.test(s.text) && /(秒前|分钟前|小时前)$/.test(s.text), JSON.stringify(s));
  }
  check(`${label} 状态点为离线红色`, s.dotClass.includes('offline'), JSON.stringify(s));
  check(`${label} 顶栏加离线醒目样式`, s.lineClass.includes('offline'), JSON.stringify(s));
  check(`${label} 离线文字为红色加粗`, s.color === RED && BOLD_WEIGHTS.includes(s.weight), JSON.stringify(s));
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  console.log(`stub 服务已启动: http://127.0.0.1:${PORT}/`);

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-offline-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--window-size=390,844',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  try {
    const target = await getPageTarget();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = cdpSession(ws);
    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    const base = `http://127.0.0.1:${PORT}/`;
    await cdp('Page.navigate', { url: base });
    await wait(500);
    await evalJs(cdp, 'localStorage.setItem("agent_monitor_token_v1", "tok-offline"); localStorage.setItem("agent_monitor_user_v1", JSON.stringify({ name: "离线测试" })); "ok"');
    await cdp('Page.reload');
    await wait(1000);

    // ---- 1. 在线态 ----
    let s = await readStatus(cdp);
    check('01 顶栏标题为新名「任务进度监控程序」', s.h1 === '任务进度监控程序', JSON.stringify(s));
    assertOnline('01 在线态', s);
    await shoot(cdp, 'mobile-online-390x844.png');

    // ---- 2. 离线（有 lastSeenAt） ----
    await fetch(`${base}__scenario/offline`);
    await wait(2400);
    s = await readStatus(cdp);
    assertOffline('02 离线有记录', s, false);
    await shoot(cdp, 'mobile-offline-390x844.png');

    // ---- 3. 离线无记录 ----
    await fetch(`${base}__scenario/norecord`);
    await wait(2400);
    s = await readStatus(cdp);
    assertOffline('03 离线无记录', s, true);
    await shoot(cdp, 'mobile-norecord-390x844.png');

    // ---- 4. 旧服务端回退：无 desktopOnline，lastSeenAt 超 60 秒 → 离线 ----
    await fetch(`${base}__scenario/legacy-offline`);
    await wait(2400);
    s = await readStatus(cdp);
    assertOffline('04 旧服务端回退离线', s, false);

    // ---- 5. 在线 → 离线：先 304（沿用已保存在线态），再 unchanged 离线 ----
    await fetch(`${base}__scenario/online`);
    await cdp('Page.reload');
    await wait(1000);
    s = await readStatus(cdp);
    assertOnline('05 刷新后回到在线态', s);

    await fetch(`${base}__scenario/flip-offline`);
    await wait(2400); // 第一次条件请求：304，沿用已保存的在线状态
    s = await readStatus(cdp);
    assertOnline('05 304 后仍保持在线（不误报离线）', s);

    await wait(2400); // 第二次请求：unchanged 离线，顶栏应立即切换
    s = await readStatus(cdp);
    assertOffline('05 unchanged 后切换为离线', s, false);

    // ---- 6. 本机到服务器不可达：文案必须明确是服务器连接失败，不冒充电脑端离线 ----
    await fetch(`${base}__scenario/server-down`);
    await wait(2400);
    s = await readStatus(cdp);
    check('06 服务器不可达时顶栏为「无法连接服务器，正在重连…」', s.text === '无法连接服务器，正在重连…', JSON.stringify(s));
    check('06 服务器不可达时不使用含糊的「连接断开」或「电脑端」文案', !/连接断开|电脑端/.test(s.text), JSON.stringify(s));
    check('06 顶部提示条同步说明无法连接服务器', s.bannerHidden === false && s.bannerText === '无法连接服务器，正在自动重连…', JSON.stringify(s));
    await shoot(cdp, 'mobile-server-unreachable-390x844.png');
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

  console.log(`\n离线展示验收汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('离线展示验收异常:', e); try { server.close(); } catch (_) {} process.exit(1); });
