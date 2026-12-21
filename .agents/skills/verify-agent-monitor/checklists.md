# Verification checklists for agent-monitor

Run the baseline on every change, then every row matching the changed surface, plus its adjacent invariance row. Fresh output from this run is required for any pass claim; store screenshots/logs in ignored `tmp/` and keep them after cleanup.

## Every-task baseline

```powershell
cd D:\Code\Project\vibe\agent-monitor
git status --short
git diff --check
node --check monitor.mjs
node --check cloud.mjs
# Android Java syntax when android/src changed (use actual JDK/SDK paths):
# javac -source 8 -target 8 -encoding UTF-8 -classpath <android.jar> -d <tmp> <android/src/**/*.java>
node scripts/progress.mjs guard
```

- Any `*.java` change must compile with the local `android.jar` and build via `android/build.ps1`; report the exit code and APK artifact path.
- `git status` must contain only this theme's files; do not mix unrelated modifications (for example previous-round `AGENTS.md` edits).
- `guard` must exit 0 before ending/committing; update the progress ledger first if it returns 2.

## Task-type matrix

| Changed surface | Mandatory commands / recipes | Adjacent invariance |
| --- | --- | --- |
| `mobile.html` | `node tests/mobile-buttons-e2e-test.mjs`; `node tests/mobile-a1-ui-test.mjs`; `node tests/mobile-auth-flow-test.mjs`; `node tests/mobile-desktop-offline-ui-test.mjs`; `node tests/mobile-completed-list-test.mjs` | `node tests/mobile-overview-test.mjs`; `node tests/mobile-group-limit-test.mjs`; `node tests/mobile-parity-test.mjs`; `node tests/mobile-incremental-test.mjs`; `node tests/mobile-clock-test.mjs` |
| `android/src/**`, `android/AndroidManifest.xml`, `android/build.ps1`, `android/make-icon.ps1`, `android/res/mipmap-*` | `node tests/android-update-bridge-test.mjs`; `node tests/android-auth-bridge-test.mjs`; `node tests/android-server-config-test.mjs`; `node tests/android-branding-test.mjs`; `pwsh -NoProfile -File android/build.ps1`; `aapt2 dump badging/permissions`; real update recipe in `features/android-shell-and-update.md` | `node tests/mobile-buttons-e2e-test.mjs`; `node tests/mobile-auth-flow-test.mjs`; emulator install/launch + app info screenshot |
| `scripts/progress.mjs`, `monitor.mjs` task/progress/reminders | `node tests/progress-unified-cli-test.mjs`; `node tests/progress-reminders-test.mjs`; `node tests/progress-cli-test.mjs`; `node tests/progress-heartbeat-test.mjs`; `node tests/progress-update-test.mjs` | `node tests/time-consistency-test.mjs`; `node tests/multi-agent-display-test.mjs`; `node tests/estimate-confidence-test.mjs`; `node tests/monitor-idle-cache-test.mjs` |
| `doubao-work-plugin/**`, `monitor.mjs` `/api/hooks/doubao-work`（`/api/hooks/<source>` 别名） | `node tests/doubao-work-hooks-test.mjs`; `node tests/doubao-work-plugin-test.mjs`; `node --check doubao-work-plugin/com.doubao/hooks/scripts/report-activity.mjs`; live probe recipe in `features/doubao-work-hooks.md` | `node tests/progress-unified-cli-test.mjs`; `node tests/progress-reminders-test.mjs`; `node tests/time-consistency-test.mjs`; `node tests/multi-agent-display-test.mjs`; `node tests/monitor-idle-cache-test.mjs` |
| `scripts/trae-hook.mjs`, `scripts/install-trae-hooks.mjs`, `monitor.mjs` `/api/hooks/trae`（`/api/hooks/<source>` 别名） | `node tests/trae-hooks-test.mjs`; `node tests/trae-hook-script-test.mjs`; `node tests/trae-hooks-install-test.mjs`; `node --check scripts/trae-hook.mjs`; `node --check scripts/install-trae-hooks.mjs`; real Trae window recipe in `features/trae-hooks.md` | `node tests/doubao-work-hooks-test.mjs`; `node tests/doubao-work-plugin-test.mjs`; `node tests/progress-unified-cli-test.mjs`; `node tests/time-consistency-test.mjs`; `node tests/monitor-idle-cache-test.mjs` |
| `hooks/sources.mjs`, `monitor.mjs` `/api/hooks/<source>` | `node --check hooks/sources.mjs`; `node tests/hook-registry-test.mjs`; `node tests/generic-hook-endpoint-test.mjs`; regression `node tests/doubao-work-hooks-test.mjs`; `node tests/trae-hooks-test.mjs`; real-event recipe in `features/hook-source-registry.md` | `node tests/progress-unified-cli-test.mjs`; `node tests/time-consistency-test.mjs`; `node tests/monitor-idle-cache-test.mjs`; `node tests/multi-agent-display-test.mjs` |
| `scripts/hook-bridge.mjs`, `scripts/install-hooks.mjs` | `node --check scripts/hook-bridge.mjs`; `node --check scripts/install-hooks.mjs`; `node tests/hook-bridge-test.mjs`; `node tests/install-hooks-test.mjs`; `node scripts/install-hooks.mjs --list` | `node tests/trae-hook-script-test.mjs`; `node tests/trae-hooks-install-test.mjs`; `node tests/doubao-work-plugin-test.mjs`; `node tests/doubao-work-hooks-test.mjs` |
| `index.html` desktop board | `node tests/time-consistency-test.mjs`; `node tests/desktop-304-test.mjs`; `node tests/manual-terminate-ui-test.mjs`; `node tests/desktop-completed-limit-test.mjs` | `node tests/multi-agent-display-test.mjs`; `node tests/mobile-parity-test.mjs` |
| `launcher-feedback.ps1`, `launch-monitor-service.vbs`, `launch-monitor.vbs`, `打开进度窗口.cmd`, shortcuts | `node tests/launcher-feedback-test.mjs`; real double-click on the Desktop service/page shortcuts; verify `.lnk` properties on Desktop + Startup via `WScript.Shell`; check `launcher-feedback.ps1` starts with UTF-8 BOM (`EF BB BF`) | `node --check monitor.mjs`; `node tests/time-consistency-test.mjs`; `node tests/desktop-304-test.mjs`; live `GET /api/health` confirms the restarted PID/node path |
| `cloud.mjs` / pusher | `node tests/cloud-sync-test.mjs`; `node tests/cloud-incremental-test.mjs`; `node tests/full-chain-test.mjs`; `node tests/cloud-desktop-offline-test.mjs` | `node tests/pusher-incremental-test.mjs`; `node tests/pusher-legacy-test.mjs`; `node tests/mobile-auth-flow-test.mjs`; deployed `/api/v1/health` + `/` title |
| `scripts/progress.mjs`, `monitor.mjs`, `index.html`, `mobile.html` 极速标签 | `node tests/fast-badge-test.mjs` | `--fast` 写入 `fastParallel`；`/api/state` 输出 `displayTitle` 去后缀；桌面/手机/平板/已完成列表恰好一个「极速」标签，普通任务无标签、步骤行不重复、无「极速模式」、无横向溢出；截图 `tmp/fast-badge-evidence/*.png` | 回归 `node tests/progress-cli-test.mjs`; `node tests/progress-unified-cli-test.mjs`; `node tests/mobile-overview-test.mjs`; `node tests/mobile-completed-list-test.mjs`; `node tests/desktop-completed-limit-test.mjs`; `node tests/launcher-feedback-test.mjs` |
| `estimate.mjs`、`monitor.mjs`、`scripts/progress.mjs` 估时准确度 | `node tests/estimate-accuracy-test.mjs`; `node tests/estimate-confidence-test.mjs`; `node tests/mobile-completed-list-test.mjs` | `--guess` 可选写 `aiEstimateMin`、非法值报错；AI 融合权重 35%/60%；paceFactor 上调剩余 ETA；monitor 暴露 `aiEstimateMin`/`estimateFormulaMin`/`estimateAiWeight`/`estimatePaceFactor`；手机/平板已完成列表显示 `预估/补估 X 分 · 实际 Y 分`（26/0）；截图 `tmp/offline-evidence/mobile-completed-expanded-390x844.png`、`tablet-completed-expanded-1024x768.png` | 回归 `node tests/time-consistency-test.mjs`; `node tests/mobile-overview-test.mjs`; `node tests/desktop-completed-limit-test.mjs`; `node tests/progress-cli-test.mjs` |
| Documentation / test-only changes | Re-run every test file touched or referenced by the changed assertions; `node --check <file>` for `.mjs` | `git diff --check`; `node scripts/progress.mjs guard` |

- `hooks/sources.mjs` 与桥接/安装器相关的新测试（`tests/hook-registry-test.mjs`、`tests/generic-hook-endpoint-test.mjs`、`tests/hook-bridge-test.mjs`、`tests/install-hooks-test.mjs`）**已落地并全 PASS（2026-12-21：34/28/44/24）**；改动这一层后必须重跑，跑不通按实际失败项记录，不得用静态匹配替代，也不得据此判为通过。

## Regression sentinels

| Sentinel | Exact command / recipe | Expected |
| --- | --- | --- |
| `mobile-responsive-ui-test` known baseline failure | Run `node tests/mobile-responsive-ui-test.mjs` on current tree and on a clean `HEAD` worktree (`git worktree add --detach tmp/head-check HEAD`) | Both are 46/8 with identical failures (wide layout/touch target); only new failures beyond HEAD are regressions. Remove the temp worktree after. |
| Android update placeholder / missing implementation | `node tests/android-update-bridge-test.mjs` (contains mutation self-tests: return null fetch, removed DownloadManager, removed install permission, missing manifest permission, removed auto-check/throttle/restore/pending stash/bridge name) | Exit 0 with 111/0; a mutation must be reported by `auditUpdateImplementation`. Never weaken the assertions to let a placeholder pass. |
| Real update end-to-end round trip | Temp `android/` copy with `version.txt=0.0.4`; build; `adb -s <serial> install -r`; launch; wait for DownloadManager; allow unknown sources; confirm PackageInstaller; update | `/sdcard/Android/data/com.agentmonitor.app/files/Download/agent-monitor-0.0.5.apk` exists (37806 bytes), PackageInstaller launches from `content://downloads/...`, final `dumpsys package` shows `versionName=0.0.5`. Proof under `tmp/update-e2e-evidence/`; delete temp copy incl. keystore copy. |
| APK manifest/version hygiene | `aapt2 dump permissions android/dist/agent-monitor.apk`; `aapt2 dump badging ...` | `INTERNET`, `ACCESS_NETWORK_STATE`, `REQUEST_INSTALL_PACKAGES`; versionName `0.0.6`, versionCode `6`; `application-label:'任务进度监控程序'`; no server address assets; `node tests/android-branding-test.mjs` exit 0. |
| Launcher feedback regression | `node tests/launcher-feedback-test.mjs`; check BOM + real double-click popups | Exit 0, 8/8 (`RUNNING`/`STARTED`/`FAILED`/`OPENED`/`SWITCHED`, page mode passes `--open`, default node discovery); popup title「任务进度监控程序」; `launcher-feedback.ps1` begins `EF BB BF`; page switch brings existing window to front. Never weaken by testing only stdout of a stubbed function — real `powershell.exe` invocation is required. |
| Desktop completed panel regression | `node tests/desktop-completed-limit-test.mjs` | Exit 0, 11/0; default collapsed; latest 10 only; count `已完成任务（最近 10 个 / 共 N 个）`; toggle persists; no「其余全部」entry; screenshot `tmp/rename-evidence/desktop-completed-expanded-full.png`. |
| Cloud desktopOnline / ETag drift | `node tests/cloud-desktop-offline-test.mjs`; `node tests/cloud-sync-test.mjs`; `node tests/cloud-incremental-test.mjs` | Exit 0, 7/0; default timeout 60000ms; `desktopOnline` on state/health in all response modes; old ETag does not 304 after online flip or `lastSeenAt` change; unchanged still 304; restart recovers from `store.receivedAt`. |
| Progress guard on commit | `node scripts/progress.mjs guard`; hooks `.githooks/pre-commit` and `pre-push` | Exit 0; never use `--no-verify`. |
| Doubao Work personal-plugin upload rejects hooks | `dbx upload --source personal --cwd doubao-work-plugin` returns 「当前上传入口不支持 Hooks……请使用支持 Hooks 的入口」 | Do not strip `com.doubao/hooks/` to force upload; keep hooks config and tests passing, report platform-entry blocker as unverified install. |
| Trae hooks installer mutates/overwrites | `node scripts/install-trae-hooks.mjs --target tmp/trae-hooks/probe.json` twice, plus once with a user hook already present and once against invalid JSON (`--dry-run` first) | Idempotent (no duplicated `trae-hook.mjs` commands), unrelated user hooks preserved, `.bak-<timestamp>` created, invalid JSON exits 1 without writing; verify with `node tests/trae-hooks-install-test.mjs`. |
| Generic hook endpoint / alias drift | `node tests/generic-hook-endpoint-test.mjs`; `node tests/doubao-work-hooks-test.mjs`; `node tests/trae-hooks-test.mjs` | `POST /api/hooks/<source>` works for every registry id; unknown source returns 400 `unknown source`; `/api/hooks/doubao-work` and `/api/hooks/trae` still respond with `source` = requested id and add `canonical`; runs records carry `source`/`event`; any alias or whitelist break must fail these tests, never be "fixed" by loosening them. |
| Sensitive data in repo | `node tests/sensitive-scan-test.mjs`; `git status --short` excludes `.local/`, `android/server.txt`, `tmp/`, `*.png` | Exit 0; no keystore/secret/net address added to tracked files. |

## Feedback loop

- New failure class or trap: add/tighten a row or sentinel here and a `Gotchas` bullet in the affected feature file in the same change.
- New feature or entry point: add a feature file (or update existing) and a row in the traceability table in `features/README.md`, plus matching matrix guidance.
- Remove stale rows/features when behavior or entry points disappear; do not let the map claim coverage that no longer exists.

## Completion table

Report every outcome in this shape:

| 需求项 | 入口 | 验证命令/配方 | 结果与证据路径 | 未验证原因 |
| --- | --- | --- | --- | --- |
| e.g. Android 真实自动更新 | `AndroidHost.checkUpdate()` / 启动自动检查 / 我的页检查更新 | `node tests/android-update-bridge-test.mjs`; build; emulator 0.0.4→0.0.5 recipe | PASS 111/0; APK build exit 0; screenshots `tmp/update-e2e-evidence/e2e-step1..5.png`; `versionName=0.0.5` | 真机未测（仅模拟器）；GitHub Release v0.0.6 已发布（APK `versionName=0.0.6`） |