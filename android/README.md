# Agent 进度 Android 壳

纯命令行最小构建（aapt2 + javac + d8 + zipalign + apksigner），无需 Gradle / 联网。

## 构建命令

```powershell
$env:JAVA_HOME='<jdk>'
$env:ANDROID_HOME='<android-sdk>'
& pwsh -NoProfile -File <repo>\android\build.ps1
```

产物：`dist\agent-monitor.apk`（包名 `com.agentmonitor.app`，版本见 `version.txt`；`android/dist/` 不入库，安装包仅通过 GitHub Releases 附件发布）。

- 服务器地址不内置：App 首次启动显示配置界面，由用户输入并保存在本机（仅 https，路径以 `/monitor/` 结尾）；离线 / 证书失败页提供「重新配置服务器」入口。
- 内置固定证书：`server-cert.cer`；离线页：`assets\offline.html`。
- 签名 keystore 在仓库 `.local\agentmonitor.keystore`（本地私有，不入库）；`build.ps1` 只使用既有 keystore，不生成新密钥、不回显口令。
- 构建中间产物在 `.build\`，可随时删除，下次构建自动重建。

## WebView 桥接（`window.AndroidHost`）

- `reconfigure()` / `retry()`：打开应用内服务器配置页 / 重连上次服务器；配置页返回时保留 WebView 与登录态，地址未变不重载。网页端无 bridge 时点击“服务器配置”只显示轻提示，不跳登录页、不清登录态。
- `beginUnifiedAuth(webUrl, deepLink)`：优先拉起统一账号 App，失败返回 `false` 由网页走授权回退。
- `setAutoUpdate(enabled)` / `isAutoUpdateEnabled()`：持久化自动更新开关（SharedPreferences `agent_monitor_prefs` 的 `auto_update`，默认开启）；网页端同时写入 `localStorage`，初始化时以原生值为准。
- `checkUpdate()`：后台请求公开更新源 `https://api.github.com/repos/xf94666/agent-monitor/releases/latest`，解析 `tag_name` 与 `agent-monitor.apk` 附件并按版本号比较，结果经 Toast + 回调 `window.__agentMonitorOnUpdateCheck({ status, available, currentVersion, latestVersion, message })` 反馈。自动更新开启时发现新版本会用系统 `DownloadManager` 下载到应用专属下载目录，下载完成后拉起系统安装器；Android 8+ 未授权「安装未知应用」时先引导到系统授权页，返回后继续安装。启动时若开启自动更新且距上次检查超过 6 小时会自动检查；关闭自动更新时手动检查只提示发现新版本、不下载。网页端无 bridge 时提示“当前为网页版，请在 Android App 中检查更新”。
- 权限：`INTERNET`、`ACCESS_NETWORK_STATE`、`REQUEST_INSTALL_PACKAGES`（仅用于下载完成后安装更新 APK）。
