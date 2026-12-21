# 极速并行任务「极速」标签

用户明确要求极速并行时，任务标题后只显示一个琥珀色小标签「极速」，不显示「极速模式」等长文案；普通任务不显示标签，步骤行不重复显示；桌面端、手机端、平板端和已完成列表规则一致；标题里的「（极速并行）」后缀在展示时去掉，但原始 `title` 保留。`18741` 不通时关键词触发只启动后台监控服务，不自动打开前端页面；只有用户手动查看进度页面时才打开前端。

## Sub-features

- `scripts/progress.mjs start ... --fast` 写入任务级 `fastParallel: true`；普通任务不写。标题含「极速并行」也可识别。
- `monitor.mjs` 归一化输出 `fastParallel` 与 `displayTitle`（去掉末尾 `（极速并行）` 后缀）。
- `index.html` 主任务卡与已完成行显示 `<span class="fast-badge" data-role="fast-badge">极速</span>`。
- `mobile.html` 概览卡 `ov-title`、平板左列 `rail-title`、右侧详情 `td-title`、已完成列表 `completed-item-title` 使用同一规则。
- 用户级 Skill 约定：极速并行任务 `start` 加 `--fast`；`18741` 不通只运行 `launch-monitor-service.vbs`，不自动运行 `launch-monitor.vbs`。

## How to get to it (user POV)

1. 用户在对话中明确要求「极速并行 / 多 agent」时，助手以 `progress.mjs start "标题" ... --fast` 记任务。
2. 打开本地 `http://127.0.0.1:18741/` 看桌面任务卡与已完成列表；打开手机/平板页面看任务标题、详情标题和已完成列表。
3. 标题中带「（极速并行）」的历史任务也显示「极速」，标题正文不重复带括号后缀。

## Driving it with Chrome/CDP + real CLI/monitor

```powershell
node tests/fast-badge-test.mjs
```

测试使用临时 `QB_AGENT_MONITOR_DIR` 与动态端口真实启动 `progress.mjs` + `monitor.mjs`，在真实 Chrome CDP 下分别以 1440×900、390×844、1024×768 验收：

- CLI `--fast`、普通任务、标题识别、`displayTitle` 去后缀、monitor `/api/state` 字段。
- 桌面主任务/已完成行、手机概览/已完成列表、平板左列/详情标题均恰好一个小标签，文字严格为「极速」。
- 普通任务无标签；步骤行无标签；页面不出现「极速模式」；三端无横向溢出。
- 截图证据：`tmp/fast-badge-evidence/desktop-1440x900.png`、`phone-390x844.png`、`tablet-1024x768.png`。

回归命令：`node tests/progress-cli-test.mjs`、`node tests/progress-unified-cli-test.mjs`、`node tests/mobile-overview-test.mjs`、`node tests/mobile-completed-list-test.mjs`、`node tests/mobile-desktop-offline-ui-test.mjs`、`node tests/desktop-completed-limit-test.mjs`、`node tests/multi-agent-display-test.mjs`、`node tests/time-consistency-test.mjs`、`node tests/estimate-confidence-test.mjs`、`node tests/launcher-feedback-test.mjs`。

## Gotchas

- 只在展示层去掉后缀，`title` 原始值保持不变，避免破坏台账与云端同步兼容。
- 标签必须挂在任务标题旁，不要放进步骤行；`data-role="fast-badge"` 是测试与验收锚点。
- 标签与标题之间由 CSS `margin-left`/`gap` 分隔，`innerText` 可能没有空格，断言应分别校验标题正文与标签文字，不要依赖 `innerText` 中的空格。
- 仅标题含「极速并行」或显式 `fastParallel: true`/标签才点亮；不要用 summary 关键字推断，避免历史普通任务误显示。
- Skill 只启动后台服务，不自动打开前端页面；`launch-monitor.vbs` 仅在用户明确要求查看进度页面时使用。