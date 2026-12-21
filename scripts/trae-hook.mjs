#!/usr/bin/env node
// Trae CN Hooks 活动上报脚本（兼容薄壳）。
// 实际实现在 scripts/lib/hook-bridge-core.mjs，与其他软件共用同一套白名单与静默失败逻辑。
// Trae 的 Hook 是同步阻塞执行的，所以本脚本必须极快：任何错误/超时都静默 exit 0，stdout 始终为空。

import { runHookBridge } from './lib/hook-bridge-core.mjs';

runHookBridge('trae');
