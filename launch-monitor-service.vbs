' 任务进度监控程序 —— 后台服务启动入口（无窗口、无黑框）。
' 隐藏调用 launcher-feedback.ps1 -Mode service：已运行提示“已在运行”，未运行则后台拉起并提示“已启动/启动失败”。
Option Explicit
Dim shell, scriptDir, cmd
Set shell = CreateObject("WScript.Shell")
scriptDir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & scriptDir & "launcher-feedback.ps1"" -Mode service"
shell.Run cmd, 0, False
