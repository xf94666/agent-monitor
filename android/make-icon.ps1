# 生成「任务进度监控程序」启动图标。
# 设计：圆角方形蓝/青渐变底 + 白色进度环（约 75%）+ 白色勾选 + 两条白色进度条，
# 不使用旧钥匙图案。先在 1024 高分辨率画布绘制，再高质量缩放到各密度 PNG。
# 用法：pwsh -NoProfile -File <repo>\android\make-icon.ps1
# 产物：android\res\mipmap-{mdpi,hdpi,xhdpi,xxhdpi,xxxhdpi}\ic_launcher.png
#       48 / 72 / 96 / 144 / 192 px，PNG 抗锯齿、居中、清晰可辨。

Add-Type -AssemblyName System.Drawing

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

# 密度目录 -> 图标边长（px）
$densities = [ordered]@{
  'mdpi'    = 48
  'hdpi'    = 72
  'xhdpi'   = 96
  'xxhdpi'  = 144
  'xxxhdpi' = 192
}

function Add-RoundedRect {
  param(
    [System.Drawing.Drawing2D.GraphicsPath]$Path,
    [single]$X, [single]$Y, [single]$W, [single]$H, [single]$R
  )
  $d = $R * 2
  $Path.AddArc($X, $Y, $d, $d, 180, 90)
  $Path.AddArc($X + $W - $d, $Y, $d, $d, 270, 90)
  $Path.AddArc($X + $W - $d, $Y + $H - $d, $d, $d, 0, 90)
  $Path.AddArc($X, $Y + $H - $d, $d, $d, 90, 90)
  $Path.CloseFigure()
}

# 1) 高分辨率画布绘制
$S = 1024
$high = New-Object System.Drawing.Bitmap($S, $S)
$g = [System.Drawing.Graphics]::FromImage($high)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias

# 渐变底色：左上蓝 -> 右下青
$bgRect = New-Object System.Drawing.Rectangle(0, 0, $S, $S)
$bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
  $bgRect, [System.Drawing.Color]::FromArgb(255, 31, 111, 235),
  [System.Drawing.Color]::FromArgb(255, 20, 184, 196),
  [System.Drawing.Drawing2D.LinearGradientMode]::ForwardDiagonal)
$bgPath = New-Object System.Drawing.Drawing2D.GraphicsPath
Add-RoundedRect -Path $bgPath -X 0 -Y 0 -W $S -H $S -R 220
$g.FillPath($bgBrush, $bgPath)

# 进度环：轨道（半透白）+ 进度弧（白色，约 75%）
$cx = 512.0
$cy = 408.0
$ringR = 248.0
$ringW = 50.0
$trackPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(55, 255, 255, 255), $ringW)
$donePen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 255, 255), $ringW)
$donePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$donePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$ringRect = New-Object System.Drawing.RectangleF([single]($cx - $ringR), [single]($cy - $ringR), [single]($ringR * 2), [single]($ringR * 2))
$g.DrawEllipse($trackPen, $ringRect)
$g.DrawArc($donePen, $ringRect, -90, 270)

# 白色勾选（环内）
$checkPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 255, 255), 56)
$checkPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
$checkPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
$checkPen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
$checkPts = [System.Drawing.PointF[]]@(
  [System.Drawing.PointF]::new(352.0, 408.0),
  [System.Drawing.PointF]::new(466.0, 524.0),
  [System.Drawing.PointF]::new(672.0, 312.0)
)
$g.DrawLines($checkPen, $checkPts)

# 两条进度条（轨道半透白，填充白色）
$barX = 286.0
$barW = 452.0
$barH = 44.0
$barYs = @(704.0, 792.0)
$barFills = @(384.0, 226.0)
for ($i = 0; $i -lt $barYs.Count; $i++) {
  $by = $barYs[$i]
  $trackPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  Add-RoundedRect -Path $trackPath -X $barX -Y $by -W $barW -H $barH -R ($barH / 2)
  $g.FillPath((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(55, 255, 255, 255))), $trackPath)

  $fillW = $barFills[$i]
  $fillPath = New-Object System.Drawing.Drawing2D.GraphicsPath
  Add-RoundedRect -Path $fillPath -X $barX -Y $by -W $fillW -H $barH -R ($barH / 2)
  $g.FillPath((New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 255, 255))), $fillPath)
}

$g.Dispose()

# 2) 缩放到各密度并覆盖 ic_launcher.png
foreach ($dir in $densities.Keys) {
  $size = $densities[$dir]
  $outDir = Join-Path $root "res\mipmap-$dir"
  if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
  $out = Join-Path $outDir 'ic_launcher.png'

  $icon = New-Object System.Drawing.Bitmap($size, $size)
  $ig = [System.Drawing.Graphics]::FromImage($icon)
  $ig.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $ig.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $ig.DrawImage($high, 0, 0, $size, $size)
  $ig.Dispose()

  $icon.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $icon.Dispose()
  Write-Host "> $out ($size x $size)"
}

$high.Dispose()
