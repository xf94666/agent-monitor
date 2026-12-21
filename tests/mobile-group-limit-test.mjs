#!/usr/bin/env node
// 分组限高 4 条回归验收（独立测试者视角，隔离端口 HTTP 18784 / CDP 9254）：
// 1) 手机 390×844 / 768×1024 与平板 1152×720：每个超 4 条的分组前 4 条完整可见、
//    第 5 条不完全可见，组内可滚动，滚动后第 5/6 条可见；
// 2) 「还有 N 项 · 展开」按钮点击后展开全部、按钮变「收起，仅看前 4 条」，再次点击恢复；
//    不超过 4 条的分组无按钮且不设置 maxHeight；
// 3) 手机分组标题折叠/展开可用；2 秒轮询 + 1 秒 tick 刷新后限高、展开状态与组内 scrollTop
//    保持；resize / 横竖屏切换后限高重新计算正确；
// 4) 平板保持三列 grid；各视口无横向溢出；无页面 JS 运行时异常。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EVID = process.env.LIMIT_EVID || path.resolve(ROOT, 'tmp', 'v4-limit-check', 'subagent-verify');
const PORT = Number(process.env.LIMIT_PORT || 18784);
const CDP_PORT = Number(process.env.LIMIT_CDP || 9254);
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

const now = Date.now();
// 假数据：已完成 5 条、正在做 1 条、待做/阻塞 6 条；含换行长标题与超预估条目。
const tasks = [{
  id: 'm-limit', title: '移动页分组列表限高 4 条回归验证', project: 'agent-monitor',
  status: 'running', updatedAt: now - 10000, activeMs: 5 * 60000, remainingMin: 10,
  summary: '验证平板三列与手机分组默认最多完整显示 4 条，展开/收起与刷新保持行为正确。',
  steps: [
    { id: 'd1', title: '已完成步骤一：常规短标题', agent: '执行A', status: 'done', estimateMin: 3, actualMin: 2 },
    { id: 'd2', title: '已完成步骤二：实际耗时明显超过预估时间的一项记录，需要展示超预估样式与颜色标记', agent: '执行B', status: 'done', estimateMin: 3, actualMin: 8 },
    { id: 'd3', title: '已完成步骤三', agent: '执行A', status: 'done', estimateMin: 2, actualMin: 2 },
    { id: 'd4', title: '已完成步骤四：长标题在窄列里会换行，用于验证换行后的条目高度测量是否准确不被裁切', agent: '执行B', status: 'done', estimateMin: 4, actualMin: 5 },
    { id: 'd5', title: '已完成步骤五', agent: '执行A', status: 'done', estimateMin: 5, actualMin: 6 },
    { id: 'c1', title: '正在做的唯一一项：长时间运行且已超预估，带超预估标记', agent: '执行C', status: 'doing', startedAtMs: now - 6 * 60000, estimateMin: 3 },
    { id: 'w1', title: '待做步骤一', agent: '执行B', status: 'pending', estimateMin: 5 },
    { id: 'w2', title: '待做步骤二：长标题需要在窄列中自动换行排版，以触发多行条目高度与限高测量', agent: '执行A', status: 'pending', estimateMin: 4 },
    { id: 'w3', title: '待做步骤三', agent: '执行B', status: 'pending', estimateMin: 4 },
    { id: 'w4', title: '待做步骤四：被外部依赖卡住的阻塞项', agent: '执行A', status: 'blocked', estimateMin: 3 },
    { id: 'w5', title: '待做步骤五', agent: '执行B', status: 'pending', estimateMin: 2 },
    { id: 'w6', title: '待做步骤六', agent: '执行A', status: 'pending', estimateMin: 2 },
  ],
}];

const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (u.pathname === '/' || u.pathname === '/mobile.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(ROOT, 'mobile.html')));
  } else if (u.pathname.endsWith('/api/v1/state')) {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, serverTime: Date.now(), syncedAt: Date.now(), user: { name: 'subagent-verify' }, state: { tasks } }));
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
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      errors.push(`exception: ${d.text || ''} ${d.exception && d.exception.description || ''}`.trim());
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('console.error: ' + (msg.params.args || []).map((a) => a.value || a.description || '').join(' '));
    }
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

async function go(cdp, w, h, mobile) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile });
  await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  for (let i = 0; i < 30; i++) {
    await wait(200);
    const n = await evalJs(cdp, 'document.querySelectorAll(".status-col").length');
    if (n > 0) break;
  }
  await wait(450);
}

const MEASURE_EXPR = `JSON.stringify((() => {
  const q = (s) => document.querySelector(s);
  const out = { iw: innerWidth, ih: innerHeight,
    docSw: document.documentElement.scrollWidth, docCw: document.documentElement.clientWidth, groups: {} };
  const sg = q('[data-role="status-grid"]');
  out.cols = sg ? getComputedStyle(sg).gridTemplateColumns : '';
  const list = q('#list'); if (list) { out.listSw = list.scrollWidth; out.listCw = list.clientWidth; }
  document.querySelectorAll('.status-col').forEach((col) => {
    const key = col.getAttribute('data-group');
    const ul = col.querySelector('ul[data-group-list]');
    const lis = Array.from(ul.querySelectorAll('li'));
    const ur = ul.getBoundingClientRect();
    const cs = getComputedStyle(ul);
    const br = col.querySelector('[data-group-expand]');
    const hr = col.querySelector('[data-group-toggle]');
    const fully = lis.map((li) => {
      const b = li.getBoundingClientRect();
      return b.height > 0 && b.top >= ur.top - 1 && b.bottom <= ur.bottom + 1;
    });
    const brr = br ? br.getBoundingClientRect() : null;
    out.groups[key] = {
      n: lis.length, cls: col.className,
      maxH: ul.style.maxHeight, computedMaxH: cs.maxHeight,
      ovY: cs.overflowY, sh: ul.scrollHeight, ch: ul.clientHeight, st: ul.scrollTop,
      fully, btnText: br ? br.textContent : null,
      btnVisible: !!(brr && brr.height > 0 && brr.width > 0),
      headAria: hr ? hr.getAttribute('aria-expanded') : null,
      ulDisplay: getComputedStyle(ul).display,
    };
  });
  return out;
})())`;

async function measure(cdp) { return JSON.parse(await evalJs(cdp, MEASURE_EXPR)); }

async function clickGroup(cdp, groupKey, attr) {
  await evalJs(cdp, `(() => { const b = document.querySelector('[data-group="${groupKey}"] [${attr}]'); if (b) b.click(); return !!b; })()`);
}

// 限高分组的基础断言：前 4 条完整可见、第 5 条不可完整可见、组内可滚动、提示按钮文案正确。
function assertLimited(label, g, key, expectN) {
  check(`${label} ${key} 分组条目数=${expectN}`, g && g.n === expectN, g ? `n=${g.n}` : '分组不存在');
  if (!g) return;
  check(`${label} ${key} 标记为受限分组`, /is-limited/.test(g.cls), g.cls);
  const expectLeft = expectN - 4;
  check(`${label} ${key} 提示按钮文案「还有 ${expectLeft} 项 · 展开」`,
    g.btnVisible && new RegExp(`还有 ${expectLeft} 项 · 展开`).test(g.btnText || ''),
    JSON.stringify({ btnText: g.btnText, btnVisible: g.btnVisible }));
  check(`${label} ${key} 列表组内可滚动`,
    ['auto', 'scroll'].includes(g.ovY) && g.sh > g.ch + 1 && parseFloat(g.maxH) > 0,
    JSON.stringify({ ovY: g.ovY, sh: g.sh, ch: g.ch, maxH: g.maxH }));
  const first4 = [0, 1, 2, 3].every((i) => g.fully[i]);
  check(`${label} ${key} 前 4 条完整可见`, first4, JSON.stringify(g.fully));
  check(`${label} ${key} 第 5 条不完全可见`, !g.fully[4], JSON.stringify(g.fully));
}

async function verifyViewport(cdp, label, w, h, mobile, doToggle) {
  await go(cdp, w, h, mobile);
  const m = await measure(cdp);
  console.log(`\n===== ${label} ${w}×${h} =====`);
  check(`${label} 视口尺寸正确`, m.iw === w && m.ih === h, `iw=${m.iw} ih=${m.ih}`);
  check(`${label} 无文档横向溢出`, m.docSw <= m.docCw + 1, `sw=${m.docSw} cw=${m.docCw}`);
  if (m.listSw != null) check(`${label} 列表区无横向溢出`, m.listSw <= m.listCw + 1, `sw=${m.listSw} cw=${m.listCw}`);
  check(`${label} 分组条目计数正确`,
    m.groups.done && m.groups.done.n === 5 && m.groups.doing && m.groups.doing.n === 1 && m.groups.wait && m.groups.wait.n === 6,
    JSON.stringify({ done: m.groups.done && m.groups.done.n, doing: m.groups.doing && m.groups.doing.n, wait: m.groups.wait && m.groups.wait.n }));

  assertLimited(label, m.groups.done, 'done', 5);
  assertLimited(label, m.groups.wait, 'wait', 6);

  const doing = m.groups.doing;
  check(`${label} doing 分组（1 条）不显示展开按钮`, doing && !doing.btnText, doing && doing.btnText);
  check(`${label} doing 分组不设置 maxHeight`, doing && doing.maxH === '' && !/is-limited/.test(doing.cls),
    JSON.stringify({ maxH: doing && doing.maxH, cls: doing && doing.cls }));

  // 组内滚动到底，第 5/6 条可见
  await evalJs(cdp, `(() => { const ul = document.querySelector('[data-group="wait"] ul'); if (ul) { ul.scrollTop = ul.scrollHeight; } return true; })()`);
  await wait(200);
  const sc = await measure(cdp);
  check(`${label} 组内滚动生效且第 5/6 条可见`,
    sc.groups.wait.st > 0 && sc.groups.wait.fully[4] && sc.groups.wait.fully[5],
    JSON.stringify({ st: sc.groups.wait.st, fully: sc.groups.wait.fully }));
  await evalJs(cdp, `(() => { const s = document.querySelector('[data-group="wait"]'); if (s) s.scrollIntoView({ block: 'start' }); return true; })()`);
  await wait(200);
  await shoot(cdp, `${label}-scrolled.png`);

  if (w >= 960) {
    const cols = (m.cols || '').split(' ').filter(Boolean);
    check(`${label} 平板保持三列 grid`, cols.length === 3, m.cols);
  }

  if (doToggle) {
    // 展开 → 全部可见、无内部纵向裁切、按钮变收起
    await clickGroup(cdp, 'wait', 'data-group-expand');
    await wait(350);
    const ex = await measure(cdp);
    const g = ex.groups.wait;
    check(`${label} 展开后显示全部 6 条且无内部裁切`,
      /is-expanded/.test(g.cls) && g.fully.every(Boolean) && g.sh <= g.ch + 1,
      JSON.stringify({ cls: g.cls, fully: g.fully, sh: g.sh, ch: g.ch, maxH: g.maxH }));
    check(`${label} 展开后按钮变为「收起，仅看前 4 条」`, /收起，仅看前 4 条/.test(g.btnText || ''), g.btnText);
    await evalJs(cdp, `(() => { const s = document.querySelector('[data-group="wait"]'); if (s) s.scrollIntoView({ block: 'start' }); return true; })()`);
    await wait(200);
    await shoot(cdp, `${label}-expanded.png`);
    // 收起 → 恢复限高
    await clickGroup(cdp, 'wait', 'data-group-expand');
    await wait(350);
    const co = await measure(cdp);
    const cg = co.groups.wait;
    check(`${label} 收起后恢复 4 条限高与滚动`,
      !/is-expanded/.test(cg.cls) && cg.fully[3] && !cg.fully[4] && cg.sh > cg.ch + 1 && /还有 2 项 · 展开/.test(cg.btnText || ''),
      JSON.stringify({ cls: cg.cls, fully: cg.fully, btnText: cg.btnText }));
  }
  return m;
}

async function main() {
  fs.mkdirSync(EVID, { recursive: true });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  if (!CHROME) throw new Error('未找到 Chrome 可执行文件');
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-limit-chrome-'));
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

    await cdp('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
    await wait(500);
    await evalJs(cdp, `localStorage.setItem('agent_monitor_token_v1','stub-token');localStorage.setItem('agent_monitor_user_v1',JSON.stringify({name:'subagent-verify'}));'ok'`);

    // 1) 三个视口基础限高 + 滚动 + 展开/收起（手机与平板各做一轮完整开关）
    await verifyViewport(cdp, 'phone-390', 390, 844, true, true);
    await shoot(cdp, 'phone-390-default.png');
    await verifyViewport(cdp, 'phone-768', 768, 1024, true, false);
    await shoot(cdp, 'phone-768-default.png');
    await verifyViewport(cdp, 'tablet-1152', 1152, 720, false, true);
    await shoot(cdp, 'tablet-1152-default.png');

    // 2) 手机分组标题折叠/展开（pgroup-head）仍可用
    await go(cdp, 390, 844, true);
    await clickGroup(cdp, 'wait', 'data-group-toggle');
    await wait(300);
    const collapsed = await measure(cdp);
    const cg = collapsed.groups.wait;
    check('手机 分组标题可折叠：列表与按钮隐藏', cg.headAria === 'false' && cg.ulDisplay === 'none' && !cg.btnVisible,
      JSON.stringify({ headAria: cg.headAria, ulDisplay: cg.ulDisplay, btnVisible: cg.btnVisible }));
    await shoot(cdp, 'phone-390-head-collapsed.png');
    await clickGroup(cdp, 'wait', 'data-group-toggle');
    await wait(300);
    const restored = await measure(cdp);
    check('手机 分组标题可再次展开恢复', restored.groups.wait.headAria === 'true' && restored.groups.wait.fully[3] && !restored.groups.wait.fully[4],
      JSON.stringify({ headAria: restored.groups.wait.headAria, fully: restored.groups.wait.fully }));

    // 3) 轮询/tick 刷新后：限高、展开状态、组内 scrollTop 保持
    // 3a. 默认限高：记录组内滚动位置，等待超过 2 秒轮询周期（含 1 秒 tick）
    await evalJs(cdp, `(() => { const ul = document.querySelector('[data-group="wait"] ul'); if (ul) ul.scrollTop = Math.round(ul.scrollHeight / 2); return true; })()`);
    const before = await measure(cdp);
    const beforeSt = before.groups.wait.st;
    await wait(2600);
    const afterPoll = await measure(cdp);
    const ag = afterPoll.groups.wait;
    check('轮询刷新后 限高仍生效',
      /is-limited/.test(ag.cls) && parseFloat(ag.maxH) > 0 && ag.sh > ag.ch + 1,
      JSON.stringify({ cls: ag.cls, maxH: ag.maxH, sh: ag.sh, ch: ag.ch }));
    check('轮询刷新后 组内 scrollTop 保留', Math.abs(ag.st - beforeSt) <= 3, JSON.stringify({ before: beforeSt, after: ag.st }));
    // 滚动位置非 0 时不按条目索引判断可见性；回到顶部后再核对前 4 条完整可见、第 5 条裁切
    await evalJs(cdp, `(() => { const ul = document.querySelector('[data-group="wait"] ul'); if (ul) ul.scrollTop = 0; return true; })()`);
    await wait(150);
    const agTop = await measure(cdp);
    check('轮询刷新后 顶部前 4 条完整可见 / 第 5 条裁切',
      agTop.groups.wait.fully[3] && !agTop.groups.wait.fully[4], JSON.stringify(agTop.groups.wait.fully));

    // 3b. 展开状态在刷新后保持
    await clickGroup(cdp, 'done', 'data-group-expand');
    await wait(350);
    const exBefore = await measure(cdp);
    check('展开 done 分组后按钮为收起态', /收起，仅看前 4 条/.test(exBefore.groups.done.btnText || ''), exBefore.groups.done.btnText);
    await wait(2600);
    const exAfter = await measure(cdp);
    const dg = exAfter.groups.done;
    check('轮询刷新后 展开状态保持', /is-expanded/.test(dg.cls) && /收起，仅看前 4 条/.test(dg.btnText || '') && dg.fully.every(Boolean),
      JSON.stringify({ cls: dg.cls, btnText: dg.btnText, fully: dg.fully }));

    // 4) resize / 横竖屏切换后限高重新计算正确
    await cdp('Emulation.setDeviceMetricsOverride', { width: 768, height: 1024, deviceScaleFactor: 2, mobile: true });
    await wait(400);
    const rs1 = await measure(cdp);
    const r1 = rs1.groups.wait;
    check('resize 到 768×1024 后 限高重新计算生效',
      r1.n === 6 && /is-limited/.test(r1.cls) && r1.sh > r1.ch + 1 && parseFloat(r1.maxH) > 0,
      JSON.stringify({ cls: r1.cls, sh: r1.sh, ch: r1.ch, maxH: r1.maxH }));
    check('resize 到 768×1024 后 无横向溢出', rs1.docSw <= rs1.docCw + 1, `sw=${rs1.docSw} cw=${rs1.docCw}`);
    await evalJs(cdp, `(() => { const ul = document.querySelector('[data-group="wait"] ul'); if (ul) ul.scrollTop = 0; return true; })()`);
    await wait(150);
    const rs1Top = await measure(cdp);
    check('resize 到 768×1024 后 顶部前 4 条完整可见 / 第 5 条裁切',
      rs1Top.groups.wait.fully[3] && !rs1Top.groups.wait.fully[4], JSON.stringify(rs1Top.groups.wait.fully));
    await shoot(cdp, 'resize-768-after.png');

    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await wait(400);
    const rs2 = await measure(cdp);
    const r2 = rs2.groups.wait;
    check('resize 回到 390×844 后 限高重新计算生效',
      r2.n === 6 && /is-limited/.test(r2.cls) && r2.sh > r2.ch + 1 && parseFloat(r2.maxH) > 0,
      JSON.stringify({ cls: r2.cls, sh: r2.sh, ch: r2.ch, maxH: r2.maxH }));
    check('resize 回到 390×844 后 无横向溢出', rs2.docSw <= rs2.docCw + 1, `sw=${rs2.docSw} cw=${rs2.docCw}`);
    await evalJs(cdp, `(() => { const ul = document.querySelector('[data-group="wait"] ul'); if (ul) ul.scrollTop = 0; return true; })()`);
    await wait(150);
    const rs2Top = await measure(cdp);
    check('resize 回到 390×844 后 顶部前 4 条完整可见 / 第 5 条裁切',
      rs2Top.groups.wait.fully[3] && !rs2Top.groups.wait.fully[4], JSON.stringify(rs2Top.groups.wait.fully));
    await shoot(cdp, 'resize-390-back.png');

    check('全程无页面 JS 运行时异常', errors.length === 0, errors.join(' | '));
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

  const summary = { pass, fail, failures, errors, evidenceDir: EVID, endedAt: new Date().toISOString() };
  fs.writeFileSync(path.join(EVID, 'verify-summary.json'), JSON.stringify(summary, null, 2));
  console.log(`\n分组限高回归汇总：PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('失败项：\n' + failures.join('\n')); process.exit(1); }
}

main().catch((e) => {
  console.error('分组限高验收异常:', e);
  try { server.close(); } catch (_) {}
  process.exit(1);
});
