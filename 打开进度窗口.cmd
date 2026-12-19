@echo off
setlocal
set "NODE=C:\Users\user\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
set "DIR=<repo>"
rem Window-bound mode: closing the progress window stops the local service; double-click again to reopen.
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%NODE%' -ArgumentList '%DIR%\monitor.mjs','--tie-window','--open' -WorkingDirectory '%DIR%' -WindowStyle Hidden"
endlocal