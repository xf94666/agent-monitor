#!/usr/bin/env node
// Hook 安装器分发入口：按 hooks/sources.mjs 里的 install 策略把安装动作转给对应的既有安装器。
//
// 用法：
//   node scripts/install-hooks.mjs --list
//   node scripts/install-hooks.mjs --app trae [--dry-run|--remove|--target <path>]
//   node scripts/install-hooks.mjs --app doubao-work
//
// 说明：--app trae 的剩余参数会原样转发给 scripts/install-trae-hooks.mjs（不复制安装逻辑）；
// 豆包工作是个人插件方案，不写任何配置，只检查插件目录是否完整。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHookSource, listHookSources } from '../hooks/sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TRAE_INSTALLER = path.join(ROOT, 'scripts', 'install-trae-hooks.mjs');
const DOUBAO_HOOKS_JSON = path.join(ROOT, 'doubao-work-plugin', 'com.doubao', 'hooks', 'hooks.json');

const USAGE = [
  '用法：',
  '  node scripts/install-hooks.mjs --list',
  '  node scripts/install-hooks.mjs --app trae [--dry-run|--remove|--target <hooks.json>]',
  '  node scripts/install-hooks.mjs --app doubao-work',
  '',
  '说明：--app trae 的其余参数原样转给 scripts/install-trae-hooks.mjs；',
  '      豆包工作走个人插件（不写配置），只需在豆包工作里加载 doubao-work-plugin/。',
].join('\n');

function parseArgs(argv) {
  const opts = { list: false, help: false, app: '', rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') opts.list = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--app') opts.app = String(argv[++i] || '').trim();
    else if (arg.startsWith('--app=')) opts.app = arg.slice('--app='.length).trim();
    else opts.rest.push(arg);
  }
  return opts;
}

function printSourceList(write) {
  write('可用 Hook 源（--app <id>）：');
  for (const src of listHookSources()) {
    write(`- ${src.id}  ${src.appName}`);
    write(`    安装方式：${src.install.label}（${src.install.kind}）`);
    write(`    详情：${src.install.detail}`);
  }
}

function unknownApp(app) {
  console.error(`未知的 Hook 源：${app}`);
  console.error('');
  printSourceList((line) => console.error(line));
  console.error('');
  console.error('提示：');
  console.error('  自定义 Hook 命令：node scripts/hook-bridge.mjs --source <id>');
  console.error('  没有 Hook 的软件：node scripts/progress.mjs run --step <id> --agent <name> -- <命令>');
}

function installTrae(rest) {
  if (!fs.existsSync(TRAE_INSTALLER)) {
    console.error(`缺少 Trae 安装器：${TRAE_INSTALLER}`);
    process.exit(1);
  }
  const r = spawnSync(process.execPath, [TRAE_INSTALLER, ...rest], { stdio: 'inherit' });
  if (r.error) {
    console.error(`执行 ${TRAE_INSTALLER} 失败：${r.error.message}`);
    process.exit(1);
  }
  process.exit(typeof r.status === 'number' ? r.status : 1);
}

function installDoubaoWork() {
  if (!fs.existsSync(DOUBAO_HOOKS_JSON)) {
    console.error(`缺少豆包工作插件 Hook 配置：${DOUBAO_HOOKS_JSON}`);
    console.error('请确认仓库里存在 doubao-work-plugin/com.doubao/hooks/hooks.json。');
    process.exit(1);
  }
  console.log('个人插件方案无需写入配置，请在豆包工作加载 doubao-work-plugin/');
  console.log(`插件根目录：${path.join(ROOT, 'doubao-work-plugin')}`);
  console.log(`Hook 配置：${DOUBAO_HOOKS_JSON}`);
  process.exit(0);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.list) {
    printSourceList((line) => console.log(line));
    process.exit(0);
  }
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!opts.app) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!getHookSource(opts.app)) {
    unknownApp(opts.app);
    process.exit(1);
  }
  if (opts.app === 'trae') installTrae(opts.rest);
  if (opts.app === 'doubao-work') installDoubaoWork();
  // 新增源但还没接安装动作时，明确报错而不是静默成功。
  console.error(`源 ${opts.app} 尚未接入安装动作。`);
  process.exit(1);
}

main();
