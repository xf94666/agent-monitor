' 任务进度监控程序 —— 进度页面启动入口（无窗口、无黑框）。
' 隐藏调用 launcher-feedback.ps1 -Mode page：服务未运行先启动，再打开/聚焦页面，提示“已打开/已切换到页面”。
Option Explicit
Dim shell, scriptDir, cmd
Set shell = CreateObject("WScript.Shell")
scriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptDir & "launcher-feedback.ps1"" -Mode page"
shell.Run cmd, 0, False
