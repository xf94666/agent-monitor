# 质量钩子与自动进度

## 1. Git hooks（不依赖 Harness）

仓库内的 `.githooks/` 受版本管理，首次 clone 或换机器后执行一次：

```powershell
node scripts/install-git-hooks.mjs
```

会设置 `git config core.hooksPath .githooks`：

- `pre-commit`：对暂存区跑 `scripts/check-sensitive.mjs --staged`；发现公网 IP、私钥、常见 token 或 `server.txt` 时直接拒绝提交。随后跑 `scripts/git-worktree-guard.mjs --mode=pre-commit`；其他 worktree 有未合并提交或未提交改动时拒绝提交，merge/rebase/cherry-pick 过程自动放行。最后跑 `scripts/progress.mjs guard --hook --quiet-ok`：当前进度任务未收尾或还有未完成步骤时以退出码 2 阻止提交，打印 `[进度提醒]` 和下一步应执行的 `progress step/finish` 命令；任务已完成/已终止/无当前任务时静默放行，merge/rebase/cherry-pick 过程跳过该检查。
- `pre-push`：对已跟踪文件跑 `scripts/check-sensitive.mjs --tracked`，并跑 `tests/sensitive-scan-test.mjs` 防止扫描器规则失效；接着跑 `scripts/git-worktree-guard.mjs --mode=pre-push`；所有 worktree 必须干净，且其他 worktree 分支必须已合并进当前分支 HEAD。最后同样跑 `scripts/progress.mjs guard --hook --quiet-ok`，当前进度任务未收尾时阻止推送。

worktree 校验**不要求当前分支是 `main`**：在当前任务分支如 `feat/A` 上提交/推送时，只检查 `feat/B`、`feat/C` 等 worktree 分支是否已合并进 `feat/A`。功能分支照常推送并走 PR 合并到受保护的 `main`。`--no-verify` 可绕过本地 hook（敏感信息、worktree 与进度收尾校验都会被跳过），正常流程禁止使用；要服务端强制需在 CI 或分支保护中增加同样检查。

手动检查：

```powershell
node scripts/check-sensitive.mjs --staged
node scripts/check-sensitive.mjs --tracked
node tests/sensitive-scan-test.mjs
node scripts/progress.mjs guard
```

扫描结果已脱敏（只显示 `203.0.*.*` 这类掩码），不会在日志里二次泄露。不要用 `git commit --no-verify` 绕过；要更强的服务端强制，可在 CI 里加同样的扫描命令。

## 2. 自动写进度：能自动到哪一步

两层要分清：

| 机制 | 能自动捕获 | 前提 |
|---|---|---|
| Git hooks | `git commit` / `git push` 等 Git 事件 | 无需 Harness，装好 `.githooks` 即可 |
| Harness hooks / 进程包装 | 子代理或命令“开始 / 结束 / 失败” | 需要 Harness 支持 hook，或用包装脚本启动命令 |
| 豆包工作 Hooks（个人插件） | 豆包工作会话的输入提交、工具调用前后、本轮结束 | 在豆包工作加载 `doubao-work-plugin/` 个人插件；本机 monitor 运行中 |
| Trae CN Hooks（原生） | Trae CN 会话的输入提交、工具调用前后、本轮结束 | 用 `scripts/install-trae-hooks.mjs` 写入 `%USERPROFILE%\.trae-cn\hooks.json`，并在 Trae「设置 > Hooks」启用；本机 monitor 运行中 |

**时间字段不需要模型写**：`monitor.mjs` 观察步骤状态变化并写入 `observations.json`。模型只需要在关键节点更新步骤状态与结果；心跳由包装器/外部进程负责，不要求模型定时刷新。

### 2.0 统一入口：progress CLI

AI 只调用 `scripts/progress.mjs`，**不手写 `tasks/*.json`，也不手写 `runs/*.json`**；任意工作目录都可用绝对路径调用：

```powershell
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" start "任务标题" --project agent-monitor --step "步骤1" --step "步骤2"
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" step s1 doing --note "开始" --agent 执行子代理A
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" step s1 done --result "完成"
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" add-step s1.a "子任务A" --parent s1 --agent 执行子代理B --status doing
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" heartbeat --run s1-a --step s1.a --agent 执行子代理B --phase "扫描" --status running
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" run --step s2 --run s2-auto --agent 执行子代理C --phase "执行" -- <命令> [args...]
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" finish
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" current
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" guard [--task <taskId>] [--json] [--soft]
```

- `start` 自动生成 taskId、步骤 ID、任务 JSON 和当前任务指针 `.current-task.json`（第一步默认 `doing`）；`--agent` 指定默认代理，赋给所有初始步骤。
- `step <stepId> doing|done|blocked|pending [--note] [--result] [--agent <代理名>]`：传 `--agent` 时把该步骤代理更新为该值；`finish` / `current` / `guard` 默认沿用当前任务；并行任务加 `--task <taskId>`。
- `add-step <stepId> "标题" [--parent <父步骤id>] [--agent <代理名>] [--status pending|doing]`：追加步骤/子步骤；`--parent` 必须已存在，步骤 id 不能重复，失败且不改文件；新增步骤后任务状态回到 `running`（已终止除外）。
- `heartbeat --run <runId> [--step <stepId>] [--agent <代理名>] [--phase <阶段>] [--progress <说明>] [--status running|done|blocked] [--role <role>] [--error <文本>] [--error-count <n>]`：**只写 runs 心跳文件，不改 tasks 文件**；未传字段保留，`--run` 必填，步骤非空时必须存在于任务。
- `run --step <stepId> [--task <taskId>] [--run <runId>] [--agent <代理名>] [--role <role>] [--phase <阶段>] -- <command> [args...]`：包装长命令（见 2.2），启动前置 `doing`、写 `running` 心跳，运行期间定时刷新心跳与任务 mtime，退出后按退出码写 `done`/`blocked` 并跑 `guard --soft`。
- `start --replace` 会把旧的进行中任务标成 `error`、记录 `supersededBy` 并结束旧 `doing` 步骤，避免旧任务永久占位。
- 最后一步 `done` 自动把任务收尾为 `completed`；有未完成步骤时只能 `finish --status waiting|error`。
- 收到的“继续”应复用同一任务：先 `current` 查看，不要重新 `start`。
- `guard` 用于收尾前自检（详见 2.5）：当前任务未收尾/有未完成步骤时退出码 2 并输出 `[进度提醒]`；已完成退出 0。

旧脚本 `scripts/progress-update.mjs` 与 `scripts/run-with-progress.mjs` 仅保留兼容（Harness hook / 旧脚本转发壳）：`run-with-progress.mjs` 把参数原样转发给 `progress.mjs run` 并透传退出码；新流程不再直接调用它们。

### 2.1 Harness 支持 hook 时

Trae CN 原生 Hooks 已可直接使用（见 2.8），不需要等 Harness 提供 hook；下列流程用于其他平台或其子代理事件（Trae 目前没有 `SubagentStart` / `SubagentStop`）。

让平台在子代理启动时把 `AGENT_MONITOR_TASK_ID`、`AGENT_MONITOR_STEP_ID`、`AGENT_MONITOR_RUN_ID`、`AGENT_MONITOR_AGENT` 放进环境变量，并在 `SubagentStart` / `SubagentStop`（或等价事件）里分别执行统一入口 `progress.mjs heartbeat`：

```powershell
node scripts/progress.mjs heartbeat --status running --phase "子代理启动"
node scripts/progress.mjs heartbeat --status done --progress "子代理完成"
```

失败事件改为 `--status blocked --error "..." --error-count 1`。心跳由 hook 事件触发，单次写入即可，不要求子代理定时轮询。兼容壳 `progress-update.mjs` 仍可被旧 Harness hook 调用，但新约定一律走 `progress.mjs heartbeat`；所有更新均为原子写入，不需要模型记得调用。

### 2.2 没有 Harness hook：用 `progress.mjs run` 包装长命令

自己启动的 CLI agent 或脚本用统一入口 `progress.mjs run` 包一层（兼容壳 `run-with-progress.mjs` 原样转发到同一命令）：

```powershell
node scripts/progress.mjs run --task 20261220-1200-demo --step s1 --run s1-a --agent 执行子代理A -- node some-agent-cli.mjs
```

- 启动前自动把步骤置 `doing`（传 `--agent` 同步写步骤代理），并写 `running` 心跳；未传 `--run` 自动生成 `<stepId>-auto`；
- 运行期间每 `QB_PROGRESS_HEARTBEAT_MS`（最小 100，默认 10000）自动刷新心跳文件 mtime **并原子重写任务文件刷新任务 mtime**（状态没变不重复追加 history），不依赖模型记得上报；
- 退出码 0 自动写 `done` 和 `result`，随后自动运行 `progress.mjs guard --task <taskId> --soft` 打印进度提醒；
- 非 0 / spawn error 自动写 `blocked`、`lastError`、`errorCount`，进程退出码保持子进程退出码（spawn error 用 1），同样在退出后打印进度提醒；
- 提醒只打印、不改变包装命令本身的退出码；若该步骤后还有未完成步骤，输出 `[进度提醒]` 与下一步命令，提示调用方/AI 补更新后再结束。

监控端分级兜底以任务文件 mtime 与活跃心跳（status 非 done/completed/blocked/error/cancelled）的最大值为准：3 分钟无活动只显示“长时间无进展”，保持进行中；默认 30 分钟无活动才兜底标记“已中断”（`QB_MONITOR_NO_PROGRESS_MS` / `QB_MONITOR_STALL_MS` 可调）；恢复写入或心跳刷新后自动恢复；已结束的 done/blocked 心跳不再续命。任务运行期间应优先用上面的包装器执行长命令。

注意：平台通过 `create_agent` 托管的子代理没有可由本仓库包裹的独立进程，**这类子代理的“已结束”事件只能靠 Harness hook（`heartbeat --status done/blocked`）或主代理/规划者收尾核对**；Git hook 无法知道子代理是否做完。

### 2.3 手动/兜底调用

子代理需要单次心跳时直接调用 `progress.mjs heartbeat`；台账状态（步骤 doing/done/blocked、收尾）由台账 Owner 通过 `step` / `add-step` / `finish` 更新：

```powershell
node scripts/progress.mjs heartbeat --task <taskId> --run <runId> --step <stepId> --agent <代理名> --phase "阶段" --status running
node scripts/progress.mjs heartbeat --task <taskId> --run <runId> --status done --progress "完成"
node scripts/progress.mjs heartbeat --task <taskId> --run <runId> --status blocked --error "原因" --error-count 1
```

- 心跳只写 runs 文件，不改 tasks 文件；未传字段保留。
- 台账更新只写 `status` / `note` / `result` / `history` / `agent` / `parent`，不写 `startedAt`、`doneAt`、`updatedAt`、`createdAt`、`estimateMin` 或任何 `time` 字段；最后一步 done 自动把任务收尾为 `completed`，时间由 monitor 服务端观察文件 mtime。
- 旧脚本 `progress-update.mjs` 仅保留给 Harness hook 与兼容调用，新流程不再直接使用。

### 2.4 手动终止

- 桌面端/手机端卡片底部提供“终止任务 → 确认终止/取消”两段确认；
- 桌面端 `POST /api/terminate {id}` 写入本地 `terminated.json`；手机端 `POST /api/v1/terminate {id}` 写云端 `terminated.json`；
- 本地与云端通过 ingest/heartbeat 双向同步终止映射；已终止任务从页面列表隐藏，但原始 `tasks/*.json` 不修改；手动终止优先于本地后续推送。

### 2.5 进度提醒与防漏收尾

目标：模型/子代理忘了更新进度，或任务还没收尾就结束回复、提交、推送时，能在动作发生前被提醒并补齐，而不是事后才发现任务一直停在“进行中”。

| 时机 | 机制 | 行为 |
|---|---|---|
| 结束回复前（自检） | `progress.mjs guard` | 任务未收尾/有未完成步骤时退出码 2 并输出 `[进度提醒]` 与下一步命令；已完成/已终止/无当前任务时退出码 0 |
| 长命令退出后（自动） | `progress.mjs run`（兼容壳 `run-with-progress.mjs`） | 写完 `done`/`blocked` 后自动跑 `progress.mjs guard --task <taskId> --soft` 打印 `[进度提醒]`，不改变包装命令退出码 |
| 提交/推送时（拦截） | `.githooks/pre-commit`、`pre-push` | 跑 `progress.mjs guard --hook --quiet-ok`，当前进度任务未收尾时以退出码 2 阻止提交/推送并提示更新进度 |
| 监控端查询 | `GET /api/reminders` | 返回当前任务的进度提醒（见下） |

`guard` 用法：

```powershell
node scripts/progress.mjs guard [--task <taskId>] [--json] [--soft]
```

- 退出码 0：当前任务 `completed` 且所有步骤 `done`，或任务已终止/没有当前任务，可以安全结束；当前指针指向不存在的任务文件时也视为无任务放行（显式 `--task <不存在的id>` 仍报错）。
- 退出码 2：任务仍在进行中/等待/失败，或标记为 `completed` 但仍有未完成步骤，或所有步骤已完成但任务尚未收尾。输出 `[进度提醒]`、未完成步骤列表和“下一步建议”命令（`progress step <id> done --result "..."` 或 `progress finish --status completed`）。
- `--task <taskId>`：检查指定任务（默认沿用当前任务，与 `step`/`finish` 一致）；指定后建议命令里也会带上 `--task`。
- `--json`：输出结构化结果 `{ ok, taskId, title, status, complete, pendingSteps, problems, suggestion }`，供脚本/工具读取；未完成时同样退出码 2。
- `--soft`：只打印提醒、不返回非零退出码（包装器使用）；`--quiet-ok`：已完成时不输出（Git hook 使用）；`--hook`：提醒前缀显示“提交/推送被拦截”。

监控端 `GET /api/reminders`：

- 返回 `{ ok, serverTime, currentTaskId, count, reminders[] }`；每条提醒含 `taskId`、`title`、`status`、`severity`（`info` / `warn`）、`reason`、`pendingSteps[]`（`id`/`title`/`status`）、`suggestion` 与 `message`（`[进度提醒] ...`）。
- 默认只检查当前任务（`.current-task.json` 指向的任务）；没有当前任务时扫描所有进行中 / 已中断 / `error` 任务。已 `completed` 且无未完成步骤、或已终止的任务不产生提醒。
- `warn` 场景：任务标了 `completed` 但仍有未完成步骤、任务 `stalled`/`waiting`/`error` 尚未收尾、所有步骤已完成但任务未收尾为 `completed`、超过 3 分钟无新进展；其余进行中且有未完成步骤的任务为 `info`。

使用规则：

- AI 结束回复前必须运行 `progress.mjs guard`；退出码 2 时先按提示补更新进度（`step <id> done`，或明确无法继续时 `finish --status waiting|error --note "原因"`），再结束回复。
- `guard` 只是防漏提醒，不代替真实验收：任务能否标 `completed` 仍以第 3 节约束为准。

### 2.6 时间与连接语义

- **台账更新**：`tasks/<taskId>.json` 的文件 mtime 表示台账最近一次被 `step` / `add-step` / `finish` 等更新的时间。
- **最后活动**：`runs/<taskId>/<runId>.json` 心跳文件的 mtime 表示该代理最近一次心跳的时间；归一化后 `lastActivityAt = max(任务文件 mtime, 全部 runs 心跳 mtime)`，用于界面展示、排序与 45 秒无活动（staleCount）判定。noProgress/stalled 的分级兜底由任务文件 mtime 与活跃心跳（status 非 done/completed/blocked/error/cancelled）的最大值决定，已结束心跳不续命；心跳老化后再次写入活跃心跳即自动恢复 running 与 `noProgress=false`。
- **不写时间字段**：模型与 CLI 都不写 `startedAt` / `doneAt` / `updatedAt` / `createdAt` / `time` / `estimateMin`；时间由 monitor 观察文件 mtime 与 `observations.json` 推导。
- **手机端连接口径**：
  - “已连接 · 最近在线 X” 表示本机到云端的推送心跳（`lastSeenAt`）新鲜；
  - “数据最后变化于 X” 表示任务快照内容最后一次变化（`syncedAt`）；
  - 旧 `syncedAt` 但心跳正常时，只显示“数据最后变化于 …前” + “已连接 · 最近在线 刚刚”，不把旧 `syncedAt` 误当成连接状态；文档与页面不得使用“数据同步于”这一表述。

### 2.7 豆包工作 Hooks 自动活动上报（个人插件）

豆包工作电脑版的 Hooks 仅个人插件支持，配置固定为 `com.doubao/hooks/hooks.json`。本仓库的 `doubao-work-plugin/` 是可直接交付的个人插件包：

```text
doubao-work-plugin/
├── plugin.json                 # name=agent-monitor-hooks，extensions.com.doubao 展示名/描述/图标
├── project.json                # publicationType=PERSONAL, resourceType=plugin
└── com.doubao/
    ├── assets/icon.png
    └── hooks/
        ├── hooks.json          # UserPromptSubmit / PreToolUse / PostToolUse / Stop，async:true，timeout:10
        └── scripts/report-activity.mjs
```

- 四条命令均通过 `PLUGIN_ROOT` 定位脚本（Windows 用 `%PLUGIN_ROOT%`），命令工作目录是会话 `cwd`，不依赖仓库路径；`node` 来自执行环境 PATH。
- 脚本只用 Node 内置 `node:http`，从 stdin JSON 仅提取白名单字段（`session_id` / `turn_id` / `agent_id` / `agent_type` / `cwd` / `tool_name` / `started_at` / `ended_at` / `runtime_type` / `permission_mode` / `model`），**不转发也不落盘 `prompt`、`tool_input`、`tool_response`、`last_assistant_message`、`tokens`**；POST 到 `http://127.0.0.1:${AGENT_MONITOR_PORT:-18741}/api/hooks/doubao-work`，1200ms 超时，任何错误静默 `exit 0` 且 `stdout` 为空（仅 `AGENT_MONITOR_HOOK_DEBUG=1` 时写 stderr 诊断）。
- monitor 新增 `POST /api/hooks/doubao-work`：

| 事件 | 写入的 run 阶段 | progress | 状态 |
|---|---|---|---|
| `UserPromptSubmit` | 豆包工作 · 接收任务 | 收到新输入 | `running` |
| `PreToolUse` | 豆包工作 · 调用工具 | `调用 <tool_name>` / 调用工具 | `running` |
| `PostToolUse` | 豆包工作 · 工具完成 | `<tool_name> 已完成` / 工具已完成 | `running` |
| `Stop` | 豆包工作 · 本轮结束 | 本轮结束 | `done` |

- 任务匹配优先级：`task_id`（仅现有非 terminated 任务）→ `session_id` 匹配 `task.conversation` 或 `.current-task.json` 的 `byConversation` → `cwd` 的 basename 等于 `task.project` 或任务原始 `cwd` 的相等/父子目录（多候选取最近活动）→ 当前任务指针 `lastTaskId`（必须仍为进行中）。未命中返回 `matched:false`，不新建/修改任何 `tasks/*.json` 或 runs 文件。
- 命中后只写现有 `runs/<taskId>/doubao-work-<sha1(session_id)前12位>.json`（原子写，`agent: "豆包工作"`、`role: "doubao-work"`、`stepId` 取当前 `doing` 步骤），复用 2.6 的综合检测：活跃事件为任务续命，`Stop` 写 `done` 后不再续命，下一条 `UserPromptSubmit` 会把它重新写回 `running`。同一 session 命中另一任务时，旧任务下的活跃 `doubao-work-*` run 自动置 `done`（phase「豆包工作 · 会话已切换」），`Stop` 则关闭该 session 在所有任务下的活跃 run。
- 接口校验：仅 POST（否则 405）；body 上限 32768 字节；坏 JSON / 未知 event / 缺 `session_id` 返回 400；响应均带 `Cache-Control: no-store`。
- 本地联调：重启 monitor 加载新接口后，用 `tests/doubao-work-hooks-test.mjs`（真实 monitor 子进程 + 临时台账 + 插件脚本联合用例）与 `tests/doubao-work-plugin-test.mjs`（stub HTTP + 四事件真实 stdin）验证，日常不要手写 runs/tasks JSON。
- 个人插件上传/加载：`dbx upload --source personal --cwd doubao-work-plugin`。截至 2026-12-20，平台上传入口会返回「当前上传入口不支持 Hooks……若需要保留，请使用支持 Hooks 的入口」并拒绝保存；这是平台入口限制，**不要删掉 `com.doubao/hooks/` 去绕过**。插件包与 monitor 接口已通过自动化与 18741 实机探针验证，待平台支持 Hooks 的个人入口（或支持的豆包工作版本/本地加载方式）直接加载该目录即可生效。

### 2.8 Trae CN Hooks 自动活动上报（原生）

Trae CN 原生支持 Hooks：本机 1.107.1 安装包内已包含 `.trae/hooks.json` 与全局 `hooks.json` 的资源定义，**不需要个人插件**。本项目采用全局配置，四个事件全覆盖；豆包工作仍走 2.7 的个人插件方案，两套上报并存、互不影响。

配置位置：

- 全局：`%USERPROFILE%\.trae-cn\hooks.json`（macOS/Linux `~/.trae-cn/hooks.json`）——本项目使用这一层；
- 项目：`<项目>\.trae\hooks.json`（可选，本项目不使用）。

安装/卸载（合并写入，不动用户其他 Hook）：

```powershell
node scripts/install-trae-hooks.mjs                    # 写入全局 %USERPROFILE%\.trae-cn\hooks.json
node scripts/install-trae-hooks.mjs --target <hooks.json>   # 指定目标文件（也可用环境变量 QB_TRAE_HOOKS_FILE）
node scripts/install-trae-hooks.mjs --dry-run          # 只打印将要写入的内容
node scripts/install-trae-hooks.mjs --remove           # 只移除本方案的四条命令
```

- 合并写入、幂等：二次执行不会重复追加；写前备份 `<target>.bak-<时间戳>`，原子写；遇到坏 JSON 退出码 1 且不改文件；不覆盖用户已有的其他 Hook。
- 每事件命令形如 `node "<仓库绝对路径>\scripts\trae-hook.mjs"`，`timeout: 5`（单位秒）。
- Trae 传入的 stdin 字段：通用 `session_id`、`cwd`、`hook_event_name`、`workspace_roots`；`UserPromptSubmit` 带 `prompt`，`PreToolUse` / `PostToolUse` 带 `tool_name`、`tool_input`、`tool_response`，`Stop` 带 `last_assistant_message`。

监控端新增 `POST /api/hooks/trae`（与 `/api/hooks/doubao-work` 并列）：

| 事件 | 写入的 run 阶段 | progress | 状态 |
|---|---|---|---|
| `UserPromptSubmit` | Trae · 接收任务 | 收到新输入 | `running` |
| `PreToolUse` | Trae · 调用工具 | `调用 <tool_name>` | `running` |
| `PostToolUse` | Trae · 工具完成 | `<tool_name> 已完成` | `running` |
| `Stop` | Trae · 本轮结束 | 本轮结束 | `done` |

- 只写 `runs/<taskId>/trae-<sha1(session_id)前12位>.json` 心跳，**不改 tasks 台账**；`agent: "Trae"`、`role: "trae"`，`stepId` 取任务当前 `doing` 步骤。
- 任务匹配优先级：`task_id` → `session_id` / `conversation` → `cwd` → 当前任务指针。未命中返回 `matched:false` 且不落盘。
- 接口校验与豆包端点共用同一套：仅 POST（否则 405）、body 上限、坏 JSON / 未知事件 / 缺 `session_id` 返回 400、响应带 `Cache-Control: no-store`。
- 同一 session 命中另一任务时，旧任务下的活跃 `trae-*` run 置 `done`，phase「Trae · 会话已切换」。
- 上报脚本 `scripts/trae-hook.mjs`：读 stdin，只取白名单 `session_id` / `cwd` / `tool_name`，POST `http://127.0.0.1:${AGENT_MONITOR_PORT:-18741}/api/hooks/trae`，请求超时 800ms；stdin 非法、monitor 未启动或超时等任何错误都静默 `exit 0` 且 `stdout` 为空；只处理四个白名单事件（`SessionStart` 等其他事件直接跳过、不发请求），`cwd` 缺失时用 `workspace_roots[0]` 兜底；**不转发** `prompt`、`tool_input`、`tool_response`、`last_assistant_message`。

限制与前提：

- **无子代理事件**：Trae 没有 `SubagentStart` / `SubagentStop`，子代理内部的工具调用拿不到 Hook；子代理进度仍按 2.1 / 2.2 由主代理或 `progress.mjs run` 写。
- **同步阻塞**：Hook 同步阻塞执行，没有 `async` 字段，`timeout` 单位是秒、默认 30；脚本必须保持毫秒级返回，否则会拖慢 Trae 主流程。豆包插件的 `async: true` 在本方案不适用。
- **需要启用**：首次使用要在 Trae「设置 > Hooks」启用该配置（安全提示）；运行方式选「本地自动运行」才能稳定访问 `127.0.0.1:18741`；未信任目录不加载 Hook。
- `Stop` 只表示本轮结束，同一 session 的下一条 `UserPromptSubmit` 会把同一 runId 写回 `running`。
- 两源并存：豆包工作走个人插件与 `/api/hooks/doubao-work`，Trae 走 `hooks.json` 与 `/api/hooks/trae`，各自的 run 前缀（`doubao-work-*` / `trae-*`）与匹配逻辑独立，互不影响。

验证：

```powershell
node --check scripts/trae-hook.mjs
node --check scripts/install-trae-hooks.mjs
node tests/trae-hooks-test.mjs          # 监控端端点集成：命中/未命中/校验/会话切换/豆包回归
node tests/trae-hook-script-test.mjs    # 真实 stdin + stub HTTP：白名单与静默失败
node tests/trae-hooks-install-test.mjs  # 合并/幂等/备份/坏 JSON/--remove/--dry-run
```

实机验证（2026-12-21）：写入全局 `hooks.json` 后，新会话实测触发 `UserPromptSubmit` → `runs/<taskId>/trae-<hash>.json`（`agent: Trae`、`role: trae`），本轮结束的 `Stop` 写入「Trae · 本轮结束」并在看板显示「Trae（完成）」；Hooks 按会话加载，配置写入前已开始的会话不会补挂，需要新会话才能看到 `PreToolUse` / `PostToolUse` 阶段。

## 3. 对验收的约束

- 先做 1 个样本并经用户确认，再批量展开设计/实现；
- 验收必须跑真实点击路径（真实 Chrome/设备），保留命令、退出码、console、截图；
- 独立验收报告 FAIL 时不得由主代理口头改成通过；修脚本后必须完整重跑并保留新报告；
- 任务只有验收通过或用户明确接受未验证项后才可标 `completed`。