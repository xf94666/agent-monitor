#!/usr/bin/env node
// 「极速」标签真实行为验收：
// 1) 真实 progress CLI：--fast 写入 fastParallel=true；普通任务不写；标题含「极速并行」也能识别。
// 2) 真实 monitor.mjs：/api/state 归一化 fastParallel 与去后缀 displayTitle。
// 3) 真实 Chrome CDP：桌面 1440×900 / 手机 390×844 / 平板 1024×768 均只在任务标题后显示「极速」，
//    普通任务无标签，步骤行不重复显示，不显示「极速模式」，无横向溢出，并输出截图证据。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVID = path.resolve(ROOT, 'tmp', 'fast-badge-evidence');
const CLI = path.join(ROOT, 'scripts', 'progress.mjs');
const MONITOR = path.join(ROOT, 'monitor.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
].filter(Boolean);
const CHROME = CHROME_CANDIDATES.find((p) => fs.existsSync(p)) || CHROME_CANDIDATES[0] || '';

let pass = 0, fail = 0;
const failures = [];
function check(ok, name, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; failures.push(`${name} — ${detail}`); console.log(`FAIL  ${name} — ${detail}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'am-fast-badge-'));
const cliEnv = { ...process.env, QB_AGENT_MONITOR_DIR: tmp };
delete cliEnv.AGENT_MONITOR_TASK_ID;
delete cliEnv.AGENT_MONITOR_CONVERSATION;
delete cliEnv.AGENT_MONITOR_SOURCE_APP;
delete cliEnv.DOUBAO_OFFICE_APP_ID;
delete cliEnv.DOUBAO_OFFICE_AGENT_NAME;
function cli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { env: cliEnv, encoding: 'utf8' });
}
function readTask(id) {
  return JSON.parse(fs.readFileSync(path.join(tmp, 'tasks', `${id}.json`), 'utf8'));
}

async function waitJson(url) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch (e) { /* wait */ }
    await wait(150);
  }
  throw new Error('等待接口超时: ' + url);
}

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
async function getPageTarget(port) {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch (e) { /* wait */ }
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
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  const file = path.join(EVID, name);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  console.log('  截图: ' + file);
}
async function waitFor(cdp, expr, timeoutMs = 10000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await evalJs(cdp, expr)) return true;
    await wait(150);
  }
  return false;
}

async function main() {
  if (!CHROME) throw new Error('未找到 Chrome');
  fs.mkdirSync(EVID, { recursive: true });

  // ---------- 1. 真实 progress CLI ----------
  // 先创建普通/旧任务，最后创建 fast-task，确保进行中主任务是它。
  check(cli(['start', '普通任务', '--id', 'normal-task', '--step', '分析需求']).status === 0, 'CLI 创建普通任务成功');
  check(cli(['start', '标题带极速并行任务（极速并行）', '--id', 'title-fast', '--step', '标题识别']).status === 0, 'CLI 创建标题含极速并行任务成功');
  check(cli(['start', '仅标记任务', '--id', 'tag-fast', '--fast', '--step', '标记识别']).status === 0, 'CLI 创建 --fast 任务成功');
  check(cli(['start', '已完成普通任务', '--id', 'done-normal', '--step', '完成']).status === 0, 'CLI 创建已完成普通任务成功');
  check(cli(['step', 's1', 'done', '--task', 'done-normal']).status === 0, 'CLI 收尾已完成普通任务成功');
  check(cli(['start', '已完成极速任务（极速并行）', '--id', 'done-fast', '--fast', '--step', '完成']).status === 0, 'CLI 创建已完成极速任务成功');
  check(cli(['step', 's1', 'done', '--task', 'done-fast']).status === 0, 'CLI 收尾已完成极速任务成功');
  check(cli(['start', '极速并行页面方案（极速并行）', '--id', 'fast-task', '--fast', '--step', '正在实现页面', '--step', '待验证']).status === 0, 'CLI 创建 --fast 主任务成功');

  const rawFast = readTask('fast-task');
  const rawTag = readTask('tag-fast');
  const rawNormal = readTask('normal-task');
  const rawTitle = readTask('title-fast');
  check(rawFast.fastParallel === true, 'CLI --fast 写入 fastParallel=true', JSON.stringify(rawFast.fastParallel));
  check(!('fastParallel' in rawNormal), 'CLI 普通任务不写 fastParallel', JSON.stringify(rawNormal.fastParallel));
  check(!('fastParallel' in rawTitle) && /极速并行/.test(rawTitle.title), 'CLI 标题识别不依赖 fastParallel 字段');
  check(rawTag.fastParallel === true, 'CLI --fast 标记任务写入 fastParallel=true');

  // ---------- 2. 真实 monitor.mjs ----------
  const monitorPort = await freePort();
  const monitor = spawn(process.execPath, [MONITOR], {
    env: {
      ...process.env,
      QB_AGENT_MONITOR_DIR: tmp,
      QB_MONITOR_PORT: String(monitorPort),
      QB_MONITOR_NO_WINDOW: '1',
      QB_MONITOR_NO_PROGRESS_MS: String(30 * 60 * 1000),
      QB_MONITOR_STALL_MS: String(120 * 60 * 1000),
    },
    stdio: 'ignore',
  });
  const server = http.createServer();
  let chrome = null;
  let cdp = null;
  try {
    const state = await waitJson(`http://127.0.0.1:${monitorPort}/api/state`);
    const byId = Object.fromEntries((state.tasks || []).map((t) => [t.id, t]));
    check(byId['fast-task'] && byId['fast-task'].fastParallel === true, 'monitor 归一化 --fast 任务 fastParallel=true');
    check(byId['fast-task'] && byId['fast-task'].displayTitle === '极速并行页面方案', 'monitor 去掉标题末尾（极速并行）后缀', byId['fast-task'] && byId['fast-task'].displayTitle);
    check(byId['fast-task'] && byId['fast-task'].title === '极速并行页面方案（极速并行）', 'monitor 保留原始 title 不破坏数据');
    check(byId['title-fast'] && byId['title-fast'].fastParallel === true && byId['title-fast'].displayTitle === '标题带极速并行任务', 'monitor 标题含极速并行也识别并去后缀');
    check(byId['tag-fast'] && byId['tag-fast'].fastParallel === true, 'monitor 标记任务 fastParallel=true');
    check(byId['normal-task'] && byId['normal-task'].fastParallel === false && byId['normal-task'].displayTitle === '普通任务', 'monitor 普通任务 fastParallel=false 且标题不变');
    check(byId['done-fast'] && byId['done-fast'].status === 'completed' && byId['done-fast'].fastParallel === true, 'monitor 已完成极速任务仍保留极速标记');

    // 给桌面/移动端页面用的统一 stub（真实 monitor 任务数据，不读写生产台账）
    const apiState = state;
    const cloudState = {
      ok: true, serverTime: Date.now(), syncedAt: Date.now(), lastSeenAt: Date.now(), desktopOnline: true,
      user: { name: '演示用户' },
      state: { tasks: state.tasks || [], activeCount: (state.tasks || []).filter((t) => t.status === 'running').length, totalCount: (state.tasks || []).length, staleCount: 0, sourceName: 'pc', errors: [] },
    };
    server.on('request', (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const htmlHeaders = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };
      if (u.pathname === '/' || u.pathname === '/index.html') {
        res.writeHead(200, htmlHeaders);
        res.end(fs.readFileSync(path.join(ROOT, 'index.html')));
        return;
      }
      if (u.pathname === '/mobile.html') {
        res.writeHead(200, htmlHeaders);
        res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
        return;
      }
      if (u.pathname === '/api/state') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(apiState));
        return;
      }
      if (u.pathname.endsWith('/api/v1/state')) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(cloudState));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const webPort = server.address().port;

    // ---------- 3. 真实 Chrome CDP ----------
    const cdpPort = await freePort();
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-fast-badge-chrome-'));
    chrome = spawn(CHROME, [
      '--headless=new', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`,
      '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
      '--window-size=1440,900', 'about:blank',
    ], { stdio: 'ignore' });
    const target = await getPageTarget(cdpPort);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = cdpSession(ws);
    await cdp('Page.enable');
    await cdp('Runtime.enable');

    // 3a. 桌面 1440x900
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${webPort}/` });
    check(await waitFor(cdp, `document.querySelectorAll('.task-card').length >= 2 && !!document.querySelector('.fast-badge')`), '桌面页面加载完成并出现极速标签');
    await evalJs(cdp, `(() => { const b = document.querySelector('[data-role="completed-toggle"]'); if (b && b.getAttribute('aria-expanded') === 'false') b.click(); return 'ok'; })()`);
    await wait(350);
    const desk = JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const cards = Array.from(document.querySelectorAll('.task-card'));
      const cardInfo = cards.map((c) => {
        const h = c.querySelector('.task-title');
        return {
          id: c.getAttribute('data-task-id'),
          titleText: h ? norm(h.innerText) : '',
          badges: h ? Array.from(h.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
          stepBadges: c.querySelectorAll('.status-grid [data-role="fast-badge"]').length,
        };
      });
      const fastCard = cards.find((c) => c.getAttribute('data-task-id') === 'fast-task');
      const badge = fastCard ? fastCard.querySelector('.task-title [data-role="fast-badge"]') : null;
      const cs = badge ? getComputedStyle(badge) : null;
      const br = badge ? badge.getBoundingClientRect() : null;
      const fastRow = document.querySelector('.done-row[data-task-id="done-fast"]');
      const normalRow = document.querySelector('.done-row[data-task-id="done-normal"]');
      return {
        bodyText: document.body.innerText,
        docSw: document.documentElement.scrollWidth,
        docCw: document.documentElement.clientWidth,
        cardInfo,
        badgeVisible: !!badge && br.width > 0 && br.height > 0,
        badgeStyle: cs ? { display: cs.display, fontSize: parseFloat(cs.fontSize), color: cs.color, backgroundColor: cs.backgroundColor } : null,
        fastRowText: fastRow ? norm(fastRow.innerText) : '',
        fastRowBadges: fastRow ? Array.from(fastRow.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
        normalRowText: normalRow ? norm(normalRow.innerText) : '',
        normalRowBadges: normalRow ? normalRow.querySelectorAll('[data-role="fast-badge"]').length : -1,
        fastCompletedRowExists: !!fastRow,
      };
    })())`));
    const dFast = desk.cardInfo.find((c) => c.id === 'fast-task');
    const dNormal = desk.cardInfo.find((c) => c.id === 'normal-task');
    check(!!dFast && /^极速并行页面方案极速$/.test(dFast.titleText), '桌面主任务标题去后缀并追加「极速」', dFast && dFast.titleText);
    check(!!dFast && JSON.stringify(dFast.badges) === JSON.stringify(['极速']), '桌面主任务恰好一个「极速」小标签', JSON.stringify(dFast && dFast.badges));
    check(!!dNormal && dNormal.titleText === '普通任务' && dNormal.badges.length === 0, '桌面普通任务无「极速」标签', JSON.stringify(dNormal));
    check(desk.cardInfo.every((c) => c.stepBadges === 0), '桌面步骤行不重复显示极速标签');
    check(!/极速模式/.test(desk.bodyText), '桌面页面不出现「极速模式」长文案');
    check(desk.badgeVisible && desk.badgeStyle && desk.badgeStyle.display.includes('inline-flex') && desk.badgeStyle.fontSize <= 12 && desk.badgeStyle.color !== 'rgba(0, 0, 0, 0)', '桌面极速标签可见且为小型琥珀色样式', JSON.stringify(desk.badgeStyle));
    check(/已完成极速任务\s*极速/.test(desk.fastRowText), '桌面已完成列表极速任务去后缀并显示「极速」', desk.fastRowText);
    check(JSON.stringify(desk.fastRowBadges) === JSON.stringify(['极速']), '桌面已完成极速行恰好一个「极速」标签', JSON.stringify(desk.fastRowBadges));
    check(desk.normalRowText.includes('已完成普通任务') && desk.normalRowBadges === 0, '桌面已完成普通行无「极速」标签', desk.normalRowText);
    check(desk.docSw <= desk.docCw, '桌面 1440×900 无横向溢出', `sw=${desk.docSw} cw=${desk.docCw}`);
    await shoot(cdp, 'desktop-1440x900.png');

    // 3b. 手机 390x844（先写登录态，再进 mobile.html）
    await evalJs(cdp, `localStorage.setItem('agent_monitor_token_v1','stub-token'); localStorage.setItem('agent_monitor_user_v1', JSON.stringify({name:'演示用户'})); 'ok'`);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${webPort}/mobile.html` });
    check(await waitFor(cdp, `!!document.querySelector('[data-role="ov-title"]') && !!document.querySelector('[data-ov-task="fast-task"]')`), '手机页面加载完成并出现任务');
    await evalJs(cdp, `(() => { const b = document.querySelector('#completedList [data-completed-toggle]'); if (b) b.click(); return 'ok'; })()`);
    await wait(300);
    const mobile = JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const ov = document.querySelector('[data-role="ov-title"]');
      const ovBadge = ov ? ov.querySelector('[data-role="fast-badge"]') : null;
      const ovRect = ov ? ov.getBoundingClientRect() : null;
      const br = ovBadge ? ovBadge.getBoundingClientRect() : null;
      const cs = ovBadge ? getComputedStyle(ovBadge) : null;
      const comp = document.querySelector('#completedList [data-completed-task="done-fast"]');
      const compNormal = document.querySelector('#completedList [data-completed-task="done-normal"]');
      return {
        bodyText: document.body.innerText,
        docSw: document.documentElement.scrollWidth,
        docCw: document.documentElement.clientWidth,
        ovTitle: ov ? norm(ov.innerText) : '',
        ovBadges: ov ? Array.from(ov.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
        ovBadgeVisible: !!ovBadge && br.width > 0 && br.height > 0 && br.left >= 0 && br.right <= innerWidth + 0.5,
        ovBadgeStyle: cs ? { display: cs.display, fontSize: parseFloat(cs.fontSize), color: cs.color, backgroundColor: cs.backgroundColor } : null,
        stepBadges: document.querySelectorAll('.status-col [data-role="fast-badge"], [data-group-list] [data-role="fast-badge"]').length,
        compText: comp ? norm(comp.innerText) : '',
        compBadges: comp ? Array.from(comp.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
        compNormalText: compNormal ? norm(compNormal.innerText) : '',
        compNormalBadges: compNormal ? compNormal.querySelectorAll('[data-role="fast-badge"]').length : -1,
      };
    })())`));
    check(mobile.ovTitle.startsWith('极速并行页面方案') && mobile.ovTitle.endsWith('极速') && !/（极速并行）/.test(mobile.ovTitle), '手机概览标题去后缀并追加「极速」', mobile.ovTitle);
    check(JSON.stringify(mobile.ovBadges) === JSON.stringify(['极速']), '手机概览恰好一个「极速」小标签', JSON.stringify(mobile.ovBadges));
    check(mobile.ovBadgeVisible && mobile.ovBadgeStyle && mobile.ovBadgeStyle.display.includes('inline-flex') && mobile.ovBadgeStyle.fontSize <= 12, '手机极速标签可见且为小型样式', JSON.stringify(mobile.ovBadgeStyle));
    check(mobile.stepBadges === 0, '手机步骤行不重复显示极速标签');
    check(!/极速模式/.test(mobile.bodyText), '手机页面不出现「极速模式」长文案');
    check(/已完成极速任务极速/.test(mobile.compText) && JSON.stringify(mobile.compBadges) === JSON.stringify(['极速']), '手机已完成列表极速行去后缀并显示「极速」', mobile.compText);
    check(mobile.compNormalText.includes('已完成普通任务') && mobile.compNormalBadges === 0, '手机已完成普通行无「极速」标签', mobile.compNormalText);
    check(mobile.docSw <= mobile.docCw, '手机 390×844 无横向溢出', `sw=${mobile.docSw} cw=${mobile.docCw}`);
    await shoot(cdp, 'phone-390x844.png');

    // 3c. 平板 1024x768
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${webPort}/mobile.html` });
    check(await waitFor(cdp, `!!document.querySelector('[data-rail-task="fast-task"]') && !!document.querySelector('[data-role="td-title"]')`), '平板页面加载完成并出现任务');
    await wait(350);
    const tablet = JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
      const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
      const rail = document.querySelector('[data-rail-task="fast-task"]');
      const railTitle = rail ? rail.querySelector('.rail-title') : null;
      const railBadge = rail ? rail.querySelector('[data-role="fast-badge"]') : null;
      const td = document.querySelector('[data-role="td-title"]');
      const tdB = td ? td.querySelector('[data-role="fast-badge"]') : null;
      const normalRail = document.querySelector('[data-rail-task="normal-task"]');
      const pick = (b) => { if (!b) return null; const r = b.getBoundingClientRect(); const c = getComputedStyle(b); return { text: norm(b.innerText), w: r.width, h: r.height, display: c.display, fontSize: parseFloat(c.fontSize), right: r.right }; };
      return {
        bodyText: document.body.innerText,
        docSw: document.documentElement.scrollWidth,
        docCw: document.documentElement.clientWidth,
        railText: railTitle ? norm(railTitle.innerText) : '',
        railBadges: rail ? Array.from(rail.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
        railBadgeStyle: pick(railBadge),
        tdText: td ? norm(td.innerText) : '',
        tdB: pick(tdB),
        tdBTextSum: td ? Array.from(td.querySelectorAll('[data-role="fast-badge"]')).map((b) => norm(b.innerText)) : [],
        normalRailBadges: normalRail ? normalRail.querySelectorAll('[data-role="fast-badge"]').length : -1,
        stepBadges: document.querySelectorAll('[data-group-list] [data-role="fast-badge"]').length,
      };
    })())`));
    check(/^极速并行页面方案极速$/.test(tablet.railText), '平板左列列表标题去后缀并显示「极速」', tablet.railText);
    check(JSON.stringify(tablet.railBadges) === JSON.stringify(['极速']), '平板左列恰好一个「极速」标签', JSON.stringify(tablet.railBadges));
    check(/极速并行页面方案极速$/.test(tablet.tdText) && JSON.stringify(tablet.tdBTextSum) === JSON.stringify(['极速']), '平板右侧详情标题去后缀并显示「极速」', tablet.tdText);
    check(tablet.railBadgeStyle && tablet.railBadgeStyle.w > 0 && tablet.railBadgeStyle.h > 0 && tablet.railBadgeStyle.display.includes('inline-flex'), '平板极速标签可见', JSON.stringify(tablet.railBadgeStyle));
    check(tablet.tdB && tablet.tdB.w > 0 && tablet.tdB.h > 0 && tablet.tdB.display.includes('inline-flex'), '平板详情极速标签可见', JSON.stringify(tablet.tdB));
    check(tablet.normalRailBadges === 0, '平板普通任务无「极速」标签');
    check(tablet.stepBadges === 0, '平板步骤行不重复显示极速标签');
    check(!/极速模式/.test(tablet.bodyText), '平板页面不出现「极速模式」长文案');
    check(tablet.docSw <= tablet.docCw, '平板 1024×768 无横向溢出', `sw=${tablet.docSw} cw=${tablet.docCw}`);
    await shoot(cdp, 'tablet-1024x768.png');

    console.log(`\n极速标签验收汇总：PASS ${pass} / FAIL ${fail}`);
    if (fail) {
      console.log('失败项：\n' + failures.join('\n'));
      process.exitCode = 1;
    }
  } finally {
    if (cdp) { try { await cdp('Page.navigate', { url: 'about:blank' }); } catch (e) {} }
    try { if (chrome) chrome.kill(); } catch (e) {}
    await wait(200);
    try { server.close(); } catch (e) {}
    try { monitor.kill(); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
}

main().catch((e) => {
  console.error('极速标签验收异常:', e);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});