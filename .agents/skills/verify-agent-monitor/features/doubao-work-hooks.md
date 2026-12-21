# 豆包工作 Hooks 自动活动上报

`doubao-work-plugin/` 是给豆包工作电脑版使用的个人插件包：只包含 `com.doubao/hooks/hooks.json` 与一个轻量 Node 上报脚本，在 `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` 时把会话活动 POST 到本机 monitor 的 `POST /api/hooks/doubao-work`。monitor 不新建任务台账，只把活动写入现有 `runs/<taskId>/doubao-work-<hash>.json` 心跳，因此复用「任务文件 mtime + 活跃 run 心跳」综合检测：进行中事件为任务续命，`Stop` 写 `done` 后不再续命，未命中任务时静默不落盘。

## Sub-features

- **四事件活动映射**：`UserPromptSubmit` → phase「豆包工作 · 接收任务」/`running`；`PreToolUse` →「豆包工作 · 调用工具」/`running`；`PostToolUse` →「豆包工作 · 工具完成」/`running`；`Stop` →「豆包工作 · 本轮结束」/`done`。run 记录 `agent: "豆包工作"`、`role: "doubao-work"`、`stepId` 取任务当前 `doing` 步骤。
- **任务匹配优先级**：`task_id`（仅现有非 terminated 任务）→ `session_id` 匹配任务 `conversation` 或 `.current-task.json` 的 `byConversation` → `cwd` 的 basename 等于 `task.project`（忽略大小写）或任务原始 `cwd` 的相等/父子目录（多候选取最近活动）→ 当前任务指针 `lastTaskId`（必须仍为 `planning/running/waiting/completing`）。未命中返回 `matched:false`，不建文件、不改台账。
- **会话切换防残留**：同一 session 改命中另一任务时，旧任务下的活跃 `doubao-work-<hash>` run 原子置 `done`（phase「豆包工作 · 会话已切换」）；`Stop` 会把该 session 在所有任务下的活跃 run 置 `done`。
- **隐私白名单**：插件脚本与 monitor 接口都只处理 `source/event/session_id/turn_id/agent_id/agent_type/cwd/tool_name/started_at/ended_at/runtime_type/permission_mode/model`；`prompt`、`tool_input`、`tool_response`、`last_assistant_message`、`tokens` 一律不转发、不存储、不回显。
- **插件包最小结构**：`plugin.json`（`name=agent-monitor-hooks`、`extensions.com.doubao` 显示名/描述/图标）、`project.json`（`publicationType=PERSONAL`、`resourceType=plugin`）、`com.doubao/assets/icon.png`、`com.doubao/hooks/hooks.json`、`com.doubao/hooks/scripts/report-activity.mjs`。`hooks.json` 四事件 Handler 均为 `type: "command"`、`async: true`、`timeout: 10`，`command` 用 `$PLUGIN_ROOT`，`commandWindows` 用 `%PLUGIN_ROOT%`，不依赖仓库绝对路径。
- **脚本容错**：只使用 Node 内置 `node:http`；stdin 非 JSON、缺 `session_id`/`hook_event_name`、monitor 未启动或 1200ms 超时都静默 `exit 0` 且 `stdout` 为空，不影响豆包工作主流程。

## How to get to it (user POV)

在豆包工作电脑版中加载（或预装）`agent-monitor-hooks` 个人插件后无需任何界面操作：每轮对话的输入提交、工具调用前后与本轮结束都会自动上报到本机监控服务（默认 `127.0.0.1:18741`）。桌面看板打开 `http://127.0.0.1:18741/` 时，命中任务的代理列表会出现「豆包工作」，活动阶段随事件更新；`Stop` 后该 run 标为完成，不再阻止任务按无活动口径判定「长时间无进展 / 已中断」。

若本机 monitor 尚未运行新代码，先重启监控服务（`launch-monitor.vbs` / `打开进度窗口.cmd`）再让豆包工作加载插件。

## Driving it with node + PowerShell

```powershell
cd D:\Code\Project\vibe\agent-monitor
node --check monitor.mjs
node --check doubao-work-plugin/com.doubao/hooks/scripts/report-activity.mjs
node tests/doubao-work-hooks-test.mjs   # 真实 monitor 子进程 + 临时台账：接口、匹配、续命、Stop、会话切换、插件→接口联合用例
node tests/doubao-work-plugin-test.mjs  # hooks.json/plugin.json 结构、四事件真实 stdin 上报、stub 校验白名单与容错
```

- 隔离测试自行启动动态端口的 monitor 子进程与临时目录，不触碰 18741 与生产台账，结束只清理自己创建的临时目录。
- 本机实测（不影响生产台账的只读校验可跳过；下列会向当前任务写入一条真实 `doubao-work-*` run 证据）：

```powershell
# 1) 重启本机 monitor 使新接口生效，确认 GET 返回 405
$p = (Get-NetTCPConnection -LocalPort 18741 -State Listen -ErrorAction SilentlyContinue).OwningProcess
if ($p) { Stop-Process -Id $p -Force; Start-Sleep -Milliseconds 800 }
Start-Process wscript.exe -ArgumentList "D:\Code\Project\vibe\agent-monitor\launch-monitor.vbs"
# 2) 用真实插件脚本模拟四事件（stdin 为 JSON），接口应 200 并在 runs/<当前任务>/ 写入 doubao-work-<sha1前12位>.json
'{"session_id":"probe","hook_event_name":"UserPromptSubmit","cwd":"D:\\Code\\Project\\vibe\\agent-monitor","prompt":"SECRET"}' |
  node doubao-work-plugin/com.doubao/hooks/scripts/report-activity.mjs
```

- 个人插件上传：`dbx upload --source personal --cwd D:\Code\Project\vibe\agent-monitor\doubao-work-plugin`。当前平台上传入口会以「当前上传入口不支持 Hooks……请使用支持 Hooks 的入口」拒绝含 `com.doubao/hooks/` 的包；该拒绝属于平台入口限制，**不要为了通过上传而删除 hooks 配置**，应保留插件包并在支持 Hooks 的豆包工作入口/版本加载。

## Gotchas

- **Stop 不等于会话关闭**：`Stop` 只表示当前轮结束；同一 session 下一条 `UserPromptSubmit` 会把同一 runId 重新写回 `running`，不要把它当成永久完成。
- **不要手写 runs/tasks JSON**：联调只用真实插件脚本或接口；测试与运行产生的 `runs/**` 已被 `.gitignore` 忽略，不留进仓库。
- **Hooks 配置生效时机**：豆包工作在一轮会话内固定 Hook 配置，修改 `hooks.json` 后需下轮/重新加载插件才生效。
- **命令环境**：Handler 工作目录是会话 `cwd`（如 `C:\Users\lenovo\Doubao\chats\<date>\<chat>` 或用户项目目录），脚本必须通过 `PLUGIN_ROOT` 定位；依赖 PATH 中的 `node`（本机为 Node 22，系统 PATH 可用）。
- **Windows 引号**：`commandWindows` 中 `%PLUGIN_ROOT%` 用双引号包住完整脚本路径，JSON 内反斜杠需转义为 `\\`。
- **匹配兜底会命中当前任务**：若无 `task_id`/`conversation`/`cwd` 项目匹配，接口会落到当前活跃任务指针；若正在看其他项目的豆包工作会话，可先在任务 `start` 时传 `--project`/`--conversation` 或 `task_id` 避免串台。
- **上传入口限制**：`dbx upload --source personal` 目前拒绝含 Hooks 的包（CLI 1.0.5 / 平台返回「当前上传入口不支持 Hooks」）；`doubao-work-plugin/.dbx/` 为本地同步目录，已被 `.gitignore` 忽略。