#!/usr/bin/env node
// 把 agent-monitor 的 Trae 上报 Hook 幂等合并进 Trae 的 hooks.json，不破坏用户已有的其他 Hook。
//
// 用法：
//   node scripts/install-trae-hooks.mjs [--target <hooks.json>] [--dry-run] [--remove]
//
// 默认目标：%USERPROFILE%\.trae-cn\hooks.json（其他平台为 ~/.trae-cn/hooks.json）。
// 可用环境变量 QB_TRAE_HOOKS_FILE 覆盖，--target 优先级最高。
// 目标文件非合法 JSON 或 hooks 不是对象时：打印错误、退出码 1、绝不写文件。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_SCRIPT = path.join(ROOT, 'scripts', 'trae-hook.mjs');
const HOOK_COMMAND = `node "${HOOK_SCRIPT}"`;
const HOOK_TIMEOUT = 5;
const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

function parseArgs(argv) {
  const opts = { target: '', dryRun: false, remove: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--remove') opts.remove = true;
    else if (arg === '--target') opts.target = argv[++i] || '';
    else if (arg.startsWith('--target=')) opts.target = arg.slice('--target='.length);
    else {
      console.error(`未知参数：${arg}`);
      console.error('用法：node scripts/install-trae-hooks.mjs [--target <hooks.json>] [--dry-run] [--remove]');
      process.exit(1);
    }
  }
  return opts;
}

function defaultTarget() {
  return path.join(os.homedir(), '.trae-cn', 'hooks.json');
}

function resolveTarget(opts) {
  if (opts.target) return path.resolve(opts.target);
  const fromEnv = process.env.QB_TRAE_HOOKS_FILE;
  if (fromEnv && fromEnv.trim()) return path.resolve(fromEnv.trim());
  return defaultTarget();
}

// 我们的组识别标记：command 同时包含 agent-monitor 与 trae-hook.mjs（大小写不敏感）。
function isOurGroup(group) {
  if (!group || typeof group !== 'object') return false;
  const hooks = Array.isArray(group.hooks) ? group.hooks : [];
  return hooks.some((h) => {
    if (!h || typeof h !== 'object' || typeof h.command !== 'string') return false;
    const cmd = h.command.toLowerCase();
    return cmd.includes('agent-monitor') && cmd.includes('trae-hook.mjs');
  });
}

// 把我们这组里的 command/timeout 设为规范值，保留其他字段。
function syncGroup(group) {
  const hooks = Array.isArray(group.hooks) ? group.hooks : [];
  let touched = false;
  for (const h of hooks) {
    if (!h || typeof h !== 'object' || typeof h.command !== 'string') continue;
    const cmd = h.command.toLowerCase();
    if (!cmd.includes('agent-monitor') || !cmd.includes('trae-hook.mjs')) continue;
    const next = { ...h, command: HOOK_COMMAND, timeout: HOOK_TIMEOUT };
    // 保留字段顺序：type 优先，其次 command/timeout，其余字段跟在后面。
    delete h.command;
    delete h.timeout;
    for (const [k, v] of Object.entries(next)) h[k] = v;
    touched = true;
  }
  return touched;
}

function readTarget(file) {
  if (!fs.existsSync(file)) return { config: { version: 1, hooks: {} }, existed: false };
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { error: `无法读取 ${file}：${err && err.message}` };
  }
  let config;
  try {
    config = JSON.parse(raw);
  } catch (err) {
    return { error: `${file} 不是合法 JSON（${err && err.message}），已中止，未写入任何内容。` };
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    return { error: `${file} 顶层不是对象，已中止，未写入任何内容。` };
  }
  if (config.hooks == null) config.hooks = {};
  if (typeof config.hooks !== 'object' || Array.isArray(config.hooks)) {
    return { error: `${file} 的 hooks 字段不是对象，已中止，未写入任何内容。` };
  }
  for (const event of EVENTS) {
    const value = config.hooks[event];
    if (value != null && !Array.isArray(value)) {
      return { error: `${file} 的 hooks.${event} 不是数组，已中止，未写入任何内容。` };
    }
  }
  return { config, existed: true };
}

function backupPathFor(file) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${file}.bak-${stamp}`;
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

function install(config) {
  const summary = {};
  for (const event of EVENTS) {
    const list = Array.isArray(config.hooks[event]) ? config.hooks[event] : [];
    const ours = [];
    const rest = [];
    for (const group of list) (isOurGroup(group) ? ours : rest).push(group);

    if (ours.length === 0) {
      rest.push({ hooks: [{ type: 'command', command: HOOK_COMMAND, timeout: HOOK_TIMEOUT }] });
      config.hooks[event] = rest;
      summary[event] = 'added';
    } else {
      const keep = ours[0];
      if (!Array.isArray(keep.hooks)) keep.hooks = [];
      const snapshot = JSON.stringify(keep);
      syncGroup(keep);
      // 去重：多余的我们的组丢弃，只保留一个组。
      rest.push(keep);
      config.hooks[event] = rest;
      summary[event] = ours.length > 1 || JSON.stringify(keep) !== snapshot ? 'updated' : 'unchanged';
    }
  }
  return summary;
}

function remove(config) {
  const summary = {};
  for (const event of EVENTS) {
    const list = config.hooks[event];
    if (!Array.isArray(list)) {
      summary[event] = 'unchanged';
      continue;
    }
    const kept = list.filter((group) => !isOurGroup(group));
    if (kept.length === list.length) {
      summary[event] = 'unchanged';
      continue;
    }
    if (kept.length === 0) delete config.hooks[event];
    else config.hooks[event] = kept;
    summary[event] = 'updated';
  }
  return summary;
}

function countChanges(summary) {
  return {
    added: Object.values(summary).filter((v) => v === 'added').length,
    updated: Object.values(summary).filter((v) => v === 'updated').length,
    unchanged: Object.values(summary).filter((v) => v === 'unchanged').length,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(HOOK_SCRIPT)) {
    console.error(`缺少上报脚本：${HOOK_SCRIPT}`);
    process.exit(1);
  }
  const target = resolveTarget(opts);
  const read = readTarget(target);
  if (read.error) {
    console.error(read.error);
    process.exit(1);
  }

  const before = JSON.stringify(read.config);
  const summary = opts.remove ? remove(read.config) : install(read.config);
  const after = JSON.stringify(read.config);
  const content = JSON.stringify(read.config, null, 2) + '\n';
  const counts = countChanges(summary);

  if (opts.dryRun) {
    console.log(JSON.stringify(read.config, null, 2));
  }

  let backup = '';
  if (!opts.dryRun && before !== after && read.existed) {
    backup = backupPathFor(target);
    fs.copyFileSync(target, backup);
    atomicWrite(target, content);
  } else if (!opts.dryRun && before !== after) {
    atomicWrite(target, content);
  }

  console.log(`${opts.remove ? '移除' : '安装'} Trae Hooks ${opts.dryRun ? '（--dry-run，未写入）' : ''}`);
  console.log(`目标：${target}`);
  for (const event of EVENTS) console.log(`  ${event}: ${summary[event]}`);
  console.log(`added=${counts.added} updated=${counts.updated} unchanged=${counts.unchanged}`);
  if (backup) console.log(`备份：${backup}`);
  if (!opts.dryRun && before === after) console.log('配置无变化，未写入。');
  process.exit(0);
}

main();
