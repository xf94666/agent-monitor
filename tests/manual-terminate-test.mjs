#!/usr/bin/env node
// 手动终止集成测试：本机 /api/terminate + 云端 /api/v1/terminate 同步、防复活、持久化与页面入口静态校验。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, tries = 80, gap = 100) {
  for (let i = 0; i < tries; i++) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(gap);
  }
  return null;
}
function postJson(url, body, headers = {}) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

// ---------- 1. 本机 monitor：/api/terminate 写 terminated.json，任务文件不改 ----------
const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), 'am-terminate-local-'));
const portLocal = 19361;
let srvLocal = null;
try {
  const envLocal = { ...process.env, QB_AGENT_MONITOR_DIR: tmpLocal };
  delete envLocal.AGENT_MONITOR_TASK_ID;
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'progress.mjs'), 'start', '本机终止测试', '--step', '运行中'], { env: envLocal, encoding: 'utf8' });
  const id = (String(r.stdout).match(/已创建任务\s+(\S+)/) || [])[1] || '';
  check('准备本机任务', r.status === 0 && !!id, r.stderr || r.stdout);
  const taskFile = path.join(tmpLocal, 'tasks', `${id}.json`);
  const originalRaw = fs.readFileSync(taskFile, 'utf8');

  srvLocal = spawn(process.execPath, [path.join(ROOT, 'monitor.mjs')], {
    env: { ...envLocal, QB_MONITOR_PORT: String(portLocal), QB_MONITOR_NO_WINDOW: '1' },
    stdio: 'ignore',
  });
  const baseLocal = `http://127.0.0.1:${portLocal}`;
  const ready = await waitFor(async () => (await fetch(baseLocal + '/api/health')).ok);
  check('本机监控已启动', !!ready);
  const state1 = await (await fetch(baseLocal + '/api/state')).json();
  const beforeTask = (state1.tasks || []).find((t) => t.id === id);
  check('终止前任务为 running 且未终止', beforeTask && beforeTask.status === 'running' && !beforeTask.terminated, JSON.stringify(beforeTask && { status: beforeTask.status, terminated: beforeTask.terminated }));

  const bad = await postJson(baseLocal + '/api/terminate', {});
  check('本机 terminate 空 id 返回 400', bad.status === 400);
  const res = await postJson(baseLocal + '/api/terminate', { id });
  const body = await res.json();
  check('本机 terminate 返回 ok 与时间', res.status === 200 && body.ok === true && body.id === id && body.terminatedAtMs > 0, JSON.stringify(body));
  const state2 = await (await fetch(baseLocal + '/api/state')).json();
  const afterTask = (state2.tasks || []).find((t) => t.id === id);
  check('本机 /api/state 任务变为 terminated', afterTask && afterTask.status === 'terminated' && afterTask.terminated === true && afterTask.stalled === false, JSON.stringify(afterTask && { status: afterTask.status, terminated: afterTask.terminated }));
  check('原始任务 JSON 未被修改', fs.readFileSync(taskFile, 'utf8') === originalRaw);
  const termFile = path.join(tmpLocal, 'terminated.json');
  const termData = fs.existsSync(termFile) ? JSON.parse(fs.readFileSync(termFile, 'utf8')) : null;
  check('本机写入 terminated.json 映射', termData && termData.tasks && !!termData.tasks[id], JSON.stringify(termData && termData.tasks));
} finally {
  try { if (srvLocal) srvLocal.kill(); } catch {}
  try { fs.rmSync(tmpLocal, { recursive: true, force: true }); } catch {}
}

// ---------- 2. 云端 cloud.mjs：/api/v1/terminate 鉴权、持久化、防本地推送复活 ----------
const tmpCloud = fs.mkdtempSync(path.join(os.tmpdir(), 'am-terminate-cloud-'));
const authPort = 19363, cloudPort = 19362;
const authServer = http.createServer((req, res) => {
  if (req.url === '/api/v1/verify' && req.method === 'POST') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(raw || '{}'); } catch {}
      if (j.token === 'good-token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, user: { name: 'tester', mustChangePassword: false } }));
      } else {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'bad token' }));
      }
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});
let cloudProc = null;
try {
  await new Promise((resolve) => authServer.listen(authPort, '127.0.0.1', resolve));
  const cloudEnv = {
    ...process.env,
    MONITOR_CLOUD_HOST: '127.0.0.1',
    MONITOR_CLOUD_PORT: String(cloudPort),
    MONITOR_CLOUD_DATA: tmpCloud,
    MONITOR_SYNC_KEY: 'test-sync-key',
    MONITOR_AUTH_URL: `http://127.0.0.1:${authPort}`,
    MONITOR_APP_ID: 'agent-monitor',
  };
  async function startCloud() {
    cloudProc = spawn(process.execPath, [path.join(ROOT, 'cloud.mjs')], { env: cloudEnv, stdio: 'ignore' });
    return await waitFor(async () => (await fetch(`http://127.0.0.1:${cloudPort}/api/v1/health`)).ok);
  }
  check('云端服务已启动', !!(await startCloud()));
  const baseCloud = `http://127.0.0.1:${cloudPort}`;
  const task = { id: 'cloud-term-task', title: '云端终止测试', project: 'test', status: 'running', steps: [{ id: 's1', title: '进行中', agent: '主代理', status: 'doing' }], history: [] };
  const now = Date.now();
  const snap = { ok: true, serverTime: now, sentAt: now, sourceName: 'test', errors: [], activeCount: 1, totalCount: 1, staleCount: 0, tasks: [task] };
  const ing1 = await postJson(baseCloud + '/api/v1/ingest', snap, { 'X-Monitor-Key': 'test-sync-key' });
  const ing1j = await ing1.json();
  check('首次 ingest 被接受并返回 epoch', ing1.status === 200 && ing1j.ok === true && !!ing1j.epoch, JSON.stringify(ing1j));
  const hb0 = await (await postJson(baseCloud + '/api/v1/heartbeat', { protocol: 2, epoch: ing1j.epoch, sourceName: 'test', sentAt: now }, { 'X-Monitor-Key': 'test-sync-key' })).json();
  check('heartbeat 返回 terminated 映射', hb0.ok === true && hb0.terminated && Object.keys(hb0.terminated).length === 0, JSON.stringify(hb0));

  const noAuth = await postJson(baseCloud + '/api/v1/terminate', { id: task.id });
  check('手机 terminate 无 token 返回 401', noAuth.status === 401);
  const missing = await postJson(baseCloud + '/api/v1/terminate', { id: 'no-such-task' }, { Authorization: 'Bearer good-token' });
  check('手机 terminate 不存在任务返回 404', missing.status === 404);
  const term = await postJson(baseCloud + '/api/v1/terminate', { id: task.id }, { Authorization: 'Bearer good-token' });
  const termJ = await term.json();
  check('手机 terminate 成功并 bump rev', term.status === 200 && termJ.ok === true && termJ.rev > 0, JSON.stringify(termJ));
  check('云端写入 terminated.json', (() => {
    try { const x = JSON.parse(fs.readFileSync(path.join(tmpCloud, 'terminated.json'), 'utf8')); return !!(x.tasks && x.tasks[task.id]); } catch { return false; }
  })());

  const st1 = await (await fetch(baseCloud + '/api/v1/state', { headers: { Authorization: 'Bearer good-token' } })).json();
  const stTask1 = (st1.state && st1.state.tasks || []).find((t) => t.id === task.id);
  check('云端 state 返回 terminated 任务', stTask1 && stTask1.status === 'terminated' && stTask1.terminated === true, JSON.stringify(stTask1 && { status: stTask1.status, terminated: stTask1.terminated }));

  // 本地继续推送原任务（even full snapshot）不得复活
  const ing2 = await postJson(baseCloud + '/api/v1/ingest', { ...snap, serverTime: now + 1000, sentAt: now + 1000, tasks: [task] }, { 'X-Monitor-Key': 'test-sync-key' });
  const ing2j = await ing2.json();
  check('再次 ingest 响应带回 terminated 映射', ing2.status === 200 && ing2j.ok === true && ing2j.terminated && Number(ing2j.terminated[task.id]) > 0, JSON.stringify(ing2j.terminated));
  const st2 = await (await fetch(baseCloud + '/api/v1/state', { headers: { Authorization: 'Bearer good-token' } })).json();
  const stTask2 = (st2.state && st2.state.tasks || []).find((t) => t.id === task.id);
  check('原任务再次推送后仍保持 terminated，不复活', stTask2 && stTask2.status === 'terminated' && stTask2.terminated === true, JSON.stringify(stTask2 && { status: stTask2.status, terminated: stTask2.terminated }));
  const hb1 = await (await postJson(baseCloud + '/api/v1/heartbeat', { protocol: 2, epoch: ing2j.epoch || ing1j.epoch, sourceName: 'test', sentAt: now + 2000 }, { 'X-Monitor-Key': 'test-sync-key' })).json();
  check('heartbeat 持续返回 terminated 供本机同步', hb1.ok === true && hb1.terminated && Number(hb1.terminated[task.id]) > 0, JSON.stringify(hb1.terminated));

  // 重启云端后终止状态仍存在
  try { cloudProc.kill(); } catch {}
  await sleep(250);
  check('云端重启后 terminated 持久化仍生效', !!(await startCloud()) && (() => {
    try { const x = JSON.parse(fs.readFileSync(path.join(tmpCloud, 'terminated.json'), 'utf8')); return !!(x.tasks && x.tasks[task.id]); } catch { return false; }
  })());
  const st3 = await (await fetch(baseCloud + '/api/v1/state', { headers: { Authorization: 'Bearer good-token' } })).json();
  const stTask3 = (st3.state && st3.state.tasks || []).find((t) => t.id === task.id);
  check('重启后 state 仍为 terminated', stTask3 && stTask3.status === 'terminated' && stTask3.terminated === true, JSON.stringify(stTask3 && { status: stTask3.status, terminated: stTask3.terminated }));
} finally {
  try { if (cloudProc) cloudProc.kill(); } catch {}
  try { authServer.close(); } catch {}
  try { fs.rmSync(tmpCloud, { recursive: true, force: true }); } catch {}
}

// ---------- 3. 桌面/手机页面入口静态校验 ----------
const idx = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const mob = fs.readFileSync(path.join(ROOT, 'mobile.html'), 'utf8');
check('桌面端包含终止按钮、两段确认与 /api/terminate 调用', idx.includes('data-terminate=') && idx.includes('data-terminate-confirm=') && idx.includes("fetch('/api/terminate'") && idx.includes('isTerminatedTask'));
check('手机端包含终止按钮、两段确认与 api/v1/terminate 调用', mob.includes('data-terminate=') && mob.includes('data-terminate-confirm=') && mob.includes("fetch('api/v1/terminate'") && mob.includes('isTerminatedTask'));
check('两端列表过滤 terminated 任务', idx.includes('!isTerminatedTask(t)') && mob.includes('visibleTasks'));

console.log(`\n手动终止集成测试汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);