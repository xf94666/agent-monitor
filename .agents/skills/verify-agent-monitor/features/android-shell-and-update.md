# Android shell and auto-update

The Android WebView shell (`com.agentmonitor.app`) stores the HTTPS server address on-device, pins the built-in server certificate, shows an offline/reconfigure page, bridges unified-auth callbacks, and performs real update checks/downloads/install prompts from the public GitHub Releases feed.

## Sub-features

- `android-server-config` first-run and in-app HTTPS server configuration with `/monitor/` normalization and return-without-reload behavior.
- `android-cert-offline` pinned certificate enforcement and offline page `retry()`/`reconfigure()` hooks.
- `android-auth-bridge` `beginUnifiedAuth` deep link and `agentmonitor://auth/callback` cold/warm delivery.
- `android-update-check` background GitHub Releases latest check, version comparison, manual/auto decision, 6-hour startup throttle and persisted check time.
- `android-update-download-install` DownloadManager download, pending-download restore, status polling, unknown-app install permission round trip and installer launch.
- `android-update-toggle` `auto_update` SharedPreferences default true, bridge getters/setters and 我的页 sync.
- `android-branding` launcher label「任务进度监控程序」, notification/config page copy, and the blue-cyan progress-ring + checkmark launcher icon generated for all 5 densities by `android/make-icon.ps1` (package `com.agentmonitor.app` and version `0.0.5`/`5` unchanged).

## How to get to it (user POV)

- Install/launch the APK; launcher/App Info shows「任务进度监控程序」with the new blue-cyan ring-check icon; title inside the WebView comes from the served `mobile.html` and also reads「任务进度监控程序」.
- First launch shows `连接你的服务器`, later `我的 → 服务器配置` edits it while preserving the WebView/login state.
- With a saved server, the app loads it under pinned TLS; failures show `无法连接服务器` with retry/reconfigure.
- On `我的`, toggle `自动更新` and tap `检查更新`; when auto-update is on and a newer release exists, the app downloads the APK and prompts to install it.
- The app also checks automatically shortly after launch when auto-update is on and the last check is older than 6 hours.

## Driving it with adb + repo tests

Preconditions:

- JDK 17 (`JAVA_HOME`) and Android SDK (`ANDROID_HOME`); local `.local/agentmonitor.keystore` available; do not print its password.
- A chosen emulator/device serial `<serial>` from `adb devices`; check `ro.product.model`/API and installed version first.
- Latest public release metadata reachable at `https://api.github.com/repos/xf94666/agent-monitor/releases/latest`.

- **Contract + runtime logic + mutation audit.** Run `node tests/android-update-bridge-test.mjs`. Exit 0; `通过断言：111；失败：0`. It compiles/runs `UpdateLogic` via javac/java and self-tests that regressions (return null placeholder, removed DownloadManager/permission/auto-check/throttle/restore/bridge name) are detected.
- **Branding and icon contract.** Run `node tests/android-branding-test.mjs` (exit 0, 114/0) — manifest label, notification/config page strings, 5-density mipmap presence and PNG signatures, build script/make-icon wiring, old-brand absence. Verify the built APK via `aapt2 dump badging android/dist/agent-monitor.apk` (`application-label:'任务进度监控程序'`, package `com.agentmonitor.app`, versionCode 5, versionName 0.0.5; save `tmp/rename-evidence/android-badging.txt`) and `aapt2 dump permissions`. On emulator `qb33`, install/launch, capture the app drawer (`android-appdrawer.png`), system App Info (`android-app-info.png`, full name + icon), and launched WebView (`android-activity-launched.png`).
- **Adjacent Android contracts.** Run `node tests/android-auth-bridge-test.mjs` (50/0) and `node tests/android-server-config-test.mjs` (107/0).
- **Build.** Run `pwsh -NoProfile -File android/build.ps1`. Exit 0; prints `完成：...\android\dist\agent-monitor.apk（...，版本 0.0.5 / 5）` and signing SHA-256. Check `aapt2 dump permissions` lists `INTERNET`, `ACCESS_NETWORK_STATE`, `REQUEST_INSTALL_PACKAGES`.
- **Real update round trip (recommended for update changes).** In an ignored `tmp/` copy of `android/` + `.local/`, set `version.txt` to a version lower than the public latest (e.g. `0.0.4`), build, delete `.build`/`dist` first. Install with `adb -s <serial> install -r <copy>\android\dist\agent-monitor.apk`, launch `adb -s <serial> shell am start -n com.agentmonitor.app/.MainActivity`. With auto-update default on, observe: DownloadManager downloads `agent-monitor-0.0.5.apk` into `/sdcard/Android/data/com.agentmonitor.app/files/Download/`; app opens `安装未知应用` settings; toggle allow, press back; PackageInstaller shows `要更新此应用吗？`; tap `更新`; `dumpsys package com.agentmonitor.app` shows `versionName=0.0.5`. Capture screenshots with `adb exec-out screencap -p > tmp/update-e2e-evidence/...png`, preserve evidence, then delete the temp copy (including copied keystore).
- **Latest-version manual path.** With an installed version equal to public latest, launch and complete a manual check from 我的 (requires a saved server/login page) and expect `当前已是最新版本 v0.0.5`; the pure decision cases and worker UI wiring are covered in the test above.
- **Failure/deny path.** On the unknown-app screen, leave the switch off and return; expect the app to clear the pending install and show cancellation/permission status instead of launching the installer.

## Gotchas

- Never bump `version.txt`/`AndroidManifest.xml`/`versionCode` unless the user explicitly requests a release; the temp 0.0.4 build is only in an ignored scratch copy.
- `usesCleartextTraffic=false` is intentional; update API/download URLs must stay HTTPS and whitelist this repo's GitHub Releases domain.
- Do not use `Log.*` in `MainActivity` for update/auth data; update payloads use `JSONObject.quote` into `window.__agentMonitorOnUpdateCheck`.
- The temp build copy contains `.local/keystore`; delete it after verification and never commit it or echo the password.
- `appops` may be unavailable in some emulators (e.g. MuMu); use the visible `安装未知应用` settings screen and system back instead.
- `mobile-responsive-ui-test.mjs` is a known HEAD baseline failure (46/8) unrelated to Android changes.
- Renaming the app only changes the visible `label`/copy and icon; keep `applicationId` `com.agentmonitor.app` and version `0.0.5`/`5` unless a release is requested. Regenerate icons with `pwsh -NoProfile -File android/make-icon.ps1` so all 5 densities stay in sync; old icons are backed up under `tmp/rename-evidence/old-icons/`.
- The WebView login title is served by cloud `mobile.html`, not embedded in the APK; after a title change, deploy `mobile.html` and restart/reopen the app before screenshotting. A stale page title means the cloud deployment, not the APK, is old.