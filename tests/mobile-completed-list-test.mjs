#!/usr/bin/env node
// 手机端「最近已完成任务」列表真实浏览器验收（隔离端口 HTTP 18786 / CDP 9256）：
// 真实 Chrome CDP + stub，构造 1 个进行中 + 14 个已完成任务，验证：
// 默认收起 / 展开后恰好 10 项按时间倒序 / 第 11 个及更早不出现 / 计数文案 /
// 轮询刷新后展开状态保持 / 点击已完成任务更新选中与高亮 / 新完成任务到达后列表与计数实时更新；
// 覆盖手机 390×844 与平板 1024×768 视口。断言均读取真实 DOM，不做静态/占位匹配。
// 截图写入 tmp/offline-evidence（不入库）。运行：node tests/mobile-completed-list-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.COMPLETED_MOBILE_EVID || path.resolve(ROOT, 'tmp', 'offline-evidence');
const PORT = Number(process.env.COMPLETED_MOBILE_PORT || 18786);
const CDP_PORT = Number(process.env.COMPLETED_MOBILE_CDP || 9256);
const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0] || '';

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- stub 数据：1 进行中 + 14 已完成（updatedAt 倒序） ----------
const now = Date.now();
const tasks = [];
tasks.push({
  id: 'run-1', title: '进行中任务示例', project: 'agent-monitor', status: 'running',
  updatedAt: now - 5000,
  steps: [{ id: 'c', agent: '监督者', status: 'doing', title: '巡检心跳并止损', startedAtMs: now - 10 * 60000, estimateMin: 2 }],
  history: [],
});
for (let n = 1; n <= 14; n++) {
  // n 越大越新：done-14 为最近完成，done-1 为最早完成。
  const ageMin = (15 - n) * 60000;
  tasks.push({
    id: 'done-' + n, title: '完成任务 ' + n, project: 'agent-monitor', status: 'completed',
    updatedAt: now - ageMin, lastActivityAt: now - ageMin,
    initialEstimateMin: n === 14 ? 12 : (n === 13 ? 6 : 5),
    estimateBasis: n === 13 ? 'backfill' : 'formula',
    estimateBackfill: n === 13,
    actualMin: n === 14 ? 9 : (n === 13 ? 4 : 3),
    steps: [{ id: 'd' + n, agent: '执行A', status: 'done', title: '收尾步骤', estimateMin: 2, actualMin: 3 }],
    history: [],
  });
}
let addedDone = false;
let activeFinished = false;

function body() {
  const activeCount = tasks.filter((t) => t.status === 'running' || t.status === 'planning' || t.status === 'completing' || t.status === 'waiting').length;
  return {
    ok: true, rev: 20, epoch: 'completed-epoch', serverTime: Date.now(), syncedAt: Date.now(),
    lastSeenAt: Date.now(), desktopOnline: true, user: { name: '完成列表测试' },
    state: { tasks: tasks.slice(), activeCount, totalCount: tasks.length, staleCount: 0, sourceName: 'pc', errors: [] },
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
    return;
  }
  if (u.pathname === '/__scenario/add-done') {
    if (!addedDone) {
      addedDone = true;
      tasks.push({
        id: 'done-15', title: '新完成任务 15', project: 'agent-monitor', status: 'completed',
        updatedAt: Date.now(), lastActivityAt: Date.now(),
        steps: [{ id: 'd15', agent: '执行B', status: 'done', title: '收尾步骤', estimateMin: 2, actualMin: 2 }],
        history: [],
      });
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (u.pathname === '/__scenario/finish-active') {
    if (!activeFinished) {
      activeFinished = true;
      const t = tasks.find((x) => x.id === 'run-1');
      t.status = 'completed';
      t.updatedAt = Date.now();
      t.lastActivityAt = Date.now();
      t.steps.forEach((s) => { s.status = 'done'; });
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (!u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(404);
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body()));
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
  return r.result && r.result.result ? r.result.result.value : undefined;
}

async function readCompleted(cdp) {
  return JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
    const box = document.getElementById('completedList');
    const head = box ? box.querySelector('[data-completed-toggle]') : null;
    const items = box ? Array.from(box.querySelectorAll('[data-completed-task]')) : [];
    const detail = document.querySelector('[data-role="task-detail-card"]');
    return {
      hidden: box ? box.hidden : true,
      expanded: head ? head.getAttribute('aria-expanded') : '',
      count: head ? head.querySelector('.completed-count').textContent : '',
      ids: items.map(it => it.getAttribute('data-completed-task')),
      titles: items.map(it => it.querySelector('.completed-item-title').textContent),
      subs: items.map(it => it.querySelector('.completed-item-sub') ? it.querySelector('.completed-item-sub').textContent : ''),
      activeIds: items.filter(it => it.classList.contains('active')).map(it => it.getAttribute('data-completed-task')),
      detailId: detail ? detail.getAttribute('data-id') : '',
      detailTitle: detail ? (detail.querySelector('[data-role="td-title"]') || {}).textContent : ''
    };
  })())`));
}

async function readRail(cdp) {
  return JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
    const heading = document.querySelector('.rail-col .rail-head h2');
    const summary = document.getElementById('railSummary');
    const items = Array.from(document.querySelectorAll('[data-role="rail-task"]'));
    const empty = document.querySelector('#taskRail .rail-empty');
    return {
      heading: heading ? heading.textContent : '',
      summary: summary ? summary.textContent : '',
      ids: items.map(it => it.getAttribute('data-rail-task')),
      titles: items.map(it => (it.querySelector('.rail-title') || {}).textContent || ''),
      emptyText: empty ? empty.textContent : ''
    };
  })())`));
}

async function readTabletLayout(cdp) {
  return JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
    const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }; };
    const rail = document.querySelector('.rail-col');
    const detailCol = document.getElementById('detailCol');
    const detailCard = document.querySelector('[data-role="task-detail-card"]');
    const completed = document.getElementById('completedList');
    const items = completed ? completed.querySelector('.completed-items') : null;
    const cs = items ? getComputedStyle(items) : null;
    return {
      rail: rect(rail), detailCol: rect(detailCol), detailCard: rect(detailCard), completed: rect(completed), items: rect(items),
      itemsOverflowY: cs ? cs.overflowY : '', itemsMaxHeight: cs ? cs.maxHeight : '',
      railDisplay: rail ? getComputedStyle(rail).display : '',
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight
    };
  })())`));
}

async function shoot(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 2 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  截图: ${path.join(EVID, name)}`);
}

// 移动端内部列表是固定高度滚动容器（document 本身不滚动），用加高视口截图完整展示展开后的 10 项与底部（不出现更早任务）。
async function shootTall(cdp, w, h, mobile, name) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
  await wait(600);
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 1 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  加高视口整列表截图: ${path.join(EVID, name)}`);
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  console.log(`stub 服务已启动: http://127.0.0.1:${PORT}/`);

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-completed-chrome-'));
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
    await evalJs(cdp, 'localStorage.setItem("agent_monitor_token_v1", "tok-completed"); localStorage.setItem("agent_monitor_user_v1", JSON.stringify({ name: "完成列表测试" })); "ok"');
    await cdp('Page.reload');
    await wait(1000);

    // ---- 1. 默认收起 ----
    let c = await readCompleted(cdp);
    check('01 已完成列表区块可见（未隐藏）', c.hidden === false, JSON.stringify(c));
    check('01 默认收起（aria-expanded=false，无列表项）', c.expanded === 'false' && c.ids.length === 0, JSON.stringify(c));
    check('01 计数文案「最近 10 个 / 共 14 个」', c.count === '最近 10 个 / 共 14 个', JSON.stringify(c));
    await shoot(cdp, 'mobile-completed-collapsed-390x844.png');

    // ---- 2. 展开：恰好 10 项、按时间倒序、第 11 个及更早不出现 ----
    await evalJs(cdp, 'document.querySelector("[data-completed-toggle]").click(); "ok"');
    await wait(300);
    c = await readCompleted(cdp);
    const expectTop10 = ['done-14', 'done-13', 'done-12', 'done-11', 'done-10', 'done-9', 'done-8', 'done-7', 'done-6', 'done-5'];
    check('02 展开后恰好 10 项', c.ids.length === 10, JSON.stringify(c.ids));
    check('02 按最近更新时间倒序', c.ids.join(',') === expectTop10.join(','), JSON.stringify(c.ids));
    check('02 第 11 个及更早任务不出现', !c.ids.includes('done-4') && !c.ids.includes('done-1'), JSON.stringify(c.ids));
    check('02 计数文案保持「最近 10 个 / 共 14 个」', c.count === '最近 10 个 / 共 14 个', JSON.stringify(c));
    check('02 已完成任务显示预估与实际用时', /预估 12 分/.test(c.subs[0]) && /实际 9 分/.test(c.subs[0]), c.subs[0]);
    check('02 已完成补估任务显示补估与实际用时', /补估 6 分/.test(c.subs[1]) && /实际 4 分/.test(c.subs[1]), c.subs[1]);
    await shoot(cdp, 'mobile-completed-expanded-390x844.png');
    await shootTall(cdp, 390, 2600, true, 'mobile-completed-expanded-390x844-tall.png');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await wait(500);

    // ---- 3. 轮询刷新后展开状态保持 ----
    await wait(2400);
    c = await readCompleted(cdp);
    check('03 2s 轮询刷新后仍保持展开', c.expanded === 'true' && c.ids.length === 10, JSON.stringify(c));

    // ---- 4. 点击已完成任务：选中/高亮更新，概览与详情保持 ----
    await evalJs(cdp, 'document.querySelector(\'[data-completed-task="done-14"]\').click(); "ok"');
    await wait(300);
    c = await readCompleted(cdp);
    check('04 点击后详情切换到该已完成任务', c.detailId === 'done-14' && c.detailTitle === '完成任务 14', JSON.stringify(c));
    check('04 该列表项处于选中高亮', c.activeIds.includes('done-14'), JSON.stringify(c.activeIds));
    await evalJs(cdp, 'document.querySelector("[data-completed-toggle]").click(); "ok"');
    await wait(250);
    c = await readCompleted(cdp);
    check('04 再次点击可收起已完成列表', c.expanded === 'false' && c.ids.length === 0, JSON.stringify(c));
    await evalJs(cdp, 'document.querySelector("[data-completed-toggle]").click(); "ok"');
    await wait(250);
    c = await readCompleted(cdp);
    check('04 再次点击可重新展开', c.expanded === 'true' && c.ids.length === 10, JSON.stringify(c));

    // ---- 5. 平板视口 1024×768 ----
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false });
    await wait(300);
    c = await readCompleted(cdp);
    check('05 平板视口下列表可见且展开', c.hidden === false && c.expanded === 'true' && c.ids.length === 10, JSON.stringify(c));
    check('05 平板计数文案「最近 10 个 / 共 14 个」', c.count === '最近 10 个 / 共 14 个', JSON.stringify(c));
    const layout = await readTabletLayout(cdp);
    check('05 平板恢复左列任务、右列详情两栏布局', layout.railDisplay === 'flex' && layout.rail && layout.detailCard &&
      layout.rail.width >= 250 && layout.detailCard.width >= 480 && layout.detailCard.left >= layout.rail.right + 8,
      JSON.stringify(layout));
    check('05 已完成面板留在左列，不抢占右侧详情宽度', layout.completed && layout.detailCol &&
      layout.completed.right <= layout.detailCol.left - 8 && layout.completed.bottom <= layout.detailCol.bottom + 1,
      JSON.stringify(layout));
    check('05 展开的已完成列表在左列内部滚动，详情保持完整高度', layout.itemsOverflowY === 'auto' &&
      layout.itemsMaxHeight !== 'none' && layout.detailCard && layout.detailCard.height >= 500,
      JSON.stringify(layout));
    await shoot(cdp, 'tablet-completed-expanded-1024x768.png');
    await shootTall(cdp, 1024, 2200, false, 'tablet-completed-expanded-1024x768-tall.png');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false });
    await wait(500);

    // ---- 6. 新完成任务到达：列表与计数实时更新 ----
    await fetch(`${base}__scenario/add-done`);
    await wait(2400);
    c = await readCompleted(cdp);
    check('06 新完成任务后计数「最近 10 个 / 共 15 个」', c.count === '最近 10 个 / 共 15 个', JSON.stringify(c));
    check('06 列表仍为 10 项且包含最新完成任务', c.ids.length === 10 && c.ids.includes('done-15'), JSON.stringify(c.ids));
    check('06 刷新后展开状态保持', c.expanded === 'true', JSON.stringify(c));

    // ---- 7. 全部任务完成后：进行中区域只显示空态，不与已完成列表重复 ----
    await fetch(`${base}__scenario/finish-active`);
    await wait(2400);
    const rail = await readRail(cdp);
    c = await readCompleted(cdp);
    check('07 全部完成后进行中区域为空态且不混入已完成任务', rail.heading === '进行中任务' && rail.summary === '0 个进行中' && rail.ids.length === 0 && rail.emptyText === '暂无进行中任务', JSON.stringify(rail));
    check('07 全部完成后已完成计数「最近 10 个 / 共 16 个」', c.count === '最近 10 个 / 共 16 个', JSON.stringify(c));
    check('07 全部完成后已完成列表仍为 10 项且可收起', c.ids.length === 10 && c.ids.includes('run-1') && c.expanded === 'true', JSON.stringify(c));
    await shoot(cdp, 'tablet-all-done-completed-expanded-1024x768.png');
    await evalJs(cdp, 'document.querySelector("[data-completed-toggle]").click(); "ok"');
    await wait(250);
    c = await readCompleted(cdp);
    check('07 全部完成后已完成列表点击可收起', c.expanded === 'false' && c.ids.length === 0, JSON.stringify(c));
    await shoot(cdp, 'tablet-all-done-completed-collapsed-1024x768.png');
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

  console.log(`\n完成列表验收汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('完成列表验收异常:', e); try { server.close(); } catch (_) {} process.exit(1); });
