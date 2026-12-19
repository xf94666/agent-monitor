' Agent progress window launcher (no console window).
' Starts monitor.mjs in window-bound mode: closing the window stops the local service.
Option Explicit
Dim shell, nodeExe, monitorDir, monitorJs, cmd
Set shell = CreateObject("WScript.Shell")
monitorDir = "C:\Users\user\AppData\Local\Doubao\agent-monitor"
nodeExe = "C:\Users\user\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
monitorJs = monitorDir & "\monitor.mjs"
shell.CurrentDirectory = monitorDir
cmd = """" & nodeExe & """ """ & monitorJs & """ --tie-window --open"
shell.Run cmd, 0, False