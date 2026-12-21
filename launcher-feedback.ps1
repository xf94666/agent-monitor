# 任务进度监控程序 —— 启动入口反馈脚本（无控制台闪烁，由 VBS/cmd 隐藏调用）。
# 两种模式：
#   service：探测本机监控服务，已运行则提示“已在运行”；未运行则隐藏拉起 node monitor.mjs 并轮询健康接口，提示“已启动/启动失败”。
#   page：服务未运行则先启动，再打开/聚焦页面，提示“已打开/已切换到页面”。
# 测试开关：-NoPopup 不弹窗；-EmitResult 向 stdout 输出确定的 JSON 结果；-NoBrowser 测试下跳过真实浏览器拉起。
param(
  [ValidateSet('service', 'page')][string]$Mode = 'service',
  [int]$Port = 18741,
  [string]$NodeExe = '',
  [string]$Root = '',
  [string]$MonitorScript = '',
  [int]$TimeoutSec = 8,
  [int]$PopupSeconds = 5,
  [switch]$NoPopup,
  [switch]$EmitResult,
  [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
# 默认相对于脚本自身定位仓库与 node，避免在脚本里写死本机绝对路径。
if (-not $Root) { $Root = $PSScriptRoot }
if (-not $NodeExe -and $env:AGENT_MONITOR_NODE) { $NodeExe = $env:AGENT_MONITOR_NODE }
# 让被捕获的 stdout 以 UTF-8 输出，避免中文在测试/子进程里乱码（弹窗走 COM 字符串，不受影响）。
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$AppName = '任务进度监控程序'
$AppId = 'agent-progress-monitor'

function Resolve-NodeExe {
  if ($NodeExe -and (Test-Path -LiteralPath $NodeExe)) { return $NodeExe }
  # 优先用户目录下持久安装的 workbuddy node（wscript 从 Explorer 启动时 PATH 可能与终端不同，避免选到随会话消失的运行时）。
  $versions = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
  if (Test-Path -LiteralPath $versions) {
    $cand = Get-ChildItem -LiteralPath $versions -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { Join-Path $_.FullName 'node.exe' } |
      Where-Object { Test-Path -LiteralPath $_ } |
      Select-Object -First 1
    if ($cand) { return $cand }
  }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Get-Health {
  param([int]$TargetPort)
  try {
    $r = Invoke-RestMethod -Uri ("http://127.0.0.1:" + $TargetPort + "/api/health") -TimeoutSec 2
    if ($r -and $r.app -eq $AppId) { return $r }
  } catch { }
  return $null
}

function Start-Monitor {
  param([string]$Node, [string]$Script, [switch]$Open)
  $env:QB_MONITOR_PORT = "$Port"
  $argList = @('"' + $Script + '"')
  if ($Open) { $argList += '--open' }
  $psi = Start-Process -FilePath $Node -ArgumentList $argList -WorkingDirectory $Root -WindowStyle Hidden -PassThru
  return $psi
}

# 置顶通知窗：即使浏览器/页面刚被聚焦到前台，也能保持最上层可见；约 5 秒自动关闭。
# 走 WinForms TopMost 窗体（DPI 缩放下仍可见）；极端失败时回退系统 Popup。
function Show-FeedbackPopup {
  param([string]$Text, [string]$Kind, [int]$Seconds = 5)
  try {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $isFail = ($Kind -eq 'FAILED')
    $form = New-Object System.Windows.Forms.Form
    $form.Text = $AppName
    $form.TopMost = $true
    $form.ShowInTaskbar = $false
    $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedDialog
    $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $form.MinimizeBox = $false
    $form.MaximizeBox = $false
    $form.BackColor = [System.Drawing.Color]::White
    $form.Width = 440
    $form.Height = 168
    $area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $form.Location = New-Object System.Drawing.Point(([Math]::Max($area.Left, $area.Right - $form.Width - 24)), ([Math]::Max($area.Top, $area.Bottom - $form.Height - 24)))
    $dot = New-Object System.Windows.Forms.Label
    $dot.Text = '●'
    $dot.ForeColor = if ($isFail) { [System.Drawing.Color]::FromArgb(220, 38, 38) } else { [System.Drawing.Color]::FromArgb(5, 150, 105) }
    $dot.Font = New-Object System.Drawing.Font('Segoe UI', 18, [System.Drawing.FontStyle]::Bold)
    $dot.AutoSize = $true
    $dot.Location = New-Object System.Drawing.Point(18, 42)
    $form.Controls.Add($dot)
    $title = New-Object System.Windows.Forms.Label
    $title.Text = $AppName
    $title.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 12, [System.Drawing.FontStyle]::Bold)
    $title.ForeColor = [System.Drawing.Color]::FromArgb(17, 24, 39)
    $title.AutoSize = $true
    $title.Location = New-Object System.Drawing.Point(56, 20)
    $form.Controls.Add($title)
    $body = New-Object System.Windows.Forms.Label
    $body.Text = $Text
    $body.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10.5)
    $body.ForeColor = [System.Drawing.Color]::FromArgb(55, 65, 81)
    $body.AutoSize = $false
    $body.Location = New-Object System.Drawing.Point(58, 56)
    $body.Size = New-Object System.Drawing.Size(356, 54)
    $form.Controls.Add($body)
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = [Math]::Max(1, $Seconds) * 1000
    $timer.Add_Tick({ $timer.Stop(); $form.Close() })
    $timer.Start()
    [void]$form.ShowDialog()
    $timer.Dispose(); $form.Dispose()
  } catch {
    try {
      $wsh = New-Object -ComObject WScript.Shell
      [void]$wsh.Popup($Text, [Math]::Max(1, $Seconds), $AppName, 0)
    } catch { }
  }
}
function Wait-Health {
  param([int]$TargetPort, [int]$Timeout)
  $deadline = (Get-Date).AddSeconds($Timeout)
  while ((Get-Date) -lt $deadline) {
    $h = Get-Health -TargetPort $TargetPort
    if ($h) { return $h }
    Start-Sleep -Milliseconds 250
  }
  return $null
}

$status = ''
$message = ''
$procPid = $null
$reason = ''

$script = if ($MonitorScript) { $MonitorScript } else { Join-Path $Root 'monitor.mjs' }
$node = Resolve-NodeExe

if ($Mode -eq 'service') {
  $h = Get-Health -TargetPort $Port
  if ($h) {
    $status = 'RUNNING'
    $procPid = $h.pid
    $message = "$AppName 已在运行（端口 $Port，PID $procPid）"
  } else {
    if (-not $node) {
      $status = 'FAILED'
      $reason = '找不到 node 可执行文件'
    } else {
      try {
        $proc = Start-Monitor -Node $node -Script $script
        $h = Wait-Health -TargetPort $Port -Timeout $TimeoutSec
        if ($h) {
          $status = 'STARTED'
          $procPid = $h.pid
          $message = "$AppName 已启动（端口 $Port）"
        } else {
          $status = 'FAILED'
          $reason = '健康接口未就绪（启动超时 ' + $TimeoutSec + ' 秒）'
          if ($proc -and $proc.HasExited) { $reason = '进程退出（退出码 ' + $proc.ExitCode + '）' }
        }
      } catch {
        $status = 'FAILED'
        $reason = $_.Exception.Message
      }
    }
    if ($status -eq 'FAILED') { $message = "$AppName 启动失败：$reason" }
  }
} else {
  $h = Get-Health -TargetPort $Port
  $startedHere = $false
  if (-not $h) {
    if (-not $node) {
      $status = 'FAILED'
      $reason = '找不到 node 可执行文件'
    } else {
      try {
        # page 模式若服务未运行：拉起时直接带 --open，由 monitor 自己打开页面（否则会只启服务不开页）。
        $proc = Start-Monitor -Node $node -Script $script -Open
        $h = Wait-Health -TargetPort $Port -Timeout $TimeoutSec
        if ($h) { $startedHere = $true }
        else {
          $status = 'FAILED'
          $reason = '健康接口未就绪（启动超时 ' + $TimeoutSec + ' 秒）'
          if ($proc -and $proc.HasExited) { $reason = '进程退出（退出码 ' + $proc.ExitCode + '）' }
        }
      } catch {
        $status = 'FAILED'
        $reason = $_.Exception.Message
      }
    }
  }

  if ($status -eq 'FAILED') {
    $message = "$AppName 启动失败：$reason"
  } elseif ($startedHere) {
    $status = 'OPENED'
    $procPid = $h.pid
    $message = "已打开$AppName 页面（端口 $Port）"
  } else {
    # 服务早已在运行：先尝试把已有窗口带到前台。
    $focused = $false
    try {
      $fr = Invoke-RestMethod -Method Post -Uri ("http://127.0.0.1:" + $Port + "/api/focus-window") -TimeoutSec 4
      $focused = [bool]($fr -and $fr.focused)
    } catch { }
    if ($focused) {
      $status = 'SWITCHED'
      $procPid = $h.pid
      $message = "已切换到$AppName 页面（端口 $Port）"
    } else {
      if (-not $NoBrowser) {
        try {
          $env:QB_MONITOR_PORT = "$Port"
          Start-Process -FilePath $node -ArgumentList @('"' + $script + '"', '--open') -WorkingDirectory $Root -WindowStyle Hidden
        } catch { }
      }
      $status = 'OPENED'
      $procPid = $h.pid
      $message = "已打开$AppName 页面（端口 $Port）"
    }
  }
}

if ($EmitResult) {
  $result = [pscustomobject]@{
    status  = $status
    message = $message
    port    = $Port
    pid     = $procPid
  }
  Write-Output ($result | ConvertTo-Json -Compress)
}

if (-not $NoPopup) {
  Show-FeedbackPopup -Text $message -Kind $status -Seconds $PopupSeconds
}

if ($status -eq 'FAILED') { exit 2 }
exit 0
