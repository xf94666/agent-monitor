#!/usr/bin/env node
// 把仓库的 Git hooks 指向仓库内受版本管理的 .githooks/。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hooks = ['pre-commit', 'pre-push'];

for (const h of hooks) {
  const p = path.join(ROOT, '.githooks', h);
  if (!fs.existsSync(p)) {
    console.error(`缺少 hook：${p}`);
    process.exit(1);
  }
  try { fs.chmodSync(p, 0o755); } catch {}
}

execFileSync('git', ['-C', ROOT, 'config', 'core.hooksPath', '.githooks'], { stdio: 'inherit' });
const configured = execFileSync('git', ['-C', ROOT, 'config', '--get', 'core.hooksPath'], { encoding: 'utf8' }).trim();
console.log(`Git hooks 已启用：core.hooksPath=${configured}`);
console.log('提交前自动扫描暂存区并校验 worktree；推送前扫描已跟踪文件、运行扫描器自检并再次校验 worktree。');