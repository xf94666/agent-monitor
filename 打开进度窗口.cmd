@echo off
rem 任务进度监控程序 —— 进度页面入口；隐藏调用反馈脚本，避免控制台黑框。
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0launcher-feedback.ps1" -Mode page
endlocal
