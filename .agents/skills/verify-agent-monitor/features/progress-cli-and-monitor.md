# Progress CLI and local monitor

`scripts/progress.mjs` is the single ledger entry point for tasks/sub-steps/heartbeats/runs/reminders/guards; `monitor.mjs` serves the local desktop board and `/api/*` endpoints consumed by the watched progress window.

## Sub-features

- `progress-ledger` start/step/add-step/finish updates, sub-step parent/agent ownership and current task pointer.
- `progress-heartbeat-run` external run heartbeats, `progress.mjs run` wrapper and legacy compatibility shells.
- `progress-reminders-guard` reminder generation, `guard` exit codes and pre-commit/pre-push hook enforcement.
- `monitor-desktop-board` task cards, grouping, multi-agent display, time labels and manual terminate UI.
- `monitor-cache-304` conditional requests and idle cache behavior.

## How to get to it (user POV)

- Run `node scripts/progress.mjs <command>` from any directory or open `http://127.0.0.1:18741/` for the desktop board.
- Watch the progress window update as `step`/`heartbeat`/`finish` commands are issued; task cards show ledger update vs last activity and agent steps.
- Hooks call `progress.mjs guard --hook --quiet-ok` on commit/push and block while the current task is unfinished.

## Driving it with repo tests + live HTTP

Preconditions:

- Repo root `D:\Code\Project\vibe\agent-monitor`; for live checks, `monitor.mjs` running on 18741.
- Do not mutate the real ledger for fake tests; use the existing isolated test harnesses for mutations.

- **Unified CLI.** Run `node tests/progress-unified-cli-test.mjs` (exit 0; `PASS 50 / FAIL 0`). Covers start/step/add-step/parent/agent/heartbeat/run wrapper/legacy shells and atomic writes.
- **Reminders and guard.** Run `node tests/progress-reminders-test.mjs` (23/0), `node tests/progress-cli-test.mjs`, `node tests/progress-heartbeat-test.mjs`, `node tests/progress-update-test.mjs`; all exit 0.
- **Time/multi-agent/desktop.** Run `node tests/time-consistency-test.mjs` (39/0), `node tests/multi-agent-display-test.mjs` (64/0), `node tests/desktop-304-test.mjs`, `node tests/manual-terminate-ui-test.mjs` (13/0), `node tests/monitor-idle-cache-test.mjs` (5/0).
- **Live doctor/read-only proof.** `Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18741/api/reminders` and `node scripts/progress.mjs current` should return JSON/output without modifying files. Capture the HTTP status and current task summary.
- **Before ending a task.** Run `node scripts/progress.mjs guard`; exit code must be 0 (finish/complete steps first if it prints `[进度提醒]`).

## Gotchas

- Never hand-write `tasks/*.json` or `runs/*.json`; timestamps are derived by monitor from file mtime, not from model fields.
- `pre-commit`/`pre-push` run `guard --hook --quiet-ok`; an unfinished current task blocks commits even if code/tests pass. Update the ledger to its final state before committing.
- The worktree guard requires other worktrees to be merged into the current branch; do not use `--no-verify`.
- Desktop card times distinguish `ledger updated` (task mtime) from `last activity` (max of task mtime and active run heartbeats); do not conflate them.