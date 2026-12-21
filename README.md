# Agent 实时进度（agent-monitor）

本机运行的「Agent 实时进度」监控看板 + 手机端在线版（统一账号登录 + Android WebView 套壳）。

## 组成

| 文件 | 作用 |
| --- | --- |
| `monitor.mjs` | 本机监控服务（默认 `http://127.0.0.1:18741`）：读取 `tasks/*.json` 等进度数据，提供桌面看板 `index.html`，并可选把状态快照推送到云端。 |
| `index.html` | 桌面端看板页面。 |
| `cloud.mjs` | 云端中转服务（默认 `127.0.0.1:18732`，由 Caddy 反代 `/monitor/*`）：接收本机推送的快照、校验统一账号 token 后返回状态、代理登录/登出/改密到 auth-center、托管 `mobile.html`。 |
| `mobile.html` | 手机端页面：统一账号登录 → 任务卡片列表，2 秒自动刷新，token 失效自动回登录页。 |
| `estimate.mjs` | 时间口径与进度估算逻辑。 |
| `scripts/` | 敏感信息扫描、Git hooks 安装、自动进度写入与命令包装。 |
| `.githooks/` | `pre-commit` / `pre-push` 质量钩子（不依赖 Harness）。 |
| `docs/hooks-and-progress.md` | 钩子与自动进度说明。 |
| `doubao-work-plugin/` | 豆包工作个人插件（Hooks：输入提交/工具调用前后/本轮结束自动上报活动到本机 monitor；无仓库绝对路径依赖）。 |
| `android/` | Android WebView 套壳工程（包名 `com.agentmonitor.app`，内置服务器证书；首次启动由用户输入并保存服务器地址，仅 https）。 |
| `tests/` | 自检测试。 |

## 本机运行

```powershell
node monitor.mjs            # 启动本机看板，默认 18741 端口
node cloud.mjs              # 本机试跑云端中转（需配 MONITOR_SYNC_KEY / MONITOR_AUTH_URL）
```

后台服务启动：`launch-monitor-service.vbs`；打开/切换页面：`launch-monitor.vbs`；聚焦窗口：`focus-monitor.ps1`；兼容命令：`打开进度窗口.cmd`。桌面快捷方式：`Agent 监控程序`（只启动后台服务）、`Agent 进度页面`（打开或切换到页面）。

### 开启云端推送

在环境变量或仓库根目录 `push.json` 里配置（`push.json` 已被 `.gitignore` 忽略，不入库）：

```json
{ "url": "https://<服务器>/monitor/api/v1/ingest", "key": "<MONITOR_SYNC_KEY>" }
```

环境变量优先：`QB_MONITOR_PUSH_URL`、`QB_MONITOR_PUSH_KEY`。推送行为：快照内容变化即 gzip POST，另有 20 秒心跳。

## 云端部署（阿里云 monitor.example.com）

- 代码：`/opt/agent-monitor/{cloud.mjs,mobile.html,data}`（属主 `quizbook:quizbook`）
- 服务：`agent-monitor-cloud.service`，`node /opt/agent-monitor/cloud.mjs`，监听 `127.0.0.1:18732`
  - 环境变量：`MONITOR_CLOUD_DATA=/opt/agent-monitor/data`、`MONITOR_AUTH_URL=http://127.0.0.1:18731`、`MONITOR_SYNC_KEY=<同步密钥>`
- 反代：Caddy 增加 `redir /monitor /monitor/ 308` 与 `handle_path /monitor/* { reverse_proxy 127.0.0.1:18732 }`
- 统一账号：在 auth-center 的 `auth.db` 中注册应用 `agent-monitor`（admin/member 角色 + 成员）

接口：

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/v1/ingest` | 本机推送快照，请求头 `X-Monitor-Key`（或 Bearer）须等于 `MONITOR_SYNC_KEY`，支持 `Content-Encoding: gzip`。 |
| `GET /api/v1/state` | 手机端拉取状态，`Authorization: Bearer <统一账号 token>`，经 auth-center `/api/v1/verify` 校验 `app=agent-monitor`。 |
| `/api/v1/auth/{login,logout,me,change-password,change-name,status}` | 代理到 auth-center，登录自动带上 `app=agent-monitor`。 |
| `GET /api/v1/health` | 健康检查（是否已有快照、任务数）。 |
| `GET /` | 手机端页面 `mobile.html`。 |

## Android 套壳

当前版本：`0.0.5`（versionCode `5`）。新增三端增量同步与统一进度 CLI、分级中断判定、桌面端与手机端手动终止，并补齐响应式布局与回归测试。

```powershell
$env:JAVA_HOME='<jdk>'; $env:ANDROID_HOME='<android-sdk>'
pwsh -NoProfile -File android\build.ps1
```

产物 `android\dist\agent-monitor.apk`（包名 `com.agentmonitor.app`），构建产物不入库，仅通过 GitHub Releases 附件发布；签名 keystore 在 `.local\`（不入库），脚本不生成新密钥。服务器地址由 App 首次启动时用户输入并保存在本机，不内置；内置固定证书 `android\server-cert.cer`，失败时展示 `android\assets\offline.html`（可重新配置服务器）。
本地验收留档：`tmp\shots\`（`01-login-390x844.png`、`02-login-error-390x844.png`、`03-tasks-390x844.png`、`04-tasks-refresh-390x844.png`、`05-expired-390x844.png`）与 `tmp\mobile-shots-result.json`，对应脚本 `tmp\mobile-shots.mjs`（Chrome 无头 + CDP，390x844 手机视口）。

## 钩子与自动进度

首次 clone 或换机器后启用 Git hooks（不依赖 Harness）：

```powershell
node scripts/install-git-hooks.mjs
```

- `pre-commit`：扫描暂存区公网 IP、私钥、常见 token 与 `server.txt`，命中即拒绝提交。
- `pre-push`：扫描已跟踪文件并运行 `tests/sensitive-scan-test.mjs`。
- 统一进度入口：`scripts/progress.mjs`（`start` / `step --agent` / `add-step --parent --agent` / `heartbeat --run --step --agent --phase [--status]` / `run -- <命令>` / `finish` / `current` / `guard`）；AI 不手写 `tasks/`、`runs/` 下的 JSON。`scripts/progress-update.mjs`、`scripts/run-with-progress.mjs` 仅保留兼容（Harness hook / 旧脚本转发壳）；长命令用 `progress.mjs run` 包装，自动写 `doing → done/blocked` 心跳。
- 时间语义：任务文件 mtime = 台账更新；runs 心跳 mtime = 最后活动（`lastActivityAt = max(任务文件 mtime, 全部 runs 心跳 mtime)`，用于展示/排序/45 秒无活动判定）；noProgress/stalled 由任务文件 mtime 与活跃心跳（非 done/completed/blocked/error/cancelled）续命；模型不写任何时间字段与 `estimateMin`。
- 手机端：“已连接 · 最近在线 X” 表示本机推送心跳（`lastSeenAt`）；“数据最后变化于 X” 表示快照内容最后变化（`syncedAt`）。
- 豆包工作自动活动：`doubao-work-plugin/` 个人插件通过 Hooks 在 `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` 时调用 `POST /api/hooks/doubao-work`，只写 `runs/<taskId>/doubao-work-<hash>.json` 心跳（只含白名单字段，不传 prompt/工具输入输出），复用现有台账+runs 综合检测。
- Trae CN 自动活动：`node scripts/install-trae-hooks.mjs` 把四条命令合并写入全局 `%USERPROFILE%\.trae-cn\hooks.json`（`scripts/trae-hook.mjs`），四个事件 POST 到 `POST /api/hooks/trae`，只写 `runs/<taskId>/trae-<hash>.json` 心跳；与豆包工作方案并存，需在 Trae「设置 > Hooks」启用并选「本地自动运行」，详见 [`docs/hooks-and-progress.md` §2.8](docs/hooks-and-progress.md)。
- 多软件扩展：所有软件的差异集中在 `hooks/sources.mjs` 注册表，监控端只提供通用端点 `POST /api/hooks/<source>`（`/api/hooks/doubao-work`、`/api/hooks/trae` 是其别名），桥接用 `node scripts/hook-bridge.mjs --source <id>`，安装/查看用 `node scripts/install-hooks.mjs --list|--app <id>`；**新增软件只加注册表配置，不改监控端**，详见 [`docs/hooks-and-progress.md` §2.9](docs/hooks-and-progress.md)。
- 说明与限制见 `docs/hooks-and-progress.md`。

## 测试

```powershell
node tests/cloud-sync-test.mjs        # 云端中转全部接口自检（本地假账号中心 + 真实 cloud.mjs 子进程）
node tests/sensitive-scan-test.mjs    # 敏感信息扫描器自检（公网 IP/私钥/token/server.txt）
node tests/progress-update-test.mjs   # 自动进度写入与命令包装自检（兼容壳）
node tests/progress-unified-cli-test.mjs  # 统一 CLI：步骤/子步骤/心跳/run 包装自检
node tests/multi-agent-display-test.mjs    # 多代理、心跳老化与恢复、桌面/手机展示自检
node tests/time-consistency-test.mjs  # 桌面看板时间口径自检
node tests/mobile-a1-ui-test.mjs      # 手机端 A1 界面真实浏览器验收（含分组折叠/展开）
node tests/mobile-buttons-e2e-test.mjs  # 手机端全部页面按钮真实点击端到端测试
node tests/android-auth-bridge-test.mjs # Android 统一授权与回调桥接静态自检
node tests/android-update-bridge-test.mjs # Android 真实自动更新链路/桥接/防占位审计与手机端反馈自检
node --check monitor.mjs; node --check cloud.mjs
```

## 约定

- 运行数据不入库：`tasks/`、`tmp/`、`profile/`、`previews/`、`observations.json`、`heartbeat.json`、`push.json`、`.local/`、`*.log`、`*.png`。
- 不存密码、不存用户：云端中转只做 token 校验与转发，账号数据都在 auth-center。