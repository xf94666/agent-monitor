#!/usr/bin/env node
// 桌面端「已完成任务历史只保留最近 10 个、可收起/展开」真实行为验收：
// headless Chrome + CDP + 动态端口 stub（不读写生产台账），构造 1 个进行中 + 14 个已完成任务，
// 验证：默认收起、展开恰好 10 行、旧任务不在页面、计数文案准确、收起生效、轮询刷新后展开状态保持、进行中优先。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVID = path.resolve(ROOT, 'tmp', 'rename-evidence');
const PORT = Number(process.env.COMPLETED_LIMIT_PORT || 19382);
const CDP_PORT = Number(process.env.COMPLETED_LIMIT_CDP || 19383);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

const NOW = Date.now();
function activeTask() {
  return {
    id: 'act-1', title: '进行中的唯一任务', project: 'agent-monitor', conversation: '',
    status: 'running', summary: '', updatedAt: NOW, lastActivityAt: NOW, fileMtime: NOW,
    steps: [{ id: 's1', title: '正在推进的步骤', agent: '执行A', status: 'doing', startedAtMs: NOW - 8 * 60000, estimateMin: 10 }],
    history: [],
  };
}
function doneTask(i) {
  return {
    id: `done-${i}`, title: `已完成任务 ${i}`, project: 'agent-monitor', conversation: '',
    status: 'completed', summary: '', updatedAt: NOW - i * 60000, lastActivityAt: NOW - i * 60000,
    completedAt: new Date(NOW - i * 60000).toISOString(),
    steps: [{ id: `d${i}`, title: '完成步骤', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 4 }],
    history: [],
  };
}
const tasks = [activeTask(), ...Array.from({ length: 14 }, (_, k) => doneTask(k + 1))];
const omittedIds = Array.from({ length: 4 }, (_, k) => `done-${11 + k}`); // 第 11~14 个旧任务

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/' || u.pathname === '/index.html') {
    const html = fs.readFileSync(path.join(ROOT, 'index.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } else if (u.pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ tasks, errors: [], serverTime: NOW }));
  } else {
    res.writeHead(404); res.end('not found');
  }
});

async function getPageTarget() {
  for (let i = 0; i < 50; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await wait(200);
  }
  throw new Error('CDP 页面目标未就绪');
}

function cdpSession(ws) {
  let nextId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  return (method, params = {}) => new Promise((resolve) => { const id = ++nextId; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
}
async function evalJs(cdp, expr) {
  const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails));
  return r.result && r.result.result ? r.result.result.value : undefined;
}

async function main() {
  if (!CHROME) throw new Error('未找到 Chrome');
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-completed-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`, '--disable-gpu', '--no-first-run',
    '--no-default-browser-check', '--hide-scrollbars', '--window-size=1440,900', 'about:blank',
  ], { stdio: 'ignore' });

  try {
    const target = await getPageTarget();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    const cdp = cdpSession(ws);
    await cdp('Page.enable'); await cdp('Runtime.enable');

    await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await wait(900);

    const panelSel = '[data-role="completed-panel"]';
    const stateExpr = `(() => {
      const panel = document.querySelector('${panelSel}');
      if (!panel) return { missing: true };
      const body = panel.querySelector('[data-role="completed-body"]');
      const toggle = panel.querySelector('[data-role="completed-toggle"]');
      return {
        missing: false,
        label: toggle ? toggle.innerText.replace(/\\s+/g, ' ') : '',
        expanded: toggle ? toggle.getAttribute('aria-expanded') : null,
        bodyHidden: body ? body.hidden : null,
        rowCount: body ? body.querySelectorAll('.done-row').length : 0,
        firstCard: (document.querySelector('.task-card') || {}).getAttribute ? document.querySelector('.task-card').getAttribute('data-task-id') : '',
        bodyText: body ? body.innerText : '',
      };
    })()`;

    // 1) 默认收起：面板存在、正文隐藏、计数文案准确、进行中任务优先。
    const s0 = await evalJs(cdp, stateExpr);
    check('面板存在且默认收起（body hidden / aria-expanded=false）', !s0.missing && s0.bodyHidden === true && s0.expanded === 'false', JSON.stringify(s0));
    check('计数文案「最近 10 个 / 共 14 个」', s0.label === '已完成任务（最近 10 个 / 共 14 个）', s0.label);
    check('进行中任务排在最前', s0.firstCard === 'act-1', s0.firstCard);

    // 2) 收起状态下旧任务（第 11 个及以后）不在页面 DOM。
    const omittedAbsentCollapsed = await evalJs(cdp, `(${JSON.stringify(omittedIds)}).every((id) => !document.body.innerText.includes(id))`);
    check('收起时第 11~14 个旧任务不在页面', omittedAbsentCollapsed === true, omittedIds.join(','));

    const shot1 = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 1 });
    const shot1File = path.join(EVID, 'desktop-completed-collapsed.png');
    fs.writeFileSync(shot1File, Buffer.from(shot1.result.data, 'base64'));
    console.log('  截图: ' + shot1File);

    // 3) 展开：恰好 10 行，旧任务仍不在页面。
    await evalJs(cdp, `document.querySelector('[data-role="completed-toggle"]').click(); 'ok'`);
    await wait(250);
    const s1 = await evalJs(cdp, stateExpr);
    check('展开后正文可见（body 未隐藏 / aria-expanded=true）', s1.bodyHidden === false && s1.expanded === 'true', JSON.stringify(s1));
    check('展开后恰好 10 行已完成任务', s1.rowCount === 10, `rowCount=${s1.rowCount}`);
    const omittedAbsentExpanded = await evalJs(cdp, `(${JSON.stringify(omittedIds)}).every((id) => !document.body.innerText.includes(id))`);
    check('展开后第 11~14 个旧任务仍不在页面', omittedAbsentExpanded === true, omittedIds.join(','));

    const shot2 = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 1 });
    const shot2File = path.join(EVID, 'desktop-completed-expanded.png');
    fs.writeFileSync(shot2File, Buffer.from(shot2.result.data, 'base64'));
    console.log('  截图: ' + shot2File);
    // 整页长图：一屏截不全 10 行，留整页证据证明展开后恰好 10 行且更早任务未出现。
    const lm = await cdp('Page.getLayoutMetrics');
    const cs = (lm.result && (lm.result.cssContentSize || lm.result.contentSize)) || { width: 1440, height: 900 };
    const shotFull = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: cs.width, height: cs.height, scale: 1 } });
    const shotFullFile = path.join(EVID, 'desktop-completed-expanded-full.png');
    fs.writeFileSync(shotFullFile, Buffer.from(shotFull.result.data, 'base64'));
    console.log('  整页截图: ' + shotFullFile);

    // 4) 等待下一轮 2 秒轮询重绘，展开状态保持，进行中仍优先。
    await wait(2200);
    const s2 = await evalJs(cdp, stateExpr);
    check('2 秒轮询刷新后展开状态保持', s2.bodyHidden === false && s2.expanded === 'true', JSON.stringify(s2));
    check('轮询刷新后仍恰好 10 行', s2.rowCount === 10, `rowCount=${s2.rowCount}`);
    check('轮询刷新后进行中任务仍排最前', s2.firstCard === 'act-1', s2.firstCard);

    // 5) 再次收起生效。
    await evalJs(cdp, `document.querySelector('[data-role="completed-toggle"]').click(); 'ok'`);
    await wait(250);
    const s3 = await evalJs(cdp, stateExpr);
    check('再次点击后收起生效（body hidden / aria-expanded=false）', s3.bodyHidden === true && s3.expanded === 'false', JSON.stringify(s3));

    console.log(`已完成任务限额验收汇总：PASS ${pass} / FAIL ${fail}`);
  } finally {
    chrome.kill();
    server.close();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
