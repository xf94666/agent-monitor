# Trae CN Hooks 自动活动上报

Trae CN 原生支持 Hooks（本机 1.107.1 安装包内已含 `.trae/hooks.json` 与全局 `hooks.json` 资源定义），不依赖个人插件。本项目通过 `scripts/install-trae-hooks.mjs` 把四条命令合并写进全局 `%USERPROFILE%\.trae-cn\hooks.json`：`UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` 触发 `scripts/trae-hook.mjs`，脚本读 stdin、只取白名单字段并 POST 到本机 monitor 的 `POST /api/hooks/trae`；monitor 只写 `runs/<taskId>/trae-<sha1(session_id)前12位>.json` 心跳，不改 `tasks/*.json` 台账。用户在监控窗口里看到的是代理「Trae」的活动阶段随事件推进，`Stop` 后该 run 变 `done` 并不再续命。

| 功能 | 入口 | 验收点 | 对应测试 | 覆盖状态 |
| --- | --- | --- | --- | --- |
| Trae CN 原生 Hooks 自动活动上报 | 全局 `%USERPROFILE%\.trae-cn\hooks.json`（由 `node scripts/install-trae-hooks.mjs` 写入）；监控端 `POST /api/hooks/trae`；上报脚本 `scripts/trae-hook.mjs` | 真实 Trae 会话触发 `PreToolUse` 后监控窗口出现 `Trae · 调用工具`；`Stop` 后该 run 变 `done` 且不再续命；安装器二次执行不重复追加命令；豆包端点 `/api/hooks/doubao-work` 回归正常 | `tests/trae-hooks-test.mjs`、`tests/trae-hook-script-test.mjs`、`tests/trae-hooks-install-test.mjs` | 自动化已覆盖；真实会话已验证 `UserPromptSubmit` / `Stop` 与看板「Trae（完成）」展示，`PreToolUse` / `PostToolUse` 待新会话验收 |

## Sub-features

- **四事件活动映射**：`UserPromptSubmit` → phase「Trae · 接收任务」/`running`；`PreToolUse` →「Trae · 调用工具」/`running`（progress `调用 <tool_name>`）；`PostToolUse` →「Trae · 工具完成」/`running`（`<tool_name> 已完成`）；`Stop` →「Trae · 本轮结束」/`done`。run 记录 `agent: "Trae"`、`role: "trae"`、`stepId` 取任务当前 `doing` 步骤。
- **只写心跳不改台账**：命中后仅原子写 `runs/<taskId>/trae-<sha1(session_id)前12位>.json`，复用「任务文件 mtime + 活跃 run 心跳」综合检测；活跃事件为任务续命，`Stop` 写 `done` 后不再续命。
- **任务匹配优先级**：`task_id` → `session_id` / `conversation` → `cwd` → 当前任务指针。未命中返回 `matched:false` 且不落盘，不新建任务。
- **会话切换防残留**：同一 session 命中另一任务时，旧任务下的活跃 `trae-*` run 原子置 `done`（phase「Trae · 会话已切换」）。
- **隐私白名单**：上报脚本只读取并转发 `session_id` / `cwd` / `tool_name`；Trae 传入的 `prompt`、`tool_input`、`tool_response`、`last_assistant_message` 一律不转发、不落盘、不回显。
- **安装器安全**：`node scripts/install-trae-hooks.mjs [--target <hooks.json>] [--dry-run] [--remove]`，默认目标全局 `hooks.json`（可用 `QB_TRAE_HOOKS_FILE` 覆盖）；合并写入、幂等、写前备份 `<target>.bak-<时间戳>`、原子写；遇到坏 JSON 退出码 1 且不改文件；不覆盖用户其他 Hook。每事件命令形如 `node "<仓库绝对路径>\scripts\trae-hook.mjs"`，`timeout: 5`。
- **脚本容错**：只使用 Node 内置 `node:http`；只处理四个白名单事件（`SessionStart` 等其他事件直接跳过不发请求），`cwd` 缺失时用 `workspace_roots[0]` 兜底；stdin 非法、monitor 未启动或 800ms 超时都静默 `exit 0` 且 `stdout` 为空，不阻塞 Trae 主流程。

## How to get to it (user POV)

1. 安装 Hook：在仓库根目录执行 `node scripts/install-trae-hooks.mjs`（写入全局 `%USERPROFILE%\.trae-cn\hooks.json`）。
2. 在 Trae「设置 > Hooks」启用该配置并接受安全提示；运行方式选「本地自动运行」，否则无法稳定访问 `127.0.0.1:18741`。
3. 保证本机 monitor 在运行（`node monitor.mjs` / `launch-monitor.vbs`，默认 `127.0.0.1:18741`）。
4. 在受信任的项目目录里正常对话：每轮输入、每次工具调用前后与本轮结束都会自动上报；桌面看板 `http://127.0.0.1:18741/` 的命中任务里出现代理「Trae」，阶段随事件变化，`Stop` 后该 run 标为完成。

## Driving it with node + PowerShell

```powershell
cd D:\Code\Project\vibe\agent-monitor
node --check scripts/trae-hook.mjs
node --check scripts/install-trae-hooks.mjs
node tests/trae-hooks-test.mjs          # 真实 monitor 子进程 + 临时台账：命中/未命中/校验/会话切换/豆包回归
node tests/trae-hook-script-test.mjs    # 真实 stdin + stub HTTP：白名单与静默失败
node tests/trae-hooks-install-test.mjs  # 合并/幂等/备份/坏 JSON/--remove/--dry-run
```

- 隔离测试自行启动动态端口的 monitor 子进程与临时目录，不触碰 18741 与生产台账。
- 安装器先试跑再落盘（不写全局文件）：

```powershell
node scripts/install-trae-hooks.mjs --dry-run
node scripts/install-trae-hooks.mjs --target tmp\trae-hooks\tmp-hooks.json
node scripts/install-trae-hooks.mjs --target tmp\trae-hooks\tmp-hooks.json --remove
```

- 端到端只在真实 Trae 会话里验收：任意让 Trae 调一次工具的请求，监控窗口应出现「Trae · 调用工具」；本轮结束后该 run 变 `done`。截图/日志存 `tmp/trae-hooks-evidence/`。

## Gotchas

- **同步阻塞**：Trae Hook 同步执行，没有 `async` 字段，`timeout` 单位是秒（默认 30，本方案设 5）；脚本必须毫秒级返回，禁止在 Hook 里做耗时操作。豆包插件的 `async: true` 在这里不适用。
- **没有子代理事件**：Trae 不提供 `SubagentStart` / `SubagentStop`，子代理内部的工具调用拿不到 Hook；子代理进度仍由主代理或 `progress.mjs run` 负责。
- **必须手动启用**：仅在 `hooks.json` 里写配置不够，还要在 Trae「设置 > Hooks」开启并选「本地自动运行」；未信任目录不加载 Hook。改动配置后需重新启用/重启会话才生效。
- **`Stop` 不是会话关闭**：同一 session 的下一条 `UserPromptSubmit` 会把同一 runId 写回 `running`，不要把它当成永久完成。
- **只写全局配置**：本项目使用全局 `hooks.json`，不要再往项目 `.trae/hooks.json` 里重复安装，避免同一事件上报两次。
- **不要手写 runs/tasks JSON**：联调只用真实脚本或接口；`runs/**` 已被 `.gitignore` 忽略。
- **备份文件**：安装器每次写前生成 `<target>.bak-<时间戳>`，本机排查后自行清理，不要提交。
- **两源并存**：豆包工作走 `doubao-work-plugin/` 与 `/api/hooks/doubao-work`，Trae 走 `hooks.json` 与 `/api/hooks/trae`，run 前缀分别为 `doubao-work-*` / `trae-*`，互不影响；改一侧时另一侧只需回归，不要求同步改。
