# 质量钩子与自动进度

## 1. Git hooks（不依赖 Harness）

仓库内的 `.githooks/` 受版本管理，首次 clone 或换机器后执行一次：

```powershell
node scripts/install-git-hooks.mjs
```

会设置 `git config core.hooksPath .githooks`：

- `pre-commit`：对暂存区跑 `scripts/check-sensitive.mjs --staged`；发现公网 IP、私钥、常见 token 或 `server.txt` 时直接拒绝提交。随后跑 `scripts/git-worktree-guard.mjs --mode=pre-commit`；其他 worktree 有未合并提交或未提交改动时拒绝提交，merge/rebase/cherry-pick 过程自动放行。
- `pre-push`：对已跟踪文件跑 `scripts/check-sensitive.mjs --tracked`，并跑 `tests/sensitive-scan-test.mjs` 防止扫描器规则失效；最后跑 `scripts/git-worktree-guard.mjs --mode=pre-push`；所有 worktree 必须干净，且其他 worktree 分支必须已合并进当前分支 HEAD。

worktree 校验**不要求当前分支是 `main`**：在当前任务分支如 `feat/A` 上提交/推送时，只检查 `feat/B`、`feat/C` 等 worktree 分支是否已合并进 `feat/A`。功能分支照常推送并走 PR 合并到受保护的 `main`。`--no-verify` 可绕过本地 hook，正常流程禁止使用；要服务端强制需在 CI 或分支保护中增加同样检查。

手动检查：

```powershell
node scripts/check-sensitive.mjs --staged
node scripts/check-sensitive.mjs --tracked
node tests/sensitive-scan-test.mjs
```

扫描结果已脱敏（只显示 `203.0.*.*` 这类掩码），不会在日志里二次泄露。不要用 `git commit --no-verify` 绕过；要更强的服务端强制，可在 CI 里加同样的扫描命令。

## 2. 自动写进度：能自动到哪一步

两层要分清：

| 机制 | 能自动捕获 | 前提 |
|---|---|---|
| Git hooks | `git commit` / `git push` 等 Git 事件 | 无需 Harness，装好 `.githooks` 即可 |
| Harness hooks / 进程包装 | 子代理或命令“开始 / 结束 / 失败” | 需要 Harness 支持 hook，或用包装脚本启动命令 |

**时间字段不需要模型写**：`monitor.mjs` 观察步骤状态变化并写入 `observations.json`。模型只需要在关键节点更新步骤状态与结果；心跳由包装器/外部进程负责，不要求模型定时刷新。

### 2.0 统一入口：progress CLI

AI 默认只调用 `scripts/progress.mjs`，不手写 `tasks/*.json`，也不直接写 `runs/*.json`。任意工作目录都可用绝对路径调用：

```powershell
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" start "任务标题" --project agent-monitor --step "步骤1" --step "步骤2"
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" step s1 doing --note "开始"
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" step s1 done --result "完成"
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" finish
node "D:\Code\Project\vibe\agent-monitor\scripts\progress.mjs" current
```

- `start` 自动生成 taskId、步骤 ID、任务 JSON 和当前任务指针 `.current-task.json`（第一步默认 `doing`）。
- `step` / `finish` / `current` 默认沿用当前任务；并行任务加 `--task <taskId>`。
- `start --replace` 会把旧的进行中任务标成 `error`、记录 `supersededBy` 并结束旧 `doing` 步骤，避免旧任务永久占位。
- 最后一步 `done` 自动把任务收尾为 `completed`；有未完成步骤时只能 `finish --status waiting|error`。
- 收到的“继续”应复用同一任务：先 `current` 查看，不要重新 `start`。

旧命令 `progress-update.mjs` 与 `run-with-progress.mjs` 保留兼容。

### 2.1 Harness 支持 hook 时

让平台在子代理启动时把 `AGENT_MONITOR_TASK_ID`、`AGENT_MONITOR_STEP_ID`、`AGENT_MONITOR_RUN_ID`、`AGENT_MONITOR_AGENT` 放进环境变量，并在 `SubagentStart` / `SubagentStop`（或等价事件）里分别执行：

```powershell
node scripts/progress-update.mjs --status doing --phase "子代理启动"
node scripts/progress-update.mjs --status done --result "子代理完成"
```

失败事件改为 `--status blocked --error "..." --error-count 1`。所有更新均为原子写入，不需要模型记得调用。

### 2.2 没有 Harness hook：用包装脚本启动 CLI 命令

自己启动的 CLI agent 或脚本可以用 `run-with-progress.mjs` 包一层：

```powershell
node scripts/run-with-progress.mjs --task 20261220-1200-demo --step s1 --run s1-a --agent 执行子代理A -- node some-agent-cli.mjs
```

- 启动前自动写 `doing` 与 `runs/<taskId>/<runId>.json`（未传 `--run` 自动生成 `<stepId>-auto`）；
- 运行期间每 10 秒自动刷新心跳和任务文件 mtime（`QB_PROGRESS_HEARTBEAT_MS` 可调），不依赖模型记得上报；
- 退出码 0 自动写 `done` 和 `result`；
- 非 0 自动写 `blocked`、`lastError`、`errorCount`。

监控端分级兜底：3 分钟无更新且无活跃心跳只显示“长时间无进展”，保持进行中；默认 30 分钟无更新且无活跃心跳才兜底标记“已中断”（`QB_MONITOR_STALL_MS` 可调）；恢复写入或心跳刷新后自动恢复。任务运行期间应优先用上面的包装器执行长命令。

注意：平台通过 `create_agent` 托管的子代理没有可由本仓库包裹的独立进程，**这类子代理的“已结束”事件只能靠 Harness hook 或主代理/规划者收尾核对**；Git hook 无法知道子代理是否做完。

### 2.3 手动/兜底调用

AI 日常只用 `scripts/progress.mjs`；`progress-update.mjs` 保留给 Harness hook、包装器与兼容调用：

```powershell
node scripts/progress-update.mjs --task <taskId> --step <stepId> --status doing --note "开始"
node scripts/progress-update.mjs --task <taskId> --step <stepId> --status done --result "完成"
node scripts/progress-update.mjs --task <taskId> --step <stepId> --status blocked --error "原因" --error-count 1
```

只写 `status` / `note` / `result` / `history`，不写 `startedAt`、`doneAt`、`estimateMin`；最后一步 done 自动把任务收尾为 `completed`，时间由 monitor 服务端观察。

### 2.4 手动终止

- 桌面端/手机端卡片底部提供“终止任务 → 确认终止/取消”两段确认；
- 桌面端 `POST /api/terminate {id}` 写入本地 `terminated.json`；手机端 `POST /api/v1/terminate {id}` 写云端 `terminated.json`；
- 本地与云端通过 ingest/heartbeat 双向同步终止映射；已终止任务从页面列表隐藏，但原始 `tasks/*.json` 不修改；手动终止优先于本地后续推送。

## 3. 对验收的约束

- 先做 1 个样本并经用户确认，再批量展开设计/实现；
- 验收必须跑真实点击路径（真实 Chrome/设备），保留命令、退出码、console、截图；
- 独立验收报告 FAIL 时不得由主代理口头改成通过；修脚本后必须完整重跑并保留新报告；
- 任务只有验收通过或用户明确接受未验证项后才可标 `completed`。