# Hook 源注册表与通用上报通道

`hooks/sources.mjs` 是 Hook 上报的唯一注册表：每个软件一条源配置（`appName` / `agent` / `role` / `runPrefix` / `switchPhase` / `fields` / `events` / `aliases` / `workspaceRootsFallback` / `install`）。监控端只保留通用端点 `POST /api/hooks/<source>`（`/api/hooks/doubao-work`、`/api/hooks/trae` 是它的别名），桥接脚本 `scripts/hook-bridge.mjs --source <id>` 统一读 stdin、按白名单转发，安装器 `scripts/install-hooks.mjs` 按 `install.kind` 分发。用户可见的结果不变：命中任务的代理列表出现对应软件的活动阶段，`turn_end`（`Stop`）后该 run 变 `done` 且不再续命；新增软件只需加注册表配置，不改监控端主流程。

| 功能 | 入口 | 验收点 | 对应测试 | 覆盖状态 |
| --- | --- | --- | --- | --- |
| Hook 源注册表与通用上报通道 | `hooks/sources.mjs`（注册表与 `getHookSource` / `resolveHookEvent` / `describeHookEvent` / `listHookSources`）；监控端 `POST /api/hooks/<source>`；`scripts/hook-bridge.mjs --source <id>`；`scripts/install-hooks.mjs --list / --app <id>` | 注册表条目字段完整且 `runPrefix` 全表唯一；原始事件经 `aliases` 解析为标准事件、未知事件返回空串；通用端点未知 source 返回 400 `unknown source`，别名响应 `source` 与请求一致且带 `canonical`，run 记录含 `source`/`event`；桥接脚本白名单与静默失败（`stdout` 为空、`exit 0`）；`install-hooks --list` 只读、`--app trae` 透传 `--dry-run/--remove/--target`、`--app doubao-work` 只校验插件包、未知 app 退出 1；豆包/Trae 旧端点回归全绿 | `tests/hook-registry-test.mjs`、`tests/generic-hook-endpoint-test.mjs`、`tests/hook-bridge-test.mjs`、`tests/install-hooks-test.mjs`；回归 `tests/doubao-work-hooks-test.mjs`、`tests/doubao-work-plugin-test.mjs`、`tests/trae-hooks-test.mjs`、`tests/trae-hook-script-test.mjs`、`tests/trae-hooks-install-test.mjs` | 已自动化：注册表 34/34、通用端点 28/28、桥接 44/44、安装器 24/24；豆包 52/52、Trae 43/43、插件与全链路回归通过 |

## Sub-features

- **单一事实来源**：`hooks/sources.mjs` 零依赖，可被 monitor、CLI 脚本与测试直接 `import`；导出 `CANONICAL_EVENTS`（`session_start` / `prompt` / `tool_start` / `tool_end` / `turn_end`）、`getHookSource(id)`（未知返回 `null`）、`resolveHookEvent(source, raw)`（无法识别返回空串）、`describeHookEvent(source, canonical, toolName)`（无 `events` 映射返回 `null`）、`listHookSources()`（`--list` 用）。监控端不再保留第二份事件/字段映射。
- **标准事件 + 别名**：`UserPromptSubmit` → `prompt`、`PreToolUse` → `tool_start`、`PostToolUse` → `tool_end`、`Stop` → `turn_end`、`SessionStart` → `session_start`。`session_start` 目前只是标准事件名占位：Trae 有别名但注册表没有 `events.session_start`，因此会被判 `invalid event`（400）并在桥接层跳过，不写任何文件。
- **注册表字段**：`runPrefix` 全表唯一（`doubao-work-` / `trae-`），决定 runId 与会话切换时定位本源旧心跳；`fields` 是字段 → 截断长度白名单（未列出字段一律不读取）；`events` 定义 `{ phase, progress, status, toolProgress? }`，`toolProgress` 的 `{tool}` 用 `tool_name` 替换；`switchPhase` 是同一 session 切到别的任务时旧 run 的关闭 phase；`workspaceRootsFallback` 控制 `cwd` 缺失时是否用 `workspace_roots[0]`；`install`（`kind`/`label`/`detail`）只供列表展示与安装器分发。
- **通用端点与别名兼容**：`POST /api/hooks/<source>`；未知 source 返回 400 `unknown source`。`/api/hooks/doubao-work`、`/api/hooks/trae` 为别名，行为与校验相同、响应 `source` 不变。响应新增 `canonical`（标准事件名），`event` 仍是请求里的原始事件名；run 记录新增 `source` 与 `event`。校验沿用旧口径：仅 POST（否则 405）、body 上限 32768 字节、坏 JSON / 未知事件 / 缺 `session_id` 返回 400、`Cache-Control: no-store`。
- **通用桥接**：`node scripts/hook-bridge.mjs --source <id>`，stdin JSON → 解析标准事件（`aliases` 命中或本身就是标准事件，且该源 `events` 声明了它）→ 固定白名单字段（`session_id` 200 / `cwd` 512 / `tool_name` 120 / `task_id` 200）→ POST `127.0.0.1:${AGENT_MONITOR_PORT:-18741}/api/hooks/<id>`，800ms 超时；未知源、缺 `--source`、stdin 非法、事件未映射、缺 `session_id`、monitor 未启动或超时都静默 `exit 0` 且 `stdout` 为空，`AGENT_MONITOR_HOOK_DEBUG=1` 才写 stderr。`scripts/trae-hook.mjs` 已改为 `--source trae` 的薄壳，现有全局 `hooks.json` 命令不需要改；没有 Node 的第三方软件可直接 POST 同一接口。
- **安装器分发**：`node scripts/install-hooks.mjs --list` 只读列出注册表；`--app trae` 把剩余参数原样转发给 `scripts/install-trae-hooks.mjs`（`--dry-run` / `--remove` / `--target` 语义不变，该脚本仍可直跑）；`--app doubao-work` 不写文件，只检查 `doubao-work-plugin/com.doubao/hooks/hooks.json` 是否存在并打印个人插件加载提示；未知 `--app`（或已注册但未接安装动作的源）退出码 1，无参数只打印用法。
- **无 Hook 兜底**：软件没有 Hook 能力时不新增源，用 `progress.mjs run` 包命令（启动写 `doing` + `running` 心跳，退出写 `done`/`blocked`），单点上报用 `progress.mjs heartbeat`。

## How to get to it (user POV)

1. 使用已有源（豆包工作 / Trae CN）时用户视角不变：装好插件或 `hooks.json`、启动本机 monitor，正常对话就会在看板命中任务里出现代理活动阶段。
2. 新软件接入时不需要用户改监控端：先在 `hooks/sources.mjs` 加一条源，再把该软件的 Hook 命令写成 `node "<仓库>\scripts\hook-bridge.mjs" --source <id>`。
3. 检查有哪些源与安装方式：`node scripts/install-hooks.mjs --list`（只读，不写任何配置）。
4. 装/卸某个源的 Hook：`node scripts/install-hooks.mjs --app trae`（可加 `--dry-run` / `--remove` / `--target`）；豆包工作只打印个人插件加载提示，需在豆包工作内加载插件。

## Driving it with node + PowerShell

```powershell
cd D:\Code\Project\vibe\agent-monitor
node --check hooks/sources.mjs
node --check scripts/hook-bridge.mjs
node --check scripts/install-hooks.mjs
node --check scripts/trae-hook.mjs
node tests/hook-registry-test.mjs           # 注册表契约：字段完整、runPrefix 唯一、别名解析、未知源
node tests/generic-hook-endpoint-test.mjs   # 通用端点 + 别名 + canonical + 未知 source 400 + source/event 落盘
node tests/hook-bridge-test.mjs             # 真实 stdin + stub HTTP：白名单、未知事件跳过、静默失败
node tests/install-hooks-test.mjs           # --list 只读、--app trae 透传、--app doubao-work 提示、未知 app 退出 1
node tests/doubao-work-hooks-test.mjs       # 旧端点回归（豆包工作）
node tests/trae-hooks-test.mjs              # 旧端点回归（Trae）
```

- 上表四个新测试是这一层的验收契约，**已核对（2026-12-21）**：注册表 34/34、通用端点 28/28、桥接 44/44、安装器 24/24 全 PASS，覆盖状态已改为「已自动化」。修改实现后必须重跑；跑不通按实际失败项记录，不要改成静态匹配断言。
- 隔离测试自行启动动态端口 monitor 子进程与临时台账，不触碰 18741 与生产台账。
- 手工探针（会向当前任务写一条真实 run，生产台账只读校验可跳过）：

```powershell
# 1) 通用端点未知 source 应为 400 unknown source
try { Invoke-WebRequest -Method POST -Uri http://127.0.0.1:18741/api/hooks/nope -Body '{}' } catch { $_.Exception.Response.StatusCode.value__ }
# 2) 桥接脚本真实 stdin（stdout 必须为空、退出码 0）
'{"session_id":"probe","hook_event_name":"UserPromptSubmit","cwd":"D:\\Code\\Project\\vibe\\agent-monitor","prompt":"SECRET"}' |
  node scripts/hook-bridge.mjs --source trae
# 3) 安装器只读列表
node scripts/install-hooks.mjs --list
```

- 端到端仍需真实宿主会话验收：Trae 走真实会话（见 `trae-hooks.md`），豆包工作走个人插件（见 `doubao-work-hooks.md`）；`runs/**` 已被 `.gitignore` 忽略。

## Gotchas

- **注册表是唯一入口**：不要在 `monitor.mjs` 里为单个软件加事件分支或复制事件映射；新增软件只改 `hooks/sources.mjs`（必要时加一条安装策略）。
- **`runPrefix` 必须唯一**：两个源用同一前缀会让会话切换清理与 runId 互相踩，测试会先卡这一条。
- **`session_start` 尚未有阶段**：不要把 `SessionStart` 当成已上报事件；需要「会话开始」阶段时在 `events` 里补 `session_start`，否则桥接层跳过、直连端点返回 400 `invalid event`。
- **别名不是新路径**：`/api/hooks/doubao-work`、`/api/hooks/trae` 只是通用端点的别名，响应 `source` 仍为请求的源；不要在文档或脚本里把它们描述成独立实现。
- **`canonical` 与 `event` 别混用**：`event` 是宿主软件原始事件名（如 `PreToolUse`），`canonical` 是标准事件名（`tool_start`）；断言时两者都要核。
- **静默失败是契约**：桥接脚本任何错误都必须 `exit 0` 且 `stdout` 为空，否则会阻塞同步执行的 Hook 宿主（Trae 尤其明显，`timeout` 以秒计）。
- **`--app doubao-work` 不写配置**：它只校验个人插件包并打印提示；豆包工作的 Hooks 只能由个人插件承载，平台上传入口当前仍拒绝含 Hooks 的包，不要为此删 `com.doubao/hooks/`。
- **只写 runs 心跳**：Hook 命中只写 `runs/<taskId>/<runPrefix><hash>.json`，未命中返回 `matched:false` 且不落盘；不要手写 `tasks/`、`runs/` JSON。
- **旧测试不许降级**：迁移到通用端点后，`tests/doubao-work-*`、`tests/trae-hook*` 必须继续全绿；改断言要比对实现，不得为了通过而放宽。
