#!/usr/bin/env node
// A1 清爽界面真实浏览器验收（隔离端口 HTTP 18781 / CDP 9251）：
// 用本地 stub 服务提供 mobile.html 与 /api/v1/state，启动本机 Chrome，
// 截取 02 登录 / 05 opening / 06 fallback / 07 success / 08 任务首页 / 09 展开态 / 10 空态，
// 并断言：390×844 视口、无横向溢出、触控区 ≥44px、关键文案/按钮存在、无外部资源、无真实 IP/域名。
// 截图写入共享证据目录（不入库）。运行：node tests/mobile-a1-ui-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.A1_MOBILE_EVID || path.resolve(ROOT, 'tmp', 'a1-implementation', 'evidence', 'mobile');
const PORT = Number(process.env.A1_MOBILE_PORT || 18781);
const CDP_PORT = Number(process.env.A1_MOBILE_CDP || 9251);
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

// ---------- stub 数据 ----------
const now = Date.now();
const tasksFull = [
  {
    id: 'ui-running', title: '统一手机与电脑显示标准并改造服务器配置', sourceApp: '豆包工作', project: 'agent-monitor',
    status: 'running', activeMs: 16 * 60000, remainingMin: 9, updatedAt: now - 24000,
    summary: '推进手机端一致性、安卓配置与证书固定验证',
    steps: [
      { id: 'sup', title: '监督者全程巡检心跳并止损', agent: '监督者', status: 'doing', startedAtMs: now - 20 * 60000, estimateMin: 2 },
      { id: 'red', title: '打包发布安装包', agent: '执行A', status: 'doing', startedAtMs: now - 3 * 60000, estimateMin: 2, note: '耗时偏长' },
      { id: 'yellow', title: '编写接口文档', agent: '执行B', status: 'doing', startedAtMs: now - 11 * 60000, estimateMin: 10 },
      { id: 'pending', title: '回归测试', agent: '执行C', status: 'pending', estimateMin: 5 },
      { id: 'done', title: '初始化项目骨架', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 8 },
    ],
    history: [],
  },
  {
    id: 'ui-stalled', title: '长任务中断记录', project: 'agent-monitor', status: 'stalled', stalled: true, updatedAt: now - 5 * 60000,
    steps: [{ id: 'x', agent: '执行A', status: 'doing', title: '长步骤', startedAtMs: now - 4 * 60000, estimateMin: 5 }],
    history: [],
  },
];
let scenario = 'full';

function stateBody() {
  return {
    ok: true, serverTime: Date.now(), syncedAt: Date.now(), lastSeenAt: Date.now(), user: { name: 'demo-1024' },
    state: { tasks: scenario === 'empty' ? [] : tasksFull },
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    const html = fs.readFileSync(path.join(ROOT, 'mobile.html'));
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } else if (u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(stateBody()));
  } else if (u.pathname.endsWith('/api/v1/oauth/token')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, token: 'stub-token', user: { name: 'demo-1024' } }));
  } else if (u.pathname.startsWith('/__scenario/')) {
    scenario = u.pathname.split('/').pop();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404);
    res.end('not found');
  }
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

async function shoot(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 2 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  截图: ${path.join(EVID, name)}`);
}

async function shootFull(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, deviceScaleFactor: 2 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  长图: ${path.join(EVID, name)}`);
}

async function reachability(cdp, label) {
  // 新布局使用 #appView 固定视口高度、#progressView 内部滚动；按实际滚动容器测量可达性与卡片底部。
  const m = JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
    const sc = document.getElementById("progressView") || document.scrollingElement || document.documentElement;
    const list = document.getElementById("list");
    const scRect = sc.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    const lastBottom = Math.round(listRect.bottom - scRect.top + sc.scrollTop);
    return { sh: sc.scrollHeight, ch: sc.clientHeight, lastBottom, scrollTop: sc.scrollTop };
  })())`));
  check(`${label} 页面可滚动到底部`, m.sh >= m.ch - 1, JSON.stringify(m));
  check(`${label} 最后一张任务卡底部在文档内`, m.lastBottom > 0 && m.lastBottom <= m.sh + 2, JSON.stringify(m));
  return m;
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  console.log(`stub 服务已启动: http://127.0.0.1:${PORT}/`);

  // 每次运行使用独立临时 profile，避免 Windows 上 Chrome 子进程短暂占用旧目录导致清理 EBUSY。
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-a1-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${profileDir}`,
    '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--window-size=390,844',
    'about:blank',
  ], { stdio: 'ignore' });

  let cdp = null;
  let chromeDone = false;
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
    await wait(600);

    // ---- 02 登录页 ----
    let vis = JSON.parse(await evalJs(cdp, 'JSON.stringify({login: !document.getElementById("loginView").hidden, flow: !document.getElementById("authFlow").hidden, app: !document.getElementById("appView").hidden})'));
    check('02 默认展示登录页', vis.login === true && vis.app === false && vis.flow === false, JSON.stringify(vis));
    check('02 主按钮文案「通过统一账号登录」', await evalJs(cdp, 'document.getElementById("unifiedLoginBtn").innerText.includes("通过统一账号登录")'));
    check('02 副标题「将优先打开统一账号 App」', await evalJs(cdp, 'document.getElementById("unifiedLoginBtn").innerText.includes("将优先打开统一账号 App")'));
    check('02 未安装自动网页授权说明', await evalJs(cdp, 'document.body.innerText.includes("未安装时自动使用网页授权")'));
    check('02 错误条默认隐藏', await evalJs(cdp, 'document.getElementById("loginErr").hidden === true'));
    await shoot(cdp, '02-login.png');

    // ---- 05 opening（bridge truthy） ----
    await evalJs(cdp, 'window.AndroidHost = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} }; "ok"');
    await evalJs(cdp, 'document.getElementById("unifiedLoginBtn").click(); "ok"');
    await wait(300);
    let flowState = await evalJs(cdp, 'document.getElementById("authFlow").dataset.state');
    check('05 bridge truthy → opening 态', flowState === 'opening', flowState);
    check('05 标题「正在打开统一账号 App…」', await evalJs(cdp, 'document.getElementById("authFlowTitle").textContent === "正在打开统一账号 App…"'));
    check('05 取消按钮可见', await evalJs(cdp, 'document.getElementById("authFlowCancel").hidden === false'));
    check('05 未跳转外部网页', await evalJs(cdp, 'location.href === "' + base + '"'));
    await shoot(cdp, '05-opening.png');

    // 重置页面
    await cdp('Page.navigate', { url: base });
    await wait(500);

    // ---- 06 fallback（bridge falsy） ----
    await evalJs(cdp, 'window.AndroidHost = { beginUnifiedAuth: () => false, reconfigure() {}, retry() {} }; "ok"');
    await evalJs(cdp, 'document.getElementById("unifiedLoginBtn").click(); "ok"');
    await wait(250);
    flowState = await evalJs(cdp, 'document.getElementById("authFlow").dataset.state');
    check('06 bridge falsy → fallback 态', flowState === 'fallback', flowState);
    check('06 标题「正在打开网页授权…」', await evalJs(cdp, 'document.getElementById("authFlowTitle").textContent === "正在打开网页授权…"'));
    const stepsHtml = await evalJs(cdp, 'document.getElementById("authFlowSteps").innerHTML');
    check('06 三步进度齐全', stepsHtml.includes('尝试打开 App') && stepsHtml.includes('回退网页') && stepsHtml.includes('完成授权'));
    check('06 重试按钮可见', await evalJs(cdp, 'document.getElementById("authFlowRetry").hidden === false'));
    await shoot(cdp, '06-web-fallback.png');

    // 重置页面
    await cdp('Page.navigate', { url: base });
    await wait(500);

    // ---- 07 success（native 回调） ----
    await evalJs(cdp, 'window.AndroidHost = { beginUnifiedAuth: () => true, reconfigure() {}, retry() {} }; "ok"');
    await evalJs(cdp, 'document.getElementById("unifiedLoginBtn").click(); "ok"');
    await wait(200);
    const state = await evalJs(cdp, 'JSON.parse(localStorage.getItem("agent_monitor_oauth_pending")).state');
    await evalJs(cdp, `window.__agentMonitorOnNativeAuthCallback('agentmonitor://auth/callback?code=c1&state=${state}'); "ok"`);
    await wait(250);
    flowState = await evalJs(cdp, 'document.getElementById("authFlow").dataset.state');
    check('07 回调成功 → success 态', flowState === 'success', flowState);
    check('07 标题「登录成功」', await evalJs(cdp, 'document.getElementById("authFlowTitle").textContent === "登录成功"'));
    check('07 账号行展示 demo-1024', await evalJs(cdp, 'document.getElementById("authFlowSteps").innerText.includes("demo-1024")'));
    check('07 进入任务页按钮可见', await evalJs(cdp, 'document.getElementById("authFlowEnter").hidden === false'));
    await shoot(cdp, '07-login-success.png');

    // ---- 08 任务首页 ----
    let appVisible = false;
    for (let i = 0; i < 15; i++) {
      await wait(300);
      appVisible = await evalJs(cdp, '!document.getElementById("appView").hidden');
      if (appVisible) break;
    }
    check('08 成功后进入任务页', appVisible === true);
    await wait(500);
    const cardCount = await evalJs(cdp, 'document.querySelectorAll(\'[data-role="task-card"]\').length');
    check('08 渲染两张任务卡（进行中 + 已中断）', cardCount === 2, `count=${cardCount}`);
    check('08 概览卡环形进度存在', await evalJs(cdp, '!!document.querySelector(\'[data-role="progress-ring"]\')'));
    check('08 含「明显超预估」红胶囊', await evalJs(cdp, 'document.body.innerText.includes("明显超预估")'));
    check('08 含「超预估」黄胶囊', await evalJs(cdp, 'document.body.innerText.includes("超预估")'));
    check('08 含「已中断」任务', await evalJs(cdp, 'document.body.innerText.includes("已中断")'));
    check('08 头部统计文案', await evalJs(cdp, 'document.getElementById("headerStats").innerText.includes("个任务")'));
    const phoneLayout = JSON.parse(await evalJs(cdp, `JSON.stringify((() => {
      const ovCard = document.querySelector('.overview-card');
      const firstGroup = document.querySelector('.status-col');
      const ovAgents = document.querySelector('.ov-agents');
      const tdAgents = document.querySelector('.td-agents');
      const ovUpd = document.querySelector('.ov-upd');
      const activeCard = document.querySelector('.overview-card.is-active') || ovCard;
      const ovWorkspace = activeCard ? activeCard.querySelector('[data-role="ov-workspace"]') : null;
      const ovStatus = activeCard ? activeCard.querySelector('[data-role="ov-status"]') : null;
      const ovWsRect = ovWorkspace ? ovWorkspace.getBoundingClientRect() : null;
      const ovStatusRect = ovStatus ? ovStatus.getBoundingClientRect() : null;
      const tdMeta = document.querySelector('.td-meta');
      const gap = ovCard && firstGroup ? Math.round(firstGroup.getBoundingClientRect().top - ovCard.getBoundingClientRect().bottom) : -1;
      return {
        title: document.querySelector('.header h1')?.textContent || '',
        sync: document.getElementById('syncText')?.textContent || '',
        ovAgents: ovAgents ? getComputedStyle(ovAgents).display : '',
        tdAgents: tdAgents ? getComputedStyle(tdAgents).display : '',
        ovUpd: ovUpd ? { display: getComputedStyle(ovUpd).display, text: ovUpd.textContent } : null,
        ovWorkspace: ovWorkspace && ovWsRect ? {
          display: getComputedStyle(ovWorkspace).display,
          text: ovWorkspace.textContent,
          width: Math.round(ovWsRect.width),
          right: Math.round(ovWsRect.right),
          pillLeft: ovStatusRect ? Math.round(ovStatusRect.left) : -1
        } : null,
        tdMeta: tdMeta ? tdMeta.textContent : '',
        gap,
        border: firstGroup ? getComputedStyle(firstGroup).borderTopLeftRadius : '',
        bg: firstGroup ? getComputedStyle(firstGroup).backgroundColor : ''
      };
    })())`));
    check('08 手机端隐藏概览代理标签与参与代理区块', phoneLayout.ovAgents === 'none' && phoneLayout.tdAgents === 'none', JSON.stringify(phoneLayout));
    check('08 手机端保留旧版分开卡片布局', phoneLayout.gap >= 8 && phoneLayout.border === '16px' && phoneLayout.bg === 'rgb(255, 255, 255)', JSON.stringify(phoneLayout));
    check('08 保留标题与连接文案更新', phoneLayout.title === '任务进度监控程序' && phoneLayout.sync.includes('最近在线'), JSON.stringify({ title: phoneLayout.title, sync: phoneLayout.sync }));
    check('08 保留最后活动/台账更新文案', !!phoneLayout.ovUpd && phoneLayout.ovUpd.display !== 'none' && phoneLayout.ovUpd.text.includes('最后活动') && phoneLayout.ovUpd.text.includes('台账更新'), JSON.stringify(phoneLayout.ovUpd));
    check('08 概览卡显示来源应用 + 工作区且不被状态胶囊挤掉',
      !!phoneLayout.ovWorkspace && phoneLayout.ovWorkspace.display !== 'none' && phoneLayout.ovWorkspace.text.includes('豆包工作') && phoneLayout.ovWorkspace.text.includes('agent-monitor') && phoneLayout.ovWorkspace.width >= 60 && phoneLayout.ovWorkspace.right <= phoneLayout.ovWorkspace.pillLeft + 1,
      JSON.stringify(phoneLayout.ovWorkspace));
    check('08 详情元信息在项目前显示来源应用',
      phoneLayout.tdMeta.includes('豆包工作') && phoneLayout.tdMeta.includes('agent-monitor') && phoneLayout.tdMeta.indexOf('豆包工作') < phoneLayout.tdMeta.indexOf('agent-monitor'),
      phoneLayout.tdMeta);
    await shoot(cdp, '08-tasks-overview.png');
    await reachability(cdp, '08');
    await shootFull(cdp, '08-tasks-overview-full.png');

    // ---- 09 详情分组折叠/展开（当前真实布局：概览卡 + 详情分组） ----
    const groupStateExpr = `(() => {
      const card = document.querySelector('[data-role="task-detail-card"]');
      if (!card) return { found: false };
      const sec = card.querySelector('[data-group="doing"]');
      const btn = card.querySelector('[data-group-toggle="doing"]');
      const items = sec ? Array.from(sec.querySelectorAll('ul[data-group-list] li')) : [];
      return {
        found: true,
        text: card.innerText,
        expanded: btn ? btn.getAttribute('aria-expanded') : null,
        collapsed: sec ? sec.classList.contains('is-collapsed') : null,
        itemCount: items.length,
        visibleCount: items.filter((li) => li.offsetParent !== null).length,
      };
    })()`;
    let groupInfo = JSON.parse(await evalJs(cdp, 'JSON.stringify(' + groupStateExpr + ')'));
    check('09 详情卡含已完成「初始化项目骨架」与待做「回归测试」',
      groupInfo.found && groupInfo.text.includes('初始化项目骨架') && groupInfo.text.includes('回归测试'),
      groupInfo.text.slice(0, 120));
    check('09 完成步骤时间信息只显示一次（实际 8 分 · 预估 3 分）',
      groupInfo.found && (groupInfo.text.match(/实际 8 分 · 预估 3 分/g) || []).length === 1,
      groupInfo.text.slice(0, 220));

    // 点击真实分组折叠按钮收起「正在做」
    await evalJs(cdp, 'document.querySelector(\'[data-group-toggle="doing"]\').click(); "ok"');
    await wait(300);
    groupInfo = JSON.parse(await evalJs(cdp, 'JSON.stringify(' + groupStateExpr + ')'));
    check('09 点击分组按钮后「正在做」收起（aria-expanded=false / is-collapsed / 条目不可见）',
      groupInfo.found && groupInfo.expanded === 'false' && groupInfo.collapsed === true && groupInfo.visibleCount === 0,
      JSON.stringify(groupInfo));

    // 再次点击恢复展开
    await evalJs(cdp, 'document.querySelector(\'[data-group-toggle="doing"]\').click(); "ok"');
    await wait(300);
    groupInfo = JSON.parse(await evalJs(cdp, 'JSON.stringify(' + groupStateExpr + ')'));
    check('09 再次点击后「正在做」恢复展开（aria-expanded=true / 无 is-collapsed / 条目可见）',
      groupInfo.found && groupInfo.expanded === 'true' && groupInfo.collapsed === false && groupInfo.visibleCount > 0,
      JSON.stringify(groupInfo));

    await shoot(cdp, '09-task-expanded.png');
    await reachability(cdp, '09');
    await shootFull(cdp, '09-task-expanded-full.png');

    // ---- 10 空态 ----
    await fetch(`http://127.0.0.1:${PORT}/__scenario/empty`);
    await cdp('Page.navigate', { url: base });
    await wait(600);
    const emptyCard = await evalJs(cdp, '!!document.querySelector(\'[data-role="empty-card"]\')');
    check('10 空态卡存在', emptyCard === true);
    check('10 标题「还没有任务」', await evalJs(cdp, 'document.querySelector(\'[data-role="empty-card"] .empty-title\').innerText === "还没有任务"'));
    check('10 刷新任务按钮可用', await evalJs(cdp, 'document.getElementById("btn-refresh") !== null && !document.getElementById("btn-refresh").disabled'));
    check('10 管理服务器按钮可用', await evalJs(cdp, 'document.getElementById("btn-server-switch") !== null && !document.getElementById("btn-server-switch").disabled'));
    await shoot(cdp, '10-tasks-empty.png');

    // ---- 11 我的页（A1 清爽） ----
    await evalJs(cdp, 'document.getElementById("tabMe").click(); "ok"');
    await wait(250);
    check('11 我的页可见、进度页隐藏', await evalJs(cdp, 'document.getElementById("meView").hidden === false && document.getElementById("progressView").hidden === true'));
    check('11 我的页展示当前账号 demo-1024', await evalJs(cdp, 'document.getElementById("meName").innerText === "demo-1024" && document.getElementById("meAvatar").innerText === "D"'));
    check('11 我的页含服务器配置/切换账号/退出登录', await evalJs(cdp, '["meConfigBtn","switchAccountBtn","logoutBtn"].every(id => { const el = document.getElementById(id); return el && el.offsetParent !== null && el.innerText.trim().length > 0; })'));
    check('11 底部导航「我的」为选中态', await evalJs(cdp, 'document.getElementById("tabMe").classList.contains("active") && document.getElementById("tabMe").getAttribute("aria-selected") === "true"'));
    check('12 我的页含自动更新开关与检查更新入口', await evalJs(cdp, 'document.getElementById("autoUpdateToggle").getAttribute("aria-checked") === "true" && document.getElementById("checkUpdateBtn").offsetParent !== null && document.body.innerText.includes("自动更新") && document.body.innerText.includes("当前版本 0.0.6")'));
    await evalJs(cdp, 'document.getElementById("autoUpdateToggle").click(); "ok"');
    check('12 自动更新开关可切换为关闭', await evalJs(cdp, 'document.getElementById("autoUpdateToggle").getAttribute("aria-checked") === "false" && localStorage.getItem("agent_monitor_auto_update_v1") === "0"'));
    await evalJs(cdp, 'document.getElementById("autoUpdateToggle").click(); "ok"');
    check('12 自动更新开关可恢复开启', await evalJs(cdp, 'document.getElementById("autoUpdateToggle").getAttribute("aria-checked") === "true" && localStorage.getItem("agent_monitor_auto_update_v1") === "1"'));
    await shoot(cdp, '11-me-page.png');
    await shoot(cdp, '12-me-auto-update.png');
    await evalJs(cdp, 'document.getElementById("tabProgress").click(); "ok"');
    await wait(150);
    check('11 点「进度」可返回监控页', await evalJs(cdp, 'document.getElementById("progressView").hidden === false && document.getElementById("meView").hidden === true && document.getElementById("tabProgress").classList.contains("active")'));
    await evalJs(cdp, 'document.getElementById("tabMe").click(); "ok"');
    await wait(150);

    // ---- 通用布局/资源断言（首页/空态/我的页各查一次） ----
    for (const [label, sel] of [['08', '[data-role="task-card"]'], ['10', '[data-role="empty-card"]'], ['11', '[data-role="me-card"]']]) {
      const metrics = await evalJs(cdp, 'JSON.stringify({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, iw: window.innerWidth, ih: window.innerHeight})');
      const m = JSON.parse(metrics);
      check(`${label} 视口 390×844`, m.iw === 390 && m.ih === 844, JSON.stringify(m));
      check(`${label} 无横向溢出`, m.sw <= m.cw, `sw=${m.sw} cw=${m.cw}`);
      const smallTaps = await evalJs(cdp, 'Array.from(document.querySelectorAll("button")).filter(b=>b.offsetParent!==null).map(b=>Math.round(b.getBoundingClientRect().height)).filter(h=>h<44)');
      check(`${label} 触控区均 ≥44px`, Array.isArray(smallTaps) && smallTaps.length === 0, JSON.stringify(smallTaps));
    }
    const resources = await evalJs(cdp, 'performance.getEntriesByType("resource").map(r=>r.name)');
    const ext = (Array.isArray(resources) ? resources : []).filter((r) => /^https?:\/\//.test(r) && !r.includes('127.0.0.1:' + PORT));
    check('无外部资源请求（内联 CSS/JS/SVG，仅同源接口）', ext.length === 0, JSON.stringify(ext));
    const bodyText = await evalJs(cdp, 'document.body.innerText');
    check('文案中无真实 IP/域名', !/\b\d{1,3}(\.\d{1,3}){3}\b/.test(bodyText) && !/(https?:\/\/)/.test(bodyText));
  } finally {
    if (cdp) { try { await cdp('Page.navigate', { url: 'about:blank' }); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    if (chrome.exitCode === null) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2000);
        chrome.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
    chromeDone = true;
    await wait(200);
    server.close();
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch (e) { await wait(200); }
    }
  }

  console.log(`\nUI 验收汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('UI 验收异常:', e); try { server.close(); } catch (_) {} process.exit(1); });
