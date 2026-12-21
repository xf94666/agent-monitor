#!/usr/bin/env node
// 兼容薄壳：参数原样转发给 progress.mjs run，退出码透传；实际逻辑统一在 progress.mjs。
// 适用于你自己启动的 CLI agent / 脚本；平台托管子代理没有独立进程时，仍需要 Harness hook。
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'progress.mjs');

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  const r = spawnSync(process.execPath, [CLI, 'run', '--help'], { stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}

const r = spawnSync(process.execPath, [CLI, 'run', ...argv], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
