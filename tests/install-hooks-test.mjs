#!/usr/bin/env node
// scripts/install-hooks.mjs 行为测试：全部用临时目录，绝不触碰真实 %USERPROFILE%\.trae-cn\hooks.json。
// 覆盖：--list 列表、--app trae 参数转发（--dry-run 不写文件）、--app doubao-work 个人插件提示、
//       未知 app 退出 1 且给出可用源与兜底提示、无参数/--help 打印用法。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(ROOT, 'scripts', 'install-hooks.mjs');

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

function run(args) {
  const r = spawnSync(process.execPath, [INSTALLER, ...args], {
    env: { ...process.env, QB_TRAE_HOOKS_FILE: '' },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', all: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

function main() {
  if (!fs.existsSync(INSTALLER)) {
    console.error(`缺少安装器：${INSTALLER}`);
    process.exit(1);
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'am-install-hooks-'));

  try {
    // ── 用例 1：--list 列出所有源与安装方式 ──
    const r1 = run(['--list']);
    check('用例1：--list 退出码 0', r1.status === 0, `${r1.status} ${r1.stderr}`);
    check('用例1：输出含 trae', /(^|\s|- )trae(\s|$)/m.test(r1.stdout) && r1.stdout.includes('trae'), r1.stdout);
    check('用例1：输出含 doubao-work', r1.stdout.includes('doubao-work'), r1.stdout);
    check('用例1：输出含安装方式（trae-hooks-json 或 全局 hooks.json）', /trae-hooks-json/.test(r1.stdout) || r1.stdout.includes('全局 hooks.json'), r1.stdout);
    check('用例1：输出含应用名与详情', r1.stdout.includes('Trae CN') && r1.stdout.includes('豆包工作') && r1.stdout.includes('hooks.json'), r1.stdout);

    // ── 用例 2：--app trae --dry-run --target 转给旧安装器，且不创建/修改文件 ──
    const fileA = path.join(tmpRoot, 'a', 'hooks.json');
    const r2 = run(['--app', 'trae', '--dry-run', '--target', fileA]);
    check('用例2：--app trae --dry-run 退出码 0', r2.status === 0, `${r2.status} ${r2.all}`);
    check('用例2：临时 hooks.json 未被创建', !fs.existsSync(fileA), fileA);
    check('用例2：输出透传旧安装器的报告', /added=\d+/.test(r2.stdout) && r2.stdout.includes(fileA), r2.stdout);

    // 2b：目标已存在时 --dry-run 不改字节、不产生备份
    const fileB = path.join(tmpRoot, 'b', 'hooks.json');
    fs.mkdirSync(path.dirname(fileB), { recursive: true });
    const before = JSON.stringify({ version: 1, hooks: { Notification: [{ hooks: [{ type: 'command', command: 'echo keep', timeout: 10 }] }] } }, null, 2);
    fs.writeFileSync(fileB, before, 'utf8');
    const r2b = run(['--app', 'trae', '--dry-run', '--target', fileB]);
    check('用例2b：--dry-run 退出码 0', r2b.status === 0, `${r2b.status} ${r2b.all}`);
    check('用例2b：文件字节未变', fs.readFileSync(fileB, 'utf8') === before, fs.readFileSync(fileB, 'utf8'));
    check('用例2b：不产生备份', fs.readdirSync(path.dirname(fileB)).length === 1, JSON.stringify(fs.readdirSync(path.dirname(fileB))));

    // 2c：真实安装（不带 --dry-run）确实写入，证明参数转发生效
    const r2c = run(['--app', 'trae', '--target', fileB]);
    check('用例2c：参数转发后真实写入退出码 0', r2c.status === 0, `${r2c.status} ${r2c.all}`);
    const cfg = JSON.parse(fs.readFileSync(fileB, 'utf8'));
    check('用例2c：写入 Trae 四事件 Hook', ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'].every((ev) => Array.isArray(cfg.hooks?.[ev])), JSON.stringify(cfg.hooks));

    // ── 用例 3：--app doubao-work 打印个人插件方案 ──
    const r3 = run(['--app', 'doubao-work']);
    check('用例3：退出码 0', r3.status === 0, `${r3.status} ${r3.all}`);
    check('用例3：输出含「个人插件」', r3.stdout.includes('个人插件'), r3.stdout);
    check('用例3：输出含 doubao-work-plugin', r3.stdout.includes('doubao-work-plugin'), r3.stdout);

    // ── 用例 4：未知 app → 退出 1 且给出可用源与兜底提示 ──
    const r4 = run(['--app', 'nope']);
    check('用例4：未知 app 退出码 1', r4.status === 1, `${r4.status} ${r4.all}`);
    check('用例4：输出含可用源列表', r4.all.includes('trae') && r4.all.includes('doubao-work'), r4.all);
    check('用例4：输出含 hook-bridge --source 提示', r4.all.includes('hook-bridge.mjs --source'), r4.all);
    check('用例4：输出含 progress.mjs run 兜底提示', r4.all.includes('progress.mjs run'), r4.all);

    // ── 用例 5：无参数 / --help 打印用法并退出 0 ──
    const r5 = run([]);
    check('用例5：无参数退出码 0', r5.status === 0, `${r5.status} ${r5.all}`);
    check('用例5：输出含用法', r5.stdout.includes('用法') && r5.stdout.includes('--app'), r5.stdout);
    const r5b = run(['--help']);
    check('用例5：--help 退出码 0 且输出用法', r5b.status === 0 && r5b.stdout.includes('用法'), `${r5b.status} ${r5b.stdout}`);

    // ── 用例 6：--list 不写任何文件 ──
    check('用例6：--list 未创建临时文件', !fs.existsSync(fileA) && fs.readdirSync(tmpRoot).sort().join(',') === 'b', JSON.stringify(fs.readdirSync(tmpRoot)));
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nHook 安装器分发测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

main();
