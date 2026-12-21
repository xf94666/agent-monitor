# Agent-monitor verification map

This directory is the maintained source for verifying the user-facing behavior of agent-monitor. Read this index and `../checklists.md` before driving a change, then use the matching feature file as the recipe. Every row in the traceability table must name real behavior tests; static substring checks alone are not coverage.

## Baseline preconditions

- Repository: `D:\Code\Project\vibe\agent-monitor`; run commands from the repo root.
- Local monitor: `node monitor.mjs` listens on `127.0.0.1:18741`. Do not double-start on the same port; inspect the running instance first.
- Tests that launch Chrome start a dynamic-port stub server and must not touch the production ledger or port 18741.
- Android drive: connected emulator/device from `adb devices`; JDK 17 via `JAVA_HOME`, Android SDK via `ANDROID_HOME`; build with `pwsh -NoProfile -File android/build.ps1`.
- Runtime data (`tasks/`, `runs/`, `tmp/`, `.local/`, `android/dist/`, `*.png`) is ignored by git; never commit it.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer stable IDs/ARIA labels/package names over coordinates. Android system dialogs are the exception: screenshot first, then tap the visible control.
- Treat commands literally. Do not silently skip a test; record its exit code and pass/fail counts.
- Preserve proof artifacts (screenshots/logs) under `tmp/`; delete only scratch instances/copies you created.

## Proof and skip reporting

- Capture the action and resulting state; verify side effects (localStorage/SharedPreferences/versionName/downloaded file/logcat) alongside what is visible.
- Report an unreachable path with the attempted command and unmet precondition (for example, no emulator or missing keystore secret).
- Do not report a skipped entry point as verified through a different path.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing user-visible behavior, then exactly four H2 sections in this order: `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, `Gotchas`.

## Feature-test traceability (required by AGENTS.md)

| 功能 | 入口 | 验收点 | 对应测试/配方 | 覆盖状态 |
| --- | --- | --- | --- | --- |
| 手机端统一登录/账号切换/退出 | 登录页 `unifiedLoginBtn` / `loginBtn`；我的页 `switchAccountBtn` / `logoutBtn` | 登录成功进入任务页；错误凭据显示错误；切换/退出清 token 回登录页 | `tests/mobile-buttons-e2e-test.mjs`、`tests/mobile-auth-flow-test.mjs` | 已自动化（真实点击） |
| 手机端任务进度/分组折叠/终止任务 | `tabProgress`、任务卡 `data-page-task`、`data-group-toggle`/`data-group-expand`、`data-terminate` | 列表与详情同步；分组折叠/展开；取消不终止、确认调用接口并移除任务；概览/详情显示来源应用+工作区且不被时间文案挤压 | `tests/mobile-buttons-e2e-test.mjs`、`tests/mobile-a1-ui-test.mjs`、`tests/mobile-overview-test.mjs`、`tests/mobile-group-limit-test.mjs`、`tests/full-chain-test.mjs` | 已自动化（真实点击） |
| 手机端空态/刷新/增量同步 | 空态 `btn-refresh`/`btn-server-switch`、`headerRefreshBtn` | 刷新触发 `/api/v1/state`；空态提示不跳登录；增量状态与时钟一致 | `tests/mobile-buttons-e2e-test.mjs`、`tests/mobile-incremental-test.mjs`、`tests/mobile-clock-test.mjs` | 已自动化 |
| 手机端服务器配置入口 | 我的页 `meConfigBtn`；空态 `btn-server-switch` | 有 bridge 调 `reconfigure()` 停留任务页；无 bridge toast 提示且 token/视图不变 | `tests/mobile-buttons-e2e-test.mjs`、无 bridge 断言 | 已自动化 |
| 自动更新开关与检查更新交互 | 我的页 `autoUpdateToggle`、`checkUpdateBtn`、`#updateStatus` | 开关写原生/本地存储并持久化；检查中显示 checking；latest/available/downloading/permission/installing/error 回调文案、data-state、按钮恢复；无 bridge 提示网页版 | `tests/mobile-buttons-e2e-test.mjs`（142/0）、`tests/android-update-bridge-test.mjs` | 已自动化（页面真实点击 + 原生桥接） |
| Android 真实更新检查/下载/安装/自动检查 | `AndroidHost.checkUpdate()`、启动自动检查、`DownloadManager`、系统安装器 | 请求 GitHub Releases latest 并比较版本；开启自动更新时下载 APK、授权后拉起安装；关闭时只提示；6h 节流持久化；失败/无效响应有错误提示 | `tests/android-update-bridge-test.mjs`（111/0，含 javac/java 用例与退化突变）、模拟器 0.0.4→0.0.5 实测 | 已自动化 + 模拟器实测（下载/授权/安装/版本升级） |
| 桌面端更名与最近 10 个已完成面板 | `http://127.0.0.1:18741/` 标题/`.brand`；`data-role="completed-panel|completed-toggle|completed-body"`、`data-testid="completed-panel"` | 标题/品牌为「任务进度监控程序」；已完成面板默认收起、只取最近 10 个、文案 `已完成任务（最近 10 个 / 共 N 个）`、可展开/收起、无「其余全部」入口；无进行中任务时面板形态一致 | `tests/desktop-completed-limit-test.mjs`、`tests/time-consistency-test.mjs`、`tests/desktop-304-test.mjs`、`tests/manual-terminate-ui-test.mjs` | 已自动化（真实浏览器）+ 真实看板截图 `tmp/rename-evidence/desktop-board.png`、`desktop-completed-collapsed/expanded*.png` |
| 桌面/启动入口点击反馈与快捷方式更名 | 桌面 `任务进度监控程序（后台服务）.lnk`、`任务进度监控程序（进度页面）.lnk`；启动文件夹 `任务进度监控程序.lnk`；`launch-monitor-service.vbs`、`launch-monitor.vbs`、`打开进度窗口.cmd`、`launcher-feedback.ps1` | 双击不静默：弹窗置顶显示「已启动 / 已在运行 / 启动失败 / 已打开 / 已切换」；page 模式后台未运行时拉起 `monitor.mjs --open`；约 5 秒自动关闭；快捷方式目标/参数/描述/图标正确且旧 `.lnk` 已移除 | `tests/launcher-feedback-test.mjs`（8/8 真实子进程断言）、四类弹窗截图 `tmp/launch-feedback-evidence/` | 已自动化 + 弹窗实拍；已启动/启动失败通过隔离入口实测，未停生产实例；生产 PID 以 `tmp/final-evidence/` 实测记录为准 |
| 云端 desktopOnline 在线判定 | `cloud.mjs` `/api/v1/state`、`/api/v1/health`；环境变量 `MONITOR_DESKTOP_ONLINE_TIMEOUT_MS` | `lastSeenAt` 新鲜度默认 60s；全量/增量/unchanged 与 health 顶层带 `desktopOnline`；ETag 含在线位与 `lastSeenAt`，翻转/更新后旧 `If-None-Match` 不 304、状态不变可 304；重启从 `store.receivedAt` 恢复 | `tests/cloud-desktop-offline-test.mjs`、`tests/cloud-sync-test.mjs`、`tests/cloud-incremental-test.mjs`、`tests/full-chain-test.mjs` | 已自动化 + 生产部署后 `/api/v1/health` 实测 |
| 手机/平板端离线三态与最近 10 个已完成列表 | `mobile.html` 顶栏 `.status-line`/`.dot`；`#completedList`、`data-completed-toggle`、`data-completed-task`、`.completed-count` | 三态真实可见：在线 `已连接 · 最近在线 X`、离线有记录 `电脑端未运行 · 最近在线 X`、离线无记录 `电脑端未连接`；已完成列表最多 10 个、默认收起、展开保持、按更新时间倒序、选中高亮不等待轮询、随轮询更新；每项显示 `预估/补估 X 分 · 实际 Y 分`（缺失显示暂无预估/实际未知）；宽度 390 与平板 1024 均可用 | `tests/mobile-desktop-offline-ui-test.mjs`、`tests/mobile-completed-list-test.mjs`（26/0）、`tests/mobile-buttons-e2e-test.mjs`、`tests/mobile-a1-ui-test.mjs`、`tests/mobile-overview-test.mjs`、`tests/mobile-group-limit-test.mjs`、`tests/mobile-parity-test.mjs`、`tests/mobile-incremental-test.mjs`、`tests/mobile-clock-test.mjs` | 已自动化（真实浏览器）+ 截图 `tmp/offline-evidence/mobile-*.png`、`tablet-*.png` |
| Android 更名换图标与构建 | `android/AndroidManifest.xml` label、`android/res/mipmap-*/ic_launcher.png`、`android/make-icon.ps1`、`android/build.ps1` | 启动器/App Info 显示「任务进度监控程序」；5 密度图标为新蓝青进度环勾选图形；包名 `com.agentmonitor.app`、versionName `0.0.5`/versionCode `5` 不变；无旧品牌残留 | `tests/android-branding-test.mjs`、`node tests/android-update-bridge-test.mjs`、`node tests/android-auth-bridge-test.mjs`、`node tests/android-server-config-test.mjs`、`pwsh -NoProfile -File android/build.ps1`、`aapt2 dump badging` | 已自动化 + 模拟器 `qb33` 安装启动实拍 `tmp/rename-evidence/android-*.png`；未安装真机 |
| Android 服务器配置/证书固定/离线页 | 首次启动配置页、`AndroidHost.reconfigure()`/`retry()`、HTTPS 证书 pin | 仅接受 https 且补 `/monitor/`；证书不匹配 cancel；离线页可重试/重配；返回保留登录态 | `tests/android-server-config-test.mjs`（107/0） | 已自动化（静态 + 逻辑镜像用例） |
| Android 统一授权回调桥接 | `AndroidHost.beginUnifiedAuth()`、`agentmonitor://auth/callback` | 仅拉起 `authcenter://authorize`；冷启动/运行中回调均注入 JS；非回调 URL 不拦截 | `tests/android-auth-bridge-test.mjs`（50/0） | 已自动化（静态契约） |
| 进度任务/步骤/心跳/提醒/run 包装 | `scripts/progress.mjs` 各子命令；监控窗口 `GET /api/reminders` | 步骤状态与子步骤归属正确；心跳续命与老化恢复；guard 阻止未收尾提交；start 支持 `--app` 且能自动识别豆包工作 | `tests/progress-unified-cli-test.mjs`、`tests/progress-reminders-test.mjs`、`tests/progress-cli-test.mjs`、`tests/progress-heartbeat-test.mjs`、`tests/progress-update-test.mjs` | 已自动化 |
| Doubao Work hooks | 豆包工作个人插件 `doubao-work-plugin/com.doubao/hooks/hooks.json`；监控端 `POST /api/hooks/doubao-work`（`/api/hooks/<source>` 的别名） | 四事件写 runs 心跳并续命；Stop 后不再续命；未命中不落盘；会话切换旧 run 置 done；隐私字段不转发不落盘；插件→接口联合通过 | `tests/doubao-work-hooks-test.mjs`、`tests/doubao-work-plugin-test.mjs` | 已自动化；平台上传入口暂拒含 Hooks 包（见 feature Gotchas） |
| Trae CN Hooks 自动活动上报 | 全局 `%USERPROFILE%\.trae-cn\hooks.json`（`node scripts/install-hooks.mjs --app trae` 或 `scripts/install-trae-hooks.mjs` 写入）；`scripts/trae-hook.mjs`（`hook-bridge --source trae` 薄壳）；监控端 `POST /api/hooks/trae` | 真实 Trae 会话 `PreToolUse` 后监控窗口出现 `Trae · 调用工具`；`Stop` 后 run 变 done；安装器二次执行不重复；豆包端点回归正常 | `tests/trae-hooks-test.mjs`、`tests/trae-hook-script-test.mjs`、`tests/trae-hooks-install-test.mjs` | 自动化已覆盖；真实会话已验证 UserPromptSubmit/Stop 与看板展示，工具事件待新会话验收 |
| Hook 源注册表与通用上报通道 | `hooks/sources.mjs`；监控端 `POST /api/hooks/<source>`；`scripts/hook-bridge.mjs --source <id>`；`scripts/install-hooks.mjs --list / --app <id>` | 注册表字段完整且 `runPrefix` 唯一；原始事件经 `aliases` 解析为标准事件；未知 source 400 `unknown source`；别名响应 `source` 不变且带 `canonical`，run 记录含 `source`/`event`；桥接白名单与静默失败；安装器 `--list` 只读、`--app` 分发、未知 app 退出 1；豆包/Trae 回归全绿 | `tests/hook-registry-test.mjs`、`tests/generic-hook-endpoint-test.mjs`、`tests/hook-bridge-test.mjs`、`tests/install-hooks-test.mjs` | 已自动化：34/34、28/28、44/44、24/24，豆包/Trae 回归全绿 |
| 桌面看板时间口径/缓存/手动终止/多代理 | `http://127.0.0.1:18741/` 桌面看板 | 台账更新与最后活动区分；304 增量；多代理展示；终止交互 | `tests/time-consistency-test.mjs`、`tests/desktop-304-test.mjs`、`tests/multi-agent-display-test.mjs`、`tests/manual-terminate-ui-test.mjs` | 已自动化（UI 测试使用真实浏览器/运行时） |
| 云端中转/增量同步/推送 | `cloud.mjs` API + 本机推送 | ingest 鉴权/gzip；state 校验 token；增量同步与旧协议兼容 | `tests/cloud-sync-test.mjs`、`tests/cloud-incremental-test.mjs`、`tests/full-chain-test.mjs`、`tests/pusher-incremental-test.mjs`、`tests/pusher-legacy-test.mjs` | 已自动化 |
| 极速并行任务「极速」标签 | `progress.mjs start --fast`；`monitor.mjs` `/api/state` `fastParallel`/`displayTitle`；桌面 `.task-title`/`.done-row`、手机 `.ov-title`、平板 `.rail-title`/`.td-title`、已完成 `.completed-item-title` 的 `[data-role="fast-badge"]` | CLI 标记落盘；标题含「极速并行」或 `--fast` 均点亮；标题末尾「（极速并行）」展示时去掉；桌面/手机/平板/已完成行恰好一个「极速」，普通任务无标签、步骤行不重复、无「极速模式」、无横向溢出 | `tests/fast-badge-test.mjs`（49/0，真实 CLI+monitor+Chrome CDP） | 已自动化（真实浏览器）+ 截图 `tmp/fast-badge-evidence/desktop-1440x900.png`、`phone-390x844.png`、`tablet-1024x768.png` |
| 估时准确度：AI 轻量预估 + 动态进度校准 | `progress.mjs start ... --guess <分钟>`；`estimate.mjs` `aggregateStepEstimates`；`monitor.mjs` `/api/state` `aiEstimateMin`/`estimateFormulaMin`/`estimateAiWeight`/`estimatePaceFactor` | `--guess` 可选写入 `aiEstimateMin`，非法值失败；AI 按置信度加权融合（35% medium / 60% low）；已完成步骤实际超预估时按比例上调剩余 ETA；普通任务不受 AI 影响；历史列表显示预估/补估与实际 | `tests/estimate-accuracy-test.mjs`（20/0，真实 CLI+estimate+monitor）、`tests/estimate-confidence-test.mjs`（13/0）、`tests/mobile-completed-list-test.mjs`（26/0） | 已自动化（真实接口与浏览器）；待真实运行统计对比 |

## Features

- [Mobile progress and actions](./mobile-progress-and-actions.md) — login, task list/detail buttons, empty state, server config entry, update toggle/check, account actions.
- [Android shell and auto-update](./android-shell-and-update.md) — server config, pinned HTTPS/offline page, unified auth bridge, real check/download/install update flow and permission round trip.
- [Progress CLI and monitor](./progress-cli-and-monitor.md) — unified progress ledger, reminders, heartbeat, run wrapper, desktop board (new name + latest-10 completed panel), launcher click feedback and local monitor API.
- [Fast parallel badge](./fast-parallel-badge.md) — `--fast` marker, title suffix stripping, 极速 badge on desktop/mobile/tablet/completed lists, and keyword-trigger background-only launch guidance.
- [Doubao Work hooks](./doubao-work-hooks.md) — personal plugin hooks, activity endpoint, task matching, runs heartbeat and privacy allowlist.
- [Trae CN hooks](./trae-hooks.md) — native Trae hooks, installer into the global `hooks.json`, activity endpoint, task matching, runs heartbeat and privacy allowlist.
- [Hook source registry](./hook-source-registry.md) — `hooks/sources.mjs` single registry, canonical events and aliases, generic `POST /api/hooks/<source>` endpoint, `hook-bridge --source <id>`, `install-hooks` dispatch, and the five-step recipe for adding a new app.
- [Cloud sync and auth](./cloud-sync-and-auth.md) — cloud relay ingest/state, unified auth proxy, incremental sync and legacy pusher compatibility.