# AGENTS.md — agent-monitor

本仓库是独立的本地「Agent 实时进度」监控程序仓库，与 QuizBook 主仓库分离；不要在这里改 QuizBook 业务代码。

开工前按顺序读取用户级 Skill：

1. `dev-change-workflow`（通用开发/修改规范）
2. `fast-parallel`（仅在用户明确要求并行、多 agent 或极速模式时）
3. `agent-progress-monitor`（把进度实时写入进度窗口）

- 用户报 bug、报错、异常、页面错乱或文档冲突时，先只读取证定位根因，再最小修复并验收；不要未定位就改。
- 新需求/改造先明确目标、验收标准与文件边界；小任务由主代理直接完成，不强行拆子代理。

硬性要求：

- 只改本仓库文件；主代理完成检查后提交并 push 当前功能分支（有远端时），push 前确认不在 `main`/`master`，不直接改或推送 `main` 历史；子代理不自行提交、推送、合并或发版；合并、发版和版本号变更只在用户明确要求时进行。
- 运行数据不入库：`tasks/`、`tmp/`、`profile/`、`previews/`、`observations.json`、`heartbeat.json`、`*.log`、`*.png` 已由 `.gitignore` 忽略。
- 服务入口：`node monitor.mjs`，默认端口 `18741`；窗口启动/聚焦见 `launch-monitor.vbs`、`focus-monitor.ps1`、`打开进度窗口.cmd`。
- 改界面必须同时做代码测试和真实界面验收：真实浏览器/真实窗口截图核对布局、文案、颜色与状态，无头截图只能辅助。
- 功能覆盖：新增功能或行为改动必须同步维护功能-测试追踪表（优先使用项目 `verify-<app>/features/` 与 `checklists.md`，没有时先用 `create-verification-skill` 建立），记录功能、入口、验收点、对应测试和覆盖状态；每条功能至少有一条真实行为自动化测试，禁止用静态匹配或占位实现断言冒充覆盖，关键功能删改实现后测试必须失败。
- 首次使用或换机器后执行 `node scripts/install-git-hooks.mjs` 启用 `.githooks`；`pre-commit` 自动扫描暂存区敏感信息并校验其他 worktree 已合并进当前分支，`pre-push` 再扫描、跑扫描器自检并做同样的收口校验，禁止用 `--no-verify` 绕过。该检查不要求当前分支是 `main`，不影响功能分支和 PR 流程。两个 hook 还会运行 `node scripts/progress.mjs guard --hook --quiet-ok`，当前进度任务未收尾时阻止提交/推送并提示更新进度。
- 统一进度入口只有 `scripts/progress.mjs`：`start` / `step … --agent` / `add-step <id> "标题" --parent … --agent …` / `heartbeat --run <runId> --step … --agent … --phase … [--status]` / `run --step … --agent … -- <命令>` / `finish` / `current` / `guard`。`scripts/run-with-progress.mjs`、`scripts/progress-update.mjs` 仅保留兼容（Harness hook / 旧脚本转发壳），不再作为日常入口。
- 禁止手写 `tasks/*.json` 与 `runs/*.json`：子代理需要心跳/进度时只调用 `progress.mjs heartbeat`（单次即可，不要求定时轮询）；长命令用 `progress.mjs run` 包装，由包装器自动定时刷新心跳与任务 mtime。多代理步骤由台账 Owner 用 `add-step --parent/--agent`、`step --agent` 登记，子代理不改台账。
- 时间语义：任务文件 mtime = 台账更新；runs 心跳 mtime = 最后活动（`lastActivityAt = max(任务文件 mtime, 全部 runs 心跳 mtime)`，用于展示/排序/45 秒无活动判定）；noProgress/stalled 由任务文件 mtime 与活跃心跳（非 done/completed/blocked/error/cancelled）共同续命；模型仍不写任何时间字段与 `estimateMin`，时间由 monitor 观察文件 mtime / observations。详见 `docs/hooks-and-progress.md`。
- 收尾前必须运行 `node scripts/progress.mjs guard`：退出码 0 才可直接结束回复；退出码 2 会输出 `[进度提醒]` 与下一步命令，先补更新步骤（`step <id> done` 或 `finish --status waiting|error --note "原因"`）再结束回复。`progress.mjs run`（兼容壳 `run-with-progress.mjs`）退出后会自动打印同样的提醒；当前任务提醒也可通过 `GET /api/reminders` 查看。
- 提交前必须确认 `git status`、`git diff` 与 `git diff --cached`，提交信息说明本主题改了什么；保持工作区干净。
- 提交拆分要求（本仓库规则优先于全局 Skill）：**一个独立目标一个 commit**；不同主题（例如页面布局、计时逻辑、文档、Skill 清理）必须分开提交，不把多个改动合并进一次提交，不夹带无关文件。
- 提交前运行与本次改动相关的测试或语法检查；回退某次改动时单独提交回退，不混入新功能；暂存区只保留本次主题文件，运行态文件、构建产物、截图、日志、密钥不得入库。
- 禁止用 `--no-verify` 绕过 `.githooks` 的敏感信息扫描、进度收尾校验或 worktree 校验。