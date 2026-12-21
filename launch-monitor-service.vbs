' Agent progress monitor service launcher (background, no window, no page).
' Starts monitor.mjs as a resident local service; the page shortcut opens/focuses the UI.
Option Explicit
Dim shell, nodeExe, monitorDir, monitorJs, cmd
Set shell = CreateObject("WScript.Shell")
monitorDir = "D:\Code\Project\vibe\agent-monitor"
nodeExe = "C:\Users\lenovo\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
monitorJs = monitorDir & "\monitor.mjs"
shell.CurrentDirectory = monitorDir
cmd = """" & nodeExe & """ """ & monitorJs & """"
shell.Run cmd, 0, False