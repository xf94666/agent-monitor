# Mobile progress and actions

The mobile page (`mobile.html`) lets a signed-in user read task progress and step details, switch tasks/tabs, refresh, manage the server/account, toggle auto-update, and check for updates, with visible feedback for every button.

## Sub-features

- `mobile-login` unified-account login and password fallback on the login page.
- `mobile-task-browse` progress overview, task switcher, group collapse/expand, detail panel and manual terminate.
- `mobile-desktop-presence` top-bar three computer states: `电脑端在线 · 最近在线 X` (online), `电脑端未运行 · 最近在线 X` (offline with prior record), `电脑端未连接` (offline, no record), with red dot/red bold treatment for offline; when the phone/tablet cannot reach the server it shows `无法连接服务器，正在重连…` plus banner `无法连接服务器，正在自动重连…`, which never means the computer is offline.
- `mobile-completed-list` latest-10 completed tasks list (sorted by update time desc, default collapsed, expand/collapse persisted across polls, selected highlight immediate, live updates, count text `最近 10 个 / 共 N 个`); on tablet the active rail and completed panel stack in the left column with no duplicate completed rows when all tasks finish.
- `mobile-empty-refresh` empty state, manual refresh and incremental/clock updates.
- `mobile-server-config` server configuration entry with native bridge or toast-only fallback.
- `mobile-update-settings` auto-update switch persistence and check-update status callbacks.
- `mobile-account-actions` switch account and logout.

## How to get to it (user POV)

- Open the served `mobile.html` in a 390×844 mobile browser viewport (and 1024×768 tablet width for the completed list); log in from the login form or unified login button. The login page heading and document title read「任务进度监控程序」.
- Read the top-bar connection state after login; open the collapsed `#completedList` panel via `data-completed-toggle`, expand/collapse it, and tap a completed row (`data-completed-task`) to select/highlight it without waiting for polling.
- Use the bottom tabs `进度` and `我的`; on the progress tab tap task cards, group headers, expand buttons, terminate controls and refresh.
- On `我的`, tap `服务器配置`, the `自动更新` switch, `检查更新`, `切换账号`, or `退出登录`.

## Driving it with tests/mobile-buttons-e2e-test.mjs

Preconditions:

- Repo root is `D:\Code\Project\vibe\agent-monitor`; Chrome is available to the test's CDP launcher.
- No production data/ports are needed; the test starts a dynamic-port stub server.

- **Full click-through.** Run `node tests/mobile-buttons-e2e-test.mjs`. Exit code 0; output `全按钮 E2E 汇总：PASS 142 / FAIL 0` and sections 1–5 all pass.
- **Update callback states.** In the `我的页` section, the test clicks `#checkUpdateBtn`, asserts `正在检查更新…` and `data-state=checking`, injects `window.__agentMonitorOnUpdateCheck` for `latest/available/downloading/permission/installing/error`, and checks `#updateStatus` text, `data-state` and button re-enable.
- **No-bridge fallback.** The same test removes `window.AndroidHost`, clicks `#meConfigBtn`/`#checkUpdateBtn`/空态 server switch, and asserts `#appToast`/网页版提示 while token and current view stay unchanged.
- **Baseline A1 UI.** Run `node tests/mobile-a1-ui-test.mjs`. Exit code 0; `PASS 59 / FAIL 0` including 我的页 auto-update switch and version text, 手机端隐藏概览代理标签与“参与代理”区块、保留旧版分开卡片布局、标题/连接文案/时间文案更新。
- **Adjacent regressions.** Run `node tests/mobile-overview-test.mjs`, `node tests/mobile-group-limit-test.mjs`, `node tests/mobile-parity-test.mjs`, `node tests/mobile-incremental-test.mjs`, `node tests/mobile-clock-test.mjs`; all exit 0.
- **Offline three-state UI.** Run `node tests/mobile-desktop-offline-ui-test.mjs` (exit 0, 32/0). Real Chrome + stub state drives online/offline-with-record/offline-no-record + server-unreachable; asserts exact copy, `.dot.offline`/`.status-line.offline` red bold style, tick refresh, non-boolean `desktopOnline` fallback (`lastSeenAt > 0` within 60s), and server-unreachable copy `无法连接服务器，正在重连…` + banner (never `连接断开` or `电脑端`). Proof: `tmp/offline-evidence/mobile-online-390x844.png`, `mobile-offline-390x844.png`, `mobile-norecord-390x844.png`, `mobile-server-unreachable-390x844.png`.
- **Latest-10 completed list.** Run `node tests/mobile-completed-list-test.mjs` (exit 0, 24/0). Asserts default collapsed, count `最近 10 个 / 共 14 个`, only latest 10 rows (14→5 excluded), update-time desc order, `data-completed-toggle` expand/collapse/re-expand, state preserved across polling, click selects/highlights immediately, live update keeps state; after finishing the active task it asserts the active rail shows `0 个进行中` + `暂无进行中任务` (no completed rows mixed in) and the completed panel counts `最近 10 个 / 共 16 个` and still collapses. At 1024×768 it also asserts the tablet two-column layout: left side stacks active rail + completed panel, right detail keeps full height (≥500px), completed list scrolls inside its 230px container. Screenshots: `tmp/offline-evidence/mobile-completed-collapsed-390x844.png`, `mobile-completed-expanded-390x844.png`, `mobile-completed-expanded-390x844-tall.png` (390×2600), `tablet-completed-expanded-1024x768.png` + `-tall.png` (1024×2200), `tablet-all-done-completed-expanded-1024x768.png`, `tablet-all-done-completed-collapsed-1024x768.png`.
- **Proof for UI changes.** For layout/copy changes, also capture a real Chrome/Android screenshot and inspect it; do not rely only on headless DOM assertions.

## Gotchas

- The page check-update timeout is 20 seconds to cover native network calls; a 5s timeout would falsely show `检查超时` before Android's callback.
- `mobile-responsive-ui-test.mjs` has a known HEAD baseline failure (46/8) at wide desktop widths; verify against a clean HEAD worktree before treating it as a regression.
- Clicking a button after deleting `window.AndroidHost` must not call `showLogin()` or clear the token; only a toast/status message should change.
- The task switcher and group state are local DOM state; reload the document with `navigateFresh()` when testing persistence of localStorage/bridge initialization.
- 手机宽度（≤599px）保持旧版精简布局：隐藏 `.ov-agents` 和 `.td-agents`，只保留概览卡、时间文案与分开的状态分组卡；平板/桌面（≥600px）继续展示代理标签与“参与代理”区块。
- 概览卡头部用 `.ov-workspace` 显示“来源应用 · 工作区”（例如 `豆包工作 · QuizBook`），来源应用 `.src-app` 字号更小、颜色更浅；详情元信息也在项目名前显示 `.src-app`。`sourceApp` 由 `progress start --app` 写入（缺省时自动识别豆包工作环境），老任务没有该字段时只显示工作区，不能把工作区名挤掉。
- Clicking a completed row calls `selectTask()`, which must also call `renderCompleted(...)`; otherwise the highlight lags until the next 2s poll (regression caught by `04 该列表项处于选中高亮`).
- The mobile page uses fixed-height inner scroll containers; a plain full-page screenshot clips the 10 completed rows. The test temporarily enlarges the viewport (390×2600 / 1024×2200) to prove all 10 rows and the absence of older rows.
- Offline with prior record must show `电脑端未运行 · 最近在线 X`, not `电脑端未连接`; only `lastSeenAt` absent/zero shows `电脑端未连接`. Keep the red dot + red bold status line for both offline states. Keep server-unreachable wording strictly `无法连接服务器…` (device↔server), never `连接断开` and never mentioning `电脑端`.
- Tablet ≥960px wraps the active rail and completed panel in `.side-col` (grid area `side`, left column), with `.detail-col` in grid area `detail`; `.side-col` is a flex column so completed sits directly under active tasks instead of being pushed to the bottom, and scrolls if content is long. Never restore the old fallback that copied all completed tasks into the active rail when no active task remains — that duplicated the completed list under the「进行中任务」heading and made the page look uncollapsible when everything finished.