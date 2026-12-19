# Agent 进度 Android 壳

纯命令行最小构建（aapt2 + javac + d8 + zipalign + apksigner），无需 Gradle / 联网。

## 构建命令

```powershell
$env:JAVA_HOME='<jdk>'
$env:ANDROID_HOME='<android-sdk>'
& pwsh -NoProfile -File <repo>\android\build.ps1
```

产物：`dist\agent-monitor.apk`（包名 `com.agentmonitor.app`，版本见 `version.txt`；`android/dist/` 不入库，安装包仅通过 GitHub Releases 附件发布）。

- 服务器地址：`server.txt`；内置固定证书：`server-cert.cer`；离线页：`assets\offline.html`。
- 签名 keystore 在仓库 `.local\agentmonitor.keystore`（本地私有，不入库），缺失时由 `build.ps1` 自动生成，口令说明见 `.local\keystore.txt`。
- 构建中间产物在 `.build\`，可随时删除，下次构建自动重建。
