#!/usr/bin/env node
// 通用 Hook 桥接脚本：第三方软件 Hook 命令写成
//   node "<仓库>\scripts\hook-bridge.mjs" --source <id>
// 即可把活动上报到本机 monitor；事件名、字段与安装方式由 hooks/sources.mjs 决定。
//
// 与 scripts/trae-hook.mjs 相同：stdout 恒为空，任何错误静默 exit 0，
// 只有 AGENT_MONITOR_HOOK_DEBUG=1 时向 stderr 写诊断。

import { getHookSource } from '../hooks/sources.mjs';
import { runHookBridge } from './lib/hook-bridge-core.mjs';

const DEBUG = process.env.AGENT_MONITOR_HOOK_DEBUG === '1';

function dbg(msg) {
  if (DEBUG) process.stderr.write(`[hook-bridge] ${msg}\n`);
}

// 只认 --source <id> / --source=<id>；未知参数忽略，避免拖慢被 Hook 拦截的软件。
function parseSource(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--source') return argv[i + 1] || '';
    if (arg.startsWith('--source=')) return arg.slice('--source='.length);
  }
  return '';
}

const sourceId = parseSource(process.argv.slice(2)).trim();

if (!sourceId) {
  dbg('skip: missing --source <id>');
  process.exit(0);
}

if (!getHookSource(sourceId)) {
  dbg(`skip: unknown source "${sourceId}"`);
  process.exit(0);
}

runHookBridge(sourceId);
