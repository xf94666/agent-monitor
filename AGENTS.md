# AGENTS.md — agent-monitor

本仓库是独立的本地「Agent 实时进度」监控程序仓库，与 QuizBook 主仓库分离；不要在这里改 QuizBook 业务代码。

开工前按顺序读取用户级 Skill：

1. `dev-change-workflow`（通用开发/修改规范）
2. `feature-delivery`（新需求、新功能或改造）或 `troubleshoot`（bug、报错、异常、页面错乱、文档冲突）
3. `fast-parallel`（需要并行切片时）
4. `agent-progress-monitor`（把进度实时写入进度窗口）

硬性要求：

- 只改本仓库文件；未获明确授权不推送、不合并、不直接改 `main` 历史。
- 运行数据不入库：`tasks/`、`tmp/`、`profile/`、`previews/`、`observations.json`、`heartbeat.json`、`*.log`、`*.png` 已由 `.gitignore` 忽略。
- 服务入口：`node monitor.mjs`，默认端口 `18741`；窗口启动/聚焦见 `launch-monitor.vbs`、`focus-monitor.ps1`、`打开进度窗口.cmd`。
- 改界面必须同时做代码测试和真实界面验收：真实浏览器/真实窗口截图核对布局、文案、颜色与状态，无头截图只能辅助。
- 首次使用或换机器后执行 `node scripts/install-git-hooks.mjs` 启用 `.githooks`；`pre-commit` 自动扫描暂存区敏感信息并校验其他 worktree 已合并进当前分支，`pre-push` 再扫描、跑扫描器自检并做同样的收口校验，禁止用 `--no-verify` 绕过。该检查不要求当前分支是 `main`，不影响功能分支和 PR 流程。
- 自动写进度用 `scripts/progress-update.mjs`（Harness hook / 包装脚本调用）；时间由 monitor 观察，不写时间字段与 `estimateMin`。详见 `docs/hooks-and-progress.md`。
- 提交前确认 `git status` 与 `git diff`，提交信息说明改了什么；保持工作区干净。