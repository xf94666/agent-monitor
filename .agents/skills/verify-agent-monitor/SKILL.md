---
name: verify-agent-monitor
description: Verify the 任务进度监控程序 (agent-monitor) desktop/mobile UI, launcher click feedback, Android WebView shell and auto-update flow, progress CLI, and cloud relay before claiming behavior works. Use whenever changing monitor.mjs, index.html, launcher-feedback.ps1, mobile.html, cloud.mjs, android/, or scripts/progress.mjs.
---

# Verify agent-monitor

Agent-monitor has five user-facing surfaces: the local monitor service + desktop board (`monitor.mjs` + `index.html`, default `http://127.0.0.1:18741`), the mobile page (`mobile.html`), the Android WebView shell (`android/`, package `com.agentmonitor.app`), the cloud relay (`cloud.mjs`), and the unified progress CLI (`scripts/progress.mjs`). Read `checklists.md` and the affected file under `features/` before changing behavior.

## Launch

- Local monitor: run `node monitor.mjs` from the repo root. Ready when `Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18741/` returns 200 and `GET /api/reminders` responds. Do not start a second instance on 18741 if one is already serving; inspect it with the doctor command first. Teardown only the PID started by this run.
- Web/mobile UI tests: `node tests/mobile-a1-ui-test.mjs` and `node tests/mobile-buttons-e2e-test.mjs` start their own stub server on a dynamic port and drive real Chrome + CDP; they never need port 18741 or the production cloud.
- Android build: set `JAVA_HOME` and `ANDROID_HOME`, then run `pwsh -NoProfile -File android/build.ps1`. Output is `android/dist/agent-monitor.apk` (ignored by git); version comes from `android/version.txt` (`0.0.5`, versionCode `5`). Do not bump versions outside a release.
- Android drive target: use a connected emulator/device from `adb devices` (check model/API). Do not install on a user's personal phone without being asked; prefer the emulator for destructive/update-path verification.

## Doctor

Read-only; run before driving and again after any surprising failure.

```powershell
cd D:\Code\Project\vibe\agent-monitor
git status --short
git branch --show-current
node --check monitor.mjs
node --check cloud.mjs
try { (Invoke-WebRequest -UseBasicParsing http://127.0.0.1:18741/api/reminders -TimeoutSec 3).StatusCode } catch { 'monitor not running' }
adb devices
node tests/android-update-bridge-test.mjs
```

For Android, also check the installed package version: `adb -s <serial> shell dumpsys package com.agentmonitor.app | Select-String 'versionName|versionCode'`.

## Drive

- Start from `checklists.md` baseline and the affected feature file. Use stable handles (element IDs, ARIA labels, package/activity names), never coordinates except when tapping the Android system permission/installer dialogs.
- Mobile/desktop UI: use the repo's real Chrome CDP tests; for layout or copy changes also capture a real Chrome/Android screenshot per `AGENTS.md`.
- Android shell: build the APK, install with `adb -s <serial> install -r <apk>`, launch with `adb -s <serial> shell am start -n com.agentmonitor.app/.MainActivity`, then capture `adb exec-out screencap -p` and relevant `adb logcat -d` lines. Real auto-update flow recipe is in `features/android-shell-and-update.md`.
- Progress CLI: use the existing tests for mutations and `node scripts/progress.mjs current` / `GET /api/reminders` read-only on the live ledger. Never hand-edit `tasks/*.json` or `runs/*.json`.

## Evidence

- Exercise the real user path, not internal setters or test-only endpoints where a real UI exists.
- Capture the action and the resulting state, not only the final screen. Save ignored proof files under `tmp/<topic>/` or `tmp/<topic>-evidence/`.
- Report exact command, exit code, pass/fail counts, and artifact absolute paths. A claim needs fresh output from this run.
- For Android update proof, verify side effects as well as visuals: `adb shell ls -l /sdcard/Android/data/com.agentmonitor.app/files/Download/` shows the downloaded APK size, `dumpsys package` shows the old/new `versionName`, and logcat shows DownloadManager `Finished with status SUCCESS` and PackageInstaller activity.
- Preserve proof artifacts during cleanup; do not delete the evidence directory.

## Task verification gate

1. Before coding: read `checklists.md` and the affected `features/*.md`; write a short plan of requirement → entry → check.
2. After coding: run every-task baseline + the matching matrix rows + the adjacent invariance recipe; run `node scripts/progress.mjs guard` before ending/committing.
3. When a feature or entry point is added/removed, update its feature file, the feature-test traceability table in `features/README.md`, and the matrix/sentinel in `checklists.md` in the same change.
4. Report using the completion table shape: `需求项 | 入口 | 验证命令/配方 | 结果与证据路径 | 未验证原因`.
5. Never weaken a failing assertion to match a placeholder; distinguish HEAD baseline failures from new regressions with a clean worktree check.

## Cleanup

- Kill only processes this run started, by PID; never kill by process name.
- Remove only scratch dirs created by this run (`tmp/update-e2e`, temporary build copies). If a temp copy of `.local/keystore` was made for a test build, delete it; never delete the original `.local/`.
- Keep proof screenshots/logs under the named evidence directory.

## Helpers

No extra helper script is shipped. Use the repository's existing test scripts and `android/build.ps1`; Android device commands are documented in `features/android-shell-and-update.md`.

- `node tests/mobile-buttons-e2e-test.mjs` — real Chrome 390×844 click-through of mobile buttons and update status callbacks.
- `node tests/mobile-a1-ui-test.mjs` — mobile A1 layout/baseline UI.
- `node tests/android-update-bridge-test.mjs` — real `javac/java` UpdateLogic cases + implementation audit + mutation self-tests + bridge/mobile assertions.
- `node tests/android-auth-bridge-test.mjs` / `node tests/android-server-config-test.mjs` — Android auth callback and server config/cert-pin contracts.
- `node tests/progress-unified-cli-test.mjs` — progress CLI steps/heartbeat/run/reminders.
- `node tests/cloud-sync-test.mjs` / `node tests/cloud-incremental-test.mjs` — cloud relay APIs and incremental sync.