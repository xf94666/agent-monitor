#!/usr/bin/env node
// 校验其他本地 worktree 是否已经收口到当前分支：
// - pre-commit：其他 worktree 不能有未合并提交或未提交改动（merge/rebase 过程自动放行）
// - pre-push：所有 worktree（含当前）必须干净，其他 worktree 分支必须已合并进当前 HEAD
// 不要求当前分支是 main，不影响功能分支与 PR 流程。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const modeArg = process.argv.slice(2).find((a) => a.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : 'pre-commit';
const root = process.cwd();
const rootNormForEnv = normalizePath(root);

function runGit(args, cwd = root) {
  const env = { ...process.env };
  // Git 在 pre-commit hook 里会注入当前仓库的 GIT_INDEX_FILE/GIT_DIR；检查其他 worktree 时必须隔离，否则会把当前索引误套到别的 worktree 上。
  if (normalizePath(cwd) !== rootNormForEnv) {
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_PREFIX;
    delete env.GIT_COMMON_DIR;
  }
  return spawnSync('git', args, { cwd, encoding: 'utf8', env });
}

function gitText(args, cwd = root) {
  const r = runGit(args, cwd);
  if (r.status !== 0) throw new Error((r.stderr || r.stdout || `git ${args.join(' ')} 失败`).trim());
  return r.stdout.trim();
}

function normalizePath(p) {
  let resolved = path.resolve(p);
  if (process.platform === 'win32') resolved = resolved.toLowerCase();
  return resolved;
}

function parseWorktrees() {
  const text = gitText(['worktree', 'list', '--porcelain']);
  const list = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (cur) list.push(cur);
      cur = { path: line.slice('worktree '.length), head: '', branch: '', detached: false, bare: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice('HEAD '.length).trim();
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim();
    } else if (cur && line === 'detached') {
      cur.detached = true;
    } else if (cur && line === 'bare') {
      cur.bare = true;
    }
  }
  if (cur) list.push(cur);
  return list;
}

function hasGitState(name) {
  const rel = runGit(['rev-parse', '--git-path', name]);
  if (rel.status !== 0) return false;
  const full = path.resolve(root, rel.stdout.trim());
  return fs.existsSync(full);
}

function inMergeOrRebase() {
  return ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply']
    .some((name) => hasGitState(name));
}

function refLabel(wt) {
  if (wt.branch) return wt.branch.replace(/^refs\/heads\//, '');
  if (wt.detached) return `(detached ${wt.head.slice(0, 7)})`;
  return '(unknown)';
}

function dirtyLines(wtPath) {
  const r = runGit(['status', '--porcelain', '--untracked-files=no'], wtPath);
  if (r.status !== 0) return [];
  return r.stdout.split(/\r?\n/).map((x) => x.trimEnd()).filter(Boolean);
}

if (!['pre-commit', 'pre-push'].includes(mode)) {
  console.error(`git-worktree-guard: 未知模式 ${mode}`);
  process.exit(2);
}

let currentBranch = '';
try {
  currentBranch = gitText(['rev-parse', '--abbrev-ref', 'HEAD']);
} catch (e) {
  console.error(`git-worktree-guard: 无法读取当前分支：${e.message}`);
  process.exit(1);
}
const targetLabel = currentBranch === 'HEAD' ? 'detached HEAD' : currentBranch;

if (mode === 'pre-commit' && inMergeOrRebase()) {
  console.log('[worktree-guard] 检测到 merge/rebase/cherry-pick 进行中，暂不检查其他 worktree；合并完成后提交/推送时再校验。');
  process.exit(0);
}

let worktrees;
try {
  worktrees = parseWorktrees();
} catch (e) {
  console.error(`git-worktree-guard: 无法列出 worktree：${e.message}`);
  process.exit(1);
}

const rootNorm = normalizePath(root);
const problems = [];

for (const wt of worktrees) {
  if (wt.bare) continue;
  const isCurrent = normalizePath(wt.path) === rootNorm;
  if (isCurrent && mode === 'pre-commit') continue;

  const dirty = dirtyLines(wt.path);
  let merged = true;
  let aheadCount = 0;
  let aheadLog = [];

  if (!isCurrent) {
    const ref = wt.branch || wt.head;
    if (!ref) {
      merged = false;
      aheadLog = ['无法解析该 worktree 的分支或 HEAD'];
    } else {
      const anc = runGit(['merge-base', '--is-ancestor', ref, 'HEAD'], root);
      merged = anc.status === 0;
      if (!merged) {
        const cnt = runGit(['rev-list', '--count', `HEAD..${ref}`], root);
        aheadCount = cnt.status === 0 ? Number(cnt.stdout.trim()) || 0 : 0;
        const log = runGit(['log', '--oneline', `HEAD..${ref}`, '-n', '5'], root);
        aheadLog = log.status === 0
          ? log.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
          : [];
      }
    }
  }

  if (!merged || dirty.length > 0) {
    problems.push({ wt, label: refLabel(wt), merged, aheadCount, aheadLog, dirty });
  }
}

if (problems.length > 0) {
  const action = mode === 'pre-commit' ? '提交' : '推送';
  console.error(`[worktree-guard] ${action}被拒绝：以下 worktree 尚未合并到当前分支 ${targetLabel}，或仍有未提交改动。`);
  for (const p of problems) {
    console.error(`  - ${p.wt.path} [${p.label}]`);
    if (!p.merged) {
      console.error(`    未合并提交 ${p.aheadCount} 个${p.aheadLog.length ? '：' : ''}`);
      for (const line of p.aheadLog) console.error(`      ${line}`);
      const branchName = p.wt.branch ? p.wt.branch.replace(/^refs\/heads\//, '') : '';
      if (branchName) console.error(`    先合并：git merge ${branchName}`);
    }
    if (p.dirty.length > 0) {
      console.error(`    未提交改动：`);
      for (const line of p.dirty.slice(0, 8)) console.error(`      ${line}`);
      if (p.dirty.length > 8) console.error(`      ... 其余 ${p.dirty.length - 8} 项`);
      console.error('    请先在该 worktree 提交并合并，或清理改动。');
    }
  }
  console.error('处理完成后重新执行；不要使用 --no-verify 绕过。');
  process.exit(1);
}

process.exit(0);