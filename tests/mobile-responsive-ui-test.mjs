#!/usr/bin/env node
// 响应式与多任务验收（隔离端口 HTTP 18783 / CDP 9253）：
// 1) 多任务场景下概览展示最近/当前任务并可点选切换；
// 2) 手机 / 平板竖屏 / 平板横屏 / 桌面 全部无横向溢出、导航不遮挡内容、宽屏能看到多张任务卡；
// 3) 全部完成任务时概览取最近更新任务，而不是数组第一项；
// 4) 输出样式图到 tmp/a1-implementation/evidence/responsive/。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.RESPONSIVE_EVID || path.resolve(ROOT, 'tmp', 'a1-implementation', 'evidence', 'responsive');
const PORT = Number(process.env.RESPONSIVE_PORT || 18783);
const CDP_PORT = Number(process.env.RESPONSIVE_CDP || 9253);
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

const now = Date.now();
const tasksMulti = [
  {
    id: 'm-old-done', title: '早期探索任务', project: 'agent-monitor', status: 'completed',
    updatedAt: now - 5 * 3600000, activeMs: 5 * 60000, summary: '早期验证方案，已归档。',
    steps: [{ id: 'a', title: '验证方案', agent: '执行A', status: 'done', estimateMin: 5, actualMin: 5 }],
  },
  {
    id: 'm-stalled', title: '长任务中断记录', project: 'agent-monitor', status: 'stalled', stalled: true,
    updatedAt: now - 8 * 60000, summary: '超过 3 分钟无更新，等待处理。',
    steps: [{ id: 'b', title: '等待外部依赖', agent: '执行B', status: 'doing', startedAtMs: now - 6 * 60000, estimateMin: 5 }],
  },
  {
    id: 'm-old-run', title: '整理历史任务归档', project: 'knowledge-base', status: 'running',
    updatedAt: now - 90000, activeMs: 30 * 60000, remainingMin: 10,
    summary: '按项目整理历史任务记录。',
    steps: [
      { id: 'c1', title: '归档旧任务', agent: '执行C', status: 'doing', startedAtMs: now - 4 * 60000, estimateMin: 10 },
      { id: 'c2', title: '检查目录', agent: '执行C', status: 'pending', estimateMin: 3 },
    ],
  },
  {
    id: 'm-latest-done', title: '我的页补充自动更新样式', project: 'agent-monitor', status: 'completed',
    updatedAt: now - 60000, activeMs: 2 * 60000, summary: '完成自动更新开关、检查更新与版本状态。',
    steps: [
      { id: 'd1', title: '加入自动更新卡片', agent: '执行A', status: 'done', estimateMin: 2, actualMin: 1 },
      { id: 'd2', title: '生成样式图', agent: '执行A', status: 'done', estimateMin: 2, actualMin: 1 },
    ],
  },
  {
    id: 'm-new-run', title: '修复平板横屏适配与多任务切换', project: 'agent-monitor', status: 'running',
    updatedAt: now - 20000, activeMs: 12 * 60000, remainingMin: 8,
    summary: '补齐响应式断点、最近任务切换和底部导航避让。',
    steps: [
      { id: 'e1', title: '核对多视口布局', agent: '执行A', status: 'doing', startedAtMs: now - 6 * 60000, estimateMin: 2, note: '耗时偏长' },
      { id: 'e2', title: '补充回归测试', agent: '执行B', status: 'pending', estimateMin: 5 },
      { id: 'e3', title: '生成样式图', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 2 },
    ],
  },
];
const tasksDoneOnly = [
  { id: 'done-old', title: '最早完成的任务', project: 'agent-monitor', status: 'completed', updatedAt: now - 5 * 3600000, percent: 100, steps: [{ id: 'x', title: '完成', status: 'done', estimateMin: 2, actualMin: 2 }] },
  { id: 'done-mid', title: '中间完成的任务', project: 'agent-monitor', status: 'completed', updatedAt: now - 30 * 60000, percent: 100, steps: [{ id: 'y', title: '完成', status: 'done', estimateMin: 2, actualMin: 2 }] },
  { id: 'done-new', title: '最近完成的任务', project: 'agent-monitor', status: 'completed', updatedAt: now - 60000, percent: 100, steps: [{ id: 'z', title: '完成', status: 'done', estimateMin: 2, actualMin: 2 }] },
];
let scenario = 'multi';

function stateBody() {
  return {
    ok: true, serverTime: Date.now(), syncedAt: Date.now(), user: { name: 'demo-1024' },
    state: { tasks: scenario === 'doneOnly' ? tasksDoneOnly : tasksMulti },
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
  } else if (u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(stateBody()));
  } else if (u.pathname.startsWith('/__scenario/')) {
    scenario = u.pathname.split('/').pop();
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  } else {
    res.writeHead(404); res.end('not found');
  }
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

async function shoot(cdp, name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png', deviceScaleFactor: 2 });
  fs.writeFileSync(path.join(EVID, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  截图: ${path.join(EVID, name)}`);
}

async function viewport(cdp, w, h) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: true });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  for (let i = 0; i < 25; i++) {
    await wait(200);
    const ready = await evalJs(cdp, '!!(document.getElementById("appView") && !document.getElementById("appView").hidden && document.querySelectorAll("[data-role=\\"task-card\\"]").length > 0)');
    if (ready) break;
  }
  await wait(250);
}

async function measure(cdp, label, w, h) {
  const raw = await evalJs(cdp, `JSON.stringify((() => {
    const q = (s) => document.querySelector(s);
    const rect = (el) => { const r = el.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) }; };
    const progress = document.getElementById('progressView');
    const tabbar = document.getElementById('tabbar');
    const pr = rect(progress), tr = rect(tabbar);
    const cards = Array.from(document.querySelectorAll('[data-role="task-card"]')).map((el) => ({ id: el.getAttribute('data-id'), ...rect(el) }));
    const visibleCards = cards.filter((r) => r.w > 0 && r.b > pr.t + 1 && r.t < pr.b - 1 && r.l >= pr.l - 1 && r.r <= pr.r + 1);
    // 只看滚动容器裁剪后的可见部分，判断是否与导航真正重叠
    const intersect = cards.filter((r) => {
      const v = { l: Math.max(r.l, pr.l), r: Math.min(r.r, pr.r), t: Math.max(r.t, pr.t), b: Math.min(r.b, pr.b) };
      if (v.r <= v.l + 1 || v.b <= v.t + 1) return false;
      return !(v.r <= tr.l + 1 || v.l >= tr.r - 1 || v.b <= tr.t + 1 || v.t >= tr.b - 1);
    });
    const chips = Array.from(document.querySelectorAll('[data-ov-task]')).map((el) => ({ id: el.getAttribute('data-ov-task'), ...rect(el) }));
    const box = rect(q('[data-role="ov-tasks"]') || document.getElementById('overview'));
    const visibleChips = chips.filter((r) => r.w > 0 && r.r > box.l + 1 && r.l < box.r - 1).length;
    return {
      iw: innerWidth, ih: innerHeight,
      docSw: document.documentElement.scrollWidth, docCw: document.documentElement.clientWidth,
      progSw: progress.scrollWidth, progCw: progress.clientWidth,
      pr, tr, visibleCards: visibleCards.length, intersect: intersect.length,
      overviewTitle: (q('[data-role="ov-title"]') || {}).innerText || '',
      overviewVisible: !!document.getElementById('overview') && document.getElementById('overview').offsetParent !== null && getComputedStyle(document.getElementById('overview')).display !== 'none',
      overviewColVisible: !!document.querySelector('.overview-col') && getComputedStyle(document.querySelector('.overview-col')).display !== 'none',
      firstCardSumVisible: !!document.querySelector('[data-role="task-card"] .sum') && getComputedStyle(document.querySelector('[data-role="task-card"] .sum')).display !== 'none',
      firstCardMetaVisible: (() => { const c = document.querySelector('[data-role="task-card"]'); return c ? Array.from(c.querySelectorAll('.meta > span')).filter((el) => el.offsetParent !== null).length : 0; })(),
      chipCount: chips.length, visibleChips,
      chipWidths: chips.map((c) => c.w),
      firstChipTitle: chips.length ? document.querySelector('[data-ov-task]').getAttribute('title') : '',
      listSummary: (document.getElementById('listSummary') || {}).innerText || '',
      columns: getComputedStyle(document.getElementById('list')).gridTemplateColumns,
      smallTaps: Array.from(document.querySelectorAll('button')).filter((b) => b.offsetParent !== null).map((b) => Math.round(b.getBoundingClientRect().height)).filter((x) => x < 44),
    };
  })())`);
  const m = JSON.parse(raw);
  check(`${label} ${w}×${h} 视口正确`, m.iw === w && m.ih === h, `iw=${m.iw} ih=${m.ih}`);
  check(`${label} 无文档横向溢出`, m.docSw <= m.docCw, `sw=${m.docSw} cw=${m.docCw}`);
  check(`${label} 内容区无横向溢出`, m.progSw <= m.progCw + 1, `sw=${m.progSw} cw=${m.progCw}`);
  const navOverlap = w >= 960 ? (m.pr.l < m.tr.r - 1) : (m.pr.b > m.tr.t + 1);
  check(`${label} 导航不遮挡滚动内容区`, !navOverlap, JSON.stringify({ pr: m.pr, tr: m.tr }));
  check(`${label} 任务卡不与导航相交`, m.intersect === 0, `intersect=${m.intersect}`);
  if (w >= 700) {
    check(`${label} 平板隐藏重复概览，只保留单列任务流`, m.overviewVisible === false && m.overviewColVisible === false && m.columns === 'none', JSON.stringify({ overviewVisible: m.overviewVisible, overviewColVisible: m.overviewColVisible, columns: m.columns }));
    check(`${label} 平板任务卡收敛主信息（摘要隐藏、元信息最多 2 项）`, m.firstCardSumVisible === false && m.firstCardMetaVisible === 2, JSON.stringify({ sum: m.firstCardSumVisible, meta: m.firstCardMetaVisible }));
    check(`${label} 宽屏至少可见两张任务卡`, m.visibleCards >= 2, `visibleCards=${m.visibleCards} columns=${m.columns}`);
  } else {
    check(`${label} 概览显示最近运行任务`, m.overviewTitle === '修复平板横屏适配与多任务切换', m.overviewTitle);
    check(`${label} 最近任务条含全部任务`, m.chipCount === 5 && m.firstChipTitle === '修复平板横屏适配与多任务切换', JSON.stringify({ chipCount: m.chipCount, first: m.firstChipTitle }));
    check(`${label} 最近任务条可见多个任务`, m.visibleChips >= 2, `visibleChips=${m.visibleChips}`);
    check(`${label} 手机首屏至少可见一张任务卡`, m.visibleCards >= 1, `visibleCards=${m.visibleCards}`);
  }
  check(`${label} 触控区均 ≥44px`, Array.isArray(m.smallTaps) && m.smallTaps.length === 0, JSON.stringify(m.smallTaps));
  console.log(`  [${label}] visibleCards=${m.visibleCards} columns=${m.columns} visibleChips=${m.visibleChips} chipWidths=${JSON.stringify(m.chipWidths)}`);
  return m;
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-resp-chrome-'));
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profileDir}`,
    '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--hide-scrollbars',
    '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });
  let cdp = null;
  try {
    const target = await getPageTarget();
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    cdp = cdpSession(ws);
    await cdp('Page.enable'); await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await wait(500);
    await evalJs(cdp, `localStorage.setItem('agent_monitor_token_v1','stub-token');localStorage.setItem('agent_monitor_user_v1',JSON.stringify({name:'demo-1024'}));'ok'`);

    const configs = [
      [320, 568, 'phone-320x568'],
      [390, 844, 'phone-390x844'],
      [768, 1024, 'tablet-768x1024'],
      [1152, 720, 'landscape-1152x720'],
      [1440, 900, 'desktop-1440x900'],
    ];
    for (const [w, h, name] of configs) {
      await viewport(cdp, w, h);
      await measure(cdp, name, w, h);
      await shoot(cdp, `${name}.png`);
    }

    // 平板横屏交互：展开步骤仍可用，终止任务保留两段确认且不撑破单列布局
    await viewport(cdp, 1152, 720);
    await evalJs(cdp, `document.querySelector('[data-toggle="m-new-run"]').click(); 'ok'`);
    await wait(250);
    const expandedWide = JSON.parse(await evalJs(cdp, `JSON.stringify({
      detailVisible: !!document.querySelector('[data-role="task-card"][data-id="m-new-run"] .detail') && document.querySelector('[data-role="task-card"][data-id="m-new-run"] .detail').offsetParent !== null,
      detailText: (document.querySelector('[data-role="task-card"][data-id="m-new-run"] .detail') || {}).innerText || '',
      toggleText: (document.querySelector('[data-toggle="m-new-run"]') || {}).innerText || '',
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth
    })`));
    check('平板展开步骤：详情可见、收起文案生效、无横向溢出', expandedWide.detailVisible && expandedWide.detailText.includes('补充回归测试') && expandedWide.toggleText.includes('收起步骤') && expandedWide.sw <= expandedWide.cw, JSON.stringify(expandedWide));
    await shoot(cdp, 'landscape-1152x720-expanded.png');
    await evalJs(cdp, `document.querySelector('[data-toggle="m-new-run"]').click(); 'ok'`);
    await wait(150);
    await evalJs(cdp, `document.querySelector('[data-terminate="m-new-run"]').click(); 'ok'`);
    await wait(200);
    const confirmWide = JSON.parse(await evalJs(cdp, `JSON.stringify({
      confirm: !!document.querySelector('[data-terminate-confirm="m-new-run"]'),
      cancel: !!document.querySelector('[data-terminate-cancel="m-new-run"]'),
      hint: document.body.innerText.includes('终止后该任务会从列表隐藏'),
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth
    })`));
    check('平板终止任务：两段确认与提示可见、布局不溢出', confirmWide.confirm && confirmWide.cancel && confirmWide.hint && confirmWide.sw <= confirmWide.cw, JSON.stringify(confirmWide));
    await shoot(cdp, 'landscape-1152x720-confirm.png');
    await evalJs(cdp, `document.querySelector('[data-terminate-cancel="m-new-run"]').click(); 'ok'`);

    // 最近任务点选切换：在手机视口点选“长任务中断记录”
    await viewport(cdp, 390, 844);
    await evalJs(cdp, `document.querySelector('[data-ov-task="m-stalled"]').click(); 'ok'`);
    await wait(200);
    const picked = JSON.parse(await evalJs(cdp, `JSON.stringify({title:(document.querySelector('[data-role="ov-title"]')||{}).innerText||'', pressed:(document.querySelector('[data-ov-task="m-stalled"]')||{}).getAttribute('aria-pressed'), active:(document.querySelector('[data-role="ov-status"]')||{}).innerText||''})`));
    check('点选最近任务可切换概览任务', picked.title === '长任务中断记录' && picked.pressed === 'true' && picked.active === '已中断', JSON.stringify(picked));
    await shoot(cdp, 'phone-390x844-switch-task.png');

    // 默认“进行中优先”之下，最近任务条内的顺序仍按更新时间倒序
    const chipTitles = JSON.parse(await evalJs(cdp, `JSON.stringify(Array.from(document.querySelectorAll('[data-ov-task]')).map((el)=>el.getAttribute('title')))`));
    check('最近任务条按最近更新排序（当前任务置顶）', JSON.stringify(chipTitles) === JSON.stringify(['修复平板横屏适配与多任务切换', '我的页补充自动更新样式', '整理历史任务归档', '长任务中断记录', '早期探索任务']), JSON.stringify(chipTitles));

    // 全部完成时：概览应选最近更新的完成项，而非数组第一项
    await fetch(`http://127.0.0.1:${PORT}/__scenario/doneOnly`);
    await viewport(cdp, 390, 844);
    const done = JSON.parse(await evalJs(cdp, `JSON.stringify({title:(document.querySelector('[data-role="ov-title"]')||{}).innerText||'', firstChip:document.querySelector('[data-ov-task]').getAttribute('title'), firstCard:(document.querySelector('[data-role="task-card"]')||{}).getAttribute('data-id')})`));
    check('全部完成时概览取最近更新任务', done.title === '最近完成的任务' && done.firstChip === '最近完成的任务' && done.firstCard === 'done-new', JSON.stringify(done));
    await shoot(cdp, 'phone-390x844-all-done.png');

    // 我的页响应式截图（平板横屏）
    await fetch(`http://127.0.0.1:${PORT}/__scenario/multi`);
    await viewport(cdp, 1152, 720);
    await evalJs(cdp, `document.getElementById('tabMe').click(); 'ok'`);
    await wait(200);
    const meOverflow = JSON.parse(await evalJs(cdp, `JSON.stringify({sw:document.documentElement.scrollWidth,cw:document.documentElement.clientWidth,meSw:document.getElementById('meView').scrollWidth,meCw:document.getElementById('meView').clientWidth})`));
    check('我的页横屏无横向溢出', meOverflow.sw <= meOverflow.cw && meOverflow.meSw <= meOverflow.meCw + 1, JSON.stringify(meOverflow));
    await shoot(cdp, 'landscape-1152x720-me.png');
  } finally {
    if (cdp) { try { await cdp('Page.navigate', { url: 'about:blank' }); } catch (e) {} }
    try { chrome.kill(); } catch (e) {}
    if (chrome.exitCode === null) {
      await new Promise((resolve) => { const t = setTimeout(resolve, 2000); chrome.once('exit', () => { clearTimeout(t); resolve(); }); });
    }
    await wait(200);
    server.close();
    for (let i = 0; i < 10; i++) {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); break; } catch (e) { await wait(200); }
    }
  }
  console.log(`\n响应式验收汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => { console.error('响应式验收异常:', e); try { server.close(); } catch (_) {} process.exit(1); });