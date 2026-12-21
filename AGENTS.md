# AGENTS.md — agent-monitor

本仓库是独立的本地「任务进度监控程序」仓库（内部标识 `agent-monitor`），与 QuizBook 主仓库分离；不要在这里改 QuizBook 业务代码。

开工前按序读取用户级 Skill：

1. `dev-change-workflow`（通用开发/修改规范）
2. `fast-parallel`（仅用户明确要求并行、多 agent 或极速模式时）
3. `agent-progress-monitor`（**除特别简单的单轮问答外默认启用，无需用户提醒**；用 `progress.mjs` 把进度实时写入进度窗口）

- 报 bug/报错/异常/页面错乱/文档冲突：先只读取证定位根因，再最小修复验收；未定位不改。
- 新需求/改造：先明确目标、验收标准与文件边界；小任务主代理直接做，不强行拆子代理。

## 硬性要求

- 只改本仓库；主代理检查后提交并 push 当前功能分支（有远端时），push 前确认不在 `main`/`master`，不直接改/推 `main` 历史；子代理不自行提交/推送/合并/发版；合并、发版和版本号变更仅用户明确要求时做。
- 运行数据不入库：`tasks/`、`tmp/`、`profile/`、`previews/`、`observations.json`、`heartbeat.json`、`*.log`、`*.png` 已被 `.gitignore` 忽略（`docs/design-history/*.png` 例外保留）。
- 服务入口 `node monitor.mjs`（默认端口 `18741`）；应用显示名为「任务进度监控程序」（内部 `APP_ID=agent-progress-monitor` 与 Android 包名 `com.agentmonitor.app` 保持不变）。后台服务用 `launch-monitor-service.vbs`，打开/切换页面用 `launch-monitor.vbs`，聚焦用 `focus-monitor.ps1`，三者均经 `launcher-feedback.ps1` 弹出置顶反馈（已启动 / 已在运行 / 启动失败 / 已打开 / 已切换）；桌面快捷方式为 `任务进度监控程序（后台服务）`、`任务进度监控程序（进度页面）`，启动文件夹为 `任务进度监控程序`（登录自启后台服务）。进度任务开始若 `18741` 不通，先运行启动脚本。修改 `launcher-feedback.ps1` 必须保留 UTF-8 BOM，否则 Windows PowerShell 5.1 解析中文会报语法错误。
- 改界面必须同时做代码测试和真实界面验收：真实浏览器/真实窗口截图核对布局、文案、颜色与状态，无头截图仅辅助。
- 功能覆盖：新增功能/行为改动同步维护功能-测试追踪表（优先 `verify-<app>/features/` 与 `checklists.md`，没有先用 `create-verification-skill` 建立），记录功能、入口、验收点、对应测试和覆盖状态；每条功能至少一条真实行为自动化测试，禁止静态匹配/占位断言冒充覆盖，关键实现删改后测试须失败。
- 首用/换机执行 `node scripts/install-git-hooks.mjs`；`.githooks` 的 `pre-commit` 扫暂存区敏感信息并校验其他 worktree 已合入当前分支，`pre-push` 复扫、跑扫描器自检并做同样校验，禁止 `--no-verify`；不要求当前是 `main`，不影响功能分支/PR；两 hook 还会运行 `node scripts/progress.mjs guard --hook --quiet-ok`，未收尾会阻止提交/推送并提示。
- 进度唯一入口 `scripts/progress.mjs`：`start` / `step … --agent` / `add-step <id> "标题" --parent … --agent …` / `heartbeat --run <runId> --step … --agent … --phase … [--status]` / `run --step … --agent … -- <命令>` / `finish` / `current` / `guard`；`run-with-progress.mjs`、`progress-update.mjs` 仅兼容转发。
- 禁止手写 `tasks/*.json`、`runs/*.json`：子代理心跳/进度只调 `progress.mjs heartbeat`（单次即可，不要求定时轮询）；长命令用 `progress.mjs run` 包装（自动定时刷新心跳与任务 mtime）；多代理步骤由台账 Owner 用 `add-step --parent/--agent`、`step --agent` 登记，子代理不改台账。
- 时间语义：任务文件 mtime = 台账更新；runs 心跳 mtime = 最后活动（`lastActivityAt = max(任务文件 mtime, 全部 runs 心跳 mtime)`，用于展示/排序/45 秒无活动判定）；noProgress/stalled 由任务文件 mtime 与活跃心跳（非 done/completed/blocked/error/cancelled）共同续命；模型不写时间字段与 `estimateMin`，时间由 monitor 观察 mtime / observations 决定。详见 `docs/hooks-and-progress.md`。
- 收尾前必须 `node scripts/progress.mjs guard`：退出码 0 才可结束回复；退出码 2 按 `[进度提醒]` 补 `step <id> done` 或 `finish --status waiting|error --note "原因"` 再结束；`run` 退出后自动打印同提醒；提醒也可看 `GET /api/reminders`。
- 提交前确认 `git status`、`git diff`、`git diff --cached`，提交信息说明主题，保持工作区干净。
- 提交拆分：**一个独立目标一个 commit**；页面布局/计时逻辑/文档/Skill 清理等不同主题分开提交，不夹带无关文件。
- 提交前跑相关测试/语法检查；回退单独提交不混新功能；暂存区只留本主题文件，运行态/构建产物/截图/日志/密钥不入库。
- 禁止 `--no-verify` 绕过 `.githooks` 的敏感信息扫描、进度收尾校验或 worktree 校验。