param(
  [string]$Title = "Agent 实时进度"
)
# Bring the existing monitor window to the foreground (handles hidden / minimized / background states).
# Output: NOT_FOUND (exit 1) or FOCUSED|<title>|visible=..|iconic=..|fg=True/False (exit 0 when foreground).
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MonitorWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int n);
  [DllImport("user32.dll")] static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint uFlags);

  public static string Focus(string title) {
    IntPtr found = IntPtr.Zero;
    string foundTitle = "";
    EnumWindows((h, l) => {
      int len = GetWindowTextLength(h);
      if (len <= 0) return true;
      var sb = new StringBuilder(len + 1);
      GetWindowText(h, sb, sb.Capacity);
      string t = sb.ToString();
      if (t == title || t.Contains(title)) { found = h; foundTitle = t; return false; }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return "NOT_FOUND";
    bool iconic = IsIconic(found);
    bool visible = IsWindowVisible(found);
    if (iconic) ShowWindow(found, 9);          // SW_RESTORE
    else if (!visible) ShowWindow(found, 5);   // SW_SHOW
    else ShowWindow(found, 1);                 // SW_SHOWNORMAL
    uint fgPid; uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
    uint cur = GetCurrentThreadId();
    bool attached = false;
    if (fgThread != 0 && fgThread != cur) attached = AttachThreadInput(cur, fgThread, true);
    SetWindowPos(found, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_TOPMOST, NOMOVE|NOSIZE|SHOWWINDOW
    SetWindowPos(found, new IntPtr(-2), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040); // HWND_NOTOPMOST
    BringWindowToTop(found);
    SetForegroundWindow(found);
    if (attached) AttachThreadInput(cur, fgThread, false);
    bool isFg = GetForegroundWindow() == found;
    return "FOCUSED|" + foundTitle + "|visible=" + visible + "|iconic=" + iconic + "|fg=" + isFg;
  }
}
"@
$res = [MonitorWin]::Focus($Title)
Write-Output $res
if ($res -eq 'NOT_FOUND') { exit 1 }
if ($res -match '\|fg=True$') { exit 0 }
Start-Sleep -Milliseconds 250
$res2 = [MonitorWin]::Focus($Title)
Write-Output $res2
if ($res2 -match '\|fg=True$') { exit 0 }
exit 2