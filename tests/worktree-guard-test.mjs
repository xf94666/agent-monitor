// worktree 合并校验测试：当前任务分支不需要是 main；其他 worktree 未合并/脏时拦截，合并后放行。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'scripts', 'git-worktree-guard.mjs');
let failed = 0;
function check(cond, msg) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${msg}`);
  if (!cond) failed++;
}
function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(' ')} 失败: ${r.stderr || r.stdout}`);
  }
  return r.stdout;
}
function guard(mode, cwd) {
  return spawnSync(process.execPath, [GUARD, `--mode=${mode}`], { cwd, encoding: 'utf8' });
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-worktree-guard-'));
const repo = path.join(tmp, 'repo');
const wtB = path.join(tmp, 'wt-b');
const wtC = path.join(tmp, 'wt-c');

try {
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main'], repo);
  git(['config', 'user.name', 'hook-test'], repo);
  git(['config', 'user.email', 'hook-test@example.invalid'], repo);
  git(['config', 'commit.gpgsign', 'false'], repo);
  write(path.join(repo, 'base.txt'), 'base\n');
  git(['add', 'base.txt'], repo);
  git(['commit', '-m', 'base'], repo);

  git(['switch', '-c', 'feat/a'], repo);
  git(['worktree', 'add', '-b', 'feat/b', wtB, 'feat/a'], repo);
  write(path.join(wtB, 'b.txt'), 'b1\n');
  git(['add', 'b.txt'], wtB);
  git(['commit', '-m', 'b work'], wtB);

  let r = guard('pre-commit', repo);
  check(r.status === 1, '当前分支 feat/a 上：worktree 分支 feat/b 未合并时 pre-commit 被拦截');
  check(r.stderr.includes('feat/b'), '拦截信息列出未合并分支 feat/b');
  check(r.stderr.includes('wt-b'), '拦截信息列出 worktree 路径');
  check(r.stderr.includes('未合并提交 1 个'), '拦截信息包含未合并提交数量');

  r = guard('pre-push', repo);
  check(r.status === 1, 'worktree 分支 feat/b 未合并时 pre-push 被拦截');

  git(['merge', '--no-ff', '--no-commit', 'feat/b'], repo);
  r = guard('pre-commit', repo);
  check(r.status === 0, 'merge 进行中（MERGE_HEAD 存在）时 pre-commit 放行，避免拦住合并动作');
  check(r.stdout.includes('merge/rebase'), 'merge 状态提示明确');
  git(['commit', '-m', 'merge feat/b'], repo);

  r = guard('pre-commit', repo);
  check(r.status === 0, 'feat/b 合并进 feat/a 后 pre-commit 放行（不要求当前分支是 main）');
  r = guard('pre-push', repo);
  check(r.status === 0, 'feat/b 合并进 feat/a 后 pre-push 放行');

  const hookIndexEnv = { ...process.env, GIT_INDEX_FILE: path.join(repo, '.git', 'index') };
  r = spawnSync(process.execPath, [GUARD, '--mode=pre-commit'], { cwd: repo, encoding: 'utf8', env: hookIndexEnv });
  check(r.status === 0 && !r.stderr.includes('未提交改动'), 'hook 注入 GIT_INDEX_FILE 时不误判其他 worktree 为脏');

  write(path.join(wtB, 'b.txt'), 'b1 dirty\n');
  r = guard('pre-commit', repo);
  check(r.status === 1, '其他 worktree 有未提交改动时 pre-commit 被拦截');
  check(r.stderr.includes('未提交改动') && r.stderr.includes('b.txt'), '拦截信息列出脏文件');
  git(['checkout', '--', 'b.txt'], wtB);

  write(path.join(repo, 'base.txt'), 'base dirty\n');
  r = guard('pre-commit', repo);
  check(r.status === 0, 'pre-commit 不检查当前 worktree 的暂存/工作区改动');
  r = guard('pre-push', repo);
  check(r.status === 1, '当前 worktree 有未提交改动时 pre-push 被拦截');
  git(['checkout', '--', 'base.txt'], repo);

  git(['worktree', 'add', '-b', 'feat/c', wtC, 'feat/a'], repo);
  write(path.join(wtC, 'c.txt'), 'c1\n');
  git(['add', 'c.txt'], wtC);
  git(['commit', '-m', 'c work'], wtC);
  r = guard('pre-push', repo);
  check(r.status === 1 && r.stderr.includes('feat/c'), '新增未合并 worktree 分支 feat/c 时 pre-push 再次被拦截');
  git(['merge', '--no-ff', '--no-edit', 'feat/c'], repo);
  r = guard('pre-push', repo);
  check(r.status === 0, 'feat/c 合并后 pre-push 放行');

  const hookCommit = fs.readFileSync(path.join(ROOT, '.githooks', 'pre-commit'), 'utf8');
  const hookPush = fs.readFileSync(path.join(ROOT, '.githooks', 'pre-push'), 'utf8');
  check(hookCommit.includes('git-worktree-guard.mjs --mode=pre-commit'), 'pre-commit hook 已接入 worktree 校验');
  check(hookPush.includes('git-worktree-guard.mjs --mode=pre-push'), 'pre-push hook 已接入 worktree 校验');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\nworktree 合并校验测试全部通过');