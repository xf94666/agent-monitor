# Progress CLI and local monitor

`scripts/progress.mjs` is the single ledger entry point for tasks/sub-steps/heartbeats/runs/reminders/guards; `monitor.mjs` serves the local desktop board and `/api/*` endpoints consumed by the watched progress window.

## Sub-features

- `progress-ledger` start/step/add-step/finish updates, sub-step parent/agent ownership and current task pointer.
- `progress-heartbeat-run` external run heartbeats, `progress.mjs run` wrapper and legacy compatibility shells.
- `progress-reminders-guard` reminder generation, `guard` exit codes and pre-commit/pre-push hook enforcement.
- `monitor-desktop-board` task cards, grouping, multi-agent display, time labels, new brand name「任务进度监控程序」and manual terminate UI.
- `desktop-completed-panel` collapsible latest-10 completed tasks panel (`已完成任务（最近 10 个 / 共 N 个）`, collapsed by default, expand/collapse state preserved, no "其余全部" entry).
- `launcher-click-feedback` double-click feedback popup (topmost WinForms window, 5s auto-close) and renamed desktop/Startup shortcuts; service/page modes.
- `estimate-confidence` step/task ETA confidence: `progress.mjs` steps without own tags/size use title/task-title keyword classification; truly unclassified steps stay `backfill` + `low`, classified steps with ≥6 historical samples are `medium` (default scale no longer forces low); aggregation preserves monitor-normalized `estimateClass` / `estimateConfidence` fields.
- `estimate-accuracy-ai-pace` optional lightweight AI guess (`progress.mjs start ... --guess <minutes>` → task `aiEstimateMin`) weighted with historical formula (35% medium / 60% low-confidence), plus dynamic pace calibration for unfinished ETA using completed steps' actual/estimate ratio (shrunk ×1 prior 3 min, clamped 0.5–2.5); monitor exposes `aiEstimateMin`, `estimateFormulaMin`, `estimateAiWeight`, `estimatePaceFactor`, `estimatePaceSamples`.
- `monitor-cache-304` conditional requests and idle cache behavior.

## How to get to it (user POV)

- Run `node scripts/progress.mjs <command>` from any directory or open `http://127.0.0.1:18741/` for the desktop board.
- Watch the progress window update as `step`/`heartbeat`/`finish` commands are issued; task cards show ledger update vs last activity and agent steps. The desktop board title and brand read「任务进度监控程序」; the collapsed completed panel shows at most the latest 10 completed tasks and carries the count text.
- Double-click desktop `任务进度监控程序（后台服务）` / `任务进度监控程序（进度页面）` or the Startup `任务进度监控程序` shortcut: a topmost popup reports「已启动 / 已在运行 / 启动失败」or「已打开 / 已切换到页面」instead of starting silently. The VBS/CMD entry points call `launcher-feedback.ps1` hidden (no black console window).
- Hooks call `progress.mjs guard --hook --quiet-ok` on commit/push and block while the current task is unfinished.

## Driving it with repo tests + live HTTP

Preconditions:

- Repo root `D:\Code\Project\vibe\agent-monitor`; for live checks, `monitor.mjs` running on 18741.
- Do not mutate the real ledger for fake tests; use the existing isolated test harnesses for mutations.

- **Unified CLI.** Run `node tests/progress-unified-cli-test.mjs` (exit 0; `PASS 50 / FAIL 0`). Covers start/step/add-step/parent/agent/heartbeat/run wrapper/legacy shells and atomic writes.
- **Reminders and guard.** Run `node tests/progress-reminders-test.mjs` (23/0), `node tests/progress-cli-test.mjs`, `node tests/progress-heartbeat-test.mjs`, `node tests/progress-update-test.mjs`; all exit 0.
- **Desktop completed panel and brand.** Run `node tests/desktop-completed-limit-test.mjs` (exit 0, 11/0). It drives real Chrome against a stub server, asserts title/brand「任务进度监控程序」, collapsed-by-default latest-10 rows, count text `已完成任务（最近 10 个 / 共 N 个）`, toggle/expand/collapse, absence of the old "其余全部" entry, and full-page 10-row screenshot coverage. Adjacent: `time-consistency-test`, `desktop-304-test`, `manual-terminate-ui-test`.
- **Launcher click feedback.** Run `node tests/launcher-feedback-test.mjs` (exit 0, 8/8). It invokes `launcher-feedback.ps1` through real `powershell.exe` with stub monitor/focus servers and a real child-process stub, asserting stdout JSON states `RUNNING`/`STARTED`/`FAILED`/`OPENED`/`SWITCHED`, the `--open` argument when page mode starts a stopped monitor, and default node discovery. Visual proof: real topmost popups under `tmp/launch-feedback-evidence/` (`service-started.png`, `service-already-running.png`, `service-failed.png`, `page-switched.png`). Verify shortcut targets/arguments/descriptions via `WScript.Shell` `CreateShortcut` on Desktop + Startup.
- **Time/multi-agent/desktop.** Run `node tests/time-consistency-test.mjs` (39/0), `node tests/multi-agent-display-test.mjs` (64/0), `node tests/desktop-304-test.mjs`, `node tests/manual-terminate-ui-test.mjs` (13/0), `node tests/monitor-idle-cache-test.mjs` (5/0).
- **ETA confidence.** Run `node tests/estimate-confidence-test.mjs` (13/0). Covers CLI-shaped steps with empty tags classified from title, medium with ≥6 samples, default scale still medium, general/backfill and <6-sample low, monitor-normalized aggregation fields (`estimateClass` / `estimateConfidence`), and task-title keyword context. Live check: `GET http://127.0.0.1:18741/api/state` has `medium` tasks for current running work and only truly unclassifiable historical tasks remain `low`.
- **ETA accuracy (AI hint + pace).** Run `node tests/estimate-accuracy-test.mjs` (20/0). Covers real CLI `--guess` persistence/invalid input, AI blend weights (35% medium / 60% low), dynamic pace calibration raising unfinished ETA after an overrun step, and real monitor `/api/state` fields (`aiEstimateMin`, `estimateFormulaMin`, `estimateAiWeight`, `estimatePaceFactor`, `estimatePaceSamples`).
- **Live doctor/read-only proof.** `Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18741/api/reminders` and `node scripts/progress.mjs current` should return JSON/output without modifying files. Capture the HTTP status and current task summary.
- **Before ending a task.** Run `node scripts/progress.mjs guard`; exit code must be 0 (finish/complete steps first if it prints `[进度提醒]`).

## Gotchas

- Never hand-write `tasks/*.json` or `runs/*.json`; timestamps are derived by monitor from file mtime, not from model fields.
- `pre-commit`/`pre-push` run `guard --hook --quiet-ok`; an unfinished current task blocks commits even if code/tests pass. Update the ledger to its final state before committing.
- The worktree guard requires other worktrees to be merged into the current branch; do not use `--no-verify`.
- Desktop card times distinguish `ledger updated` (task mtime) from `last activity` (max of task mtime and active run heartbeats); do not conflate them.
- `launcher-feedback.ps1` must stay UTF-8 with BOM (`EF BB BF`); Windows PowerShell 5.1 otherwise reports a parse error on Chinese literals. It prefers persistent `%USERPROFILE%\.workbuddy\binaries\node\versions\*\node.exe` over `PATH` so a session-scoped runtime does not get baked into the background service.
- Page mode must pass `--open` when starting a stopped monitor; otherwise the popup claims「已打开页面」while no browser is opened. The launcher test asserts the child arguments.
- Shortcuts live on disk under Desktop/Startup; Explorer may briefly show cached old icon/name labels after rename — verify `.lnk` properties rather than relying on the icon cache.