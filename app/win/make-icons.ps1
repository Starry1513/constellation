#Requires -Version 5.1
<#
  从高清源图 PNG 生成群星全套 Windows/Web 图标：
  - starry_512.png / apple-touch-icon.png / preview32.png / preview16.png
  - starry.ico（多尺寸 PNG 封装：16 / 24 / 32 / 48 / 64 / 128 / 256，适配 Win11 任务栏/高 DPI/资源管理器大图标）
  - starry_off_512.png / starry_off.ico（低饱和度暗灰离线态图标）
#>
param(
  [Parameter(Mandatory=$true)][string]$SourcePng,
  [Parameter(Mandatory=$true)][string]$IconsDir
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function New-SquircleBitmap([System.Drawing.Image]$src, [int]$size, [bool]$grayscale) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  try {
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    # 平滑圆角（约 22.5% 半径，对齐 macOS / Win11 图标比例）
    $pad = if ($size -ge 48) { [float]($size * 0.025) } else { 0.0 }
    $w = [float]($size - $pad * 2)
    $r = [float]($w * 0.225)
    $d = $r * 2
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc($pad, $pad, $d, $d, 180, 90)
    $path.AddArc($pad + $w - $d, $pad, $d, $d, 270, 90)
    $path.AddArc($pad + $w - $d, $pad + $w - $d, $d, $d, 0, 90)
    $path.AddArc($pad, $pad + $w - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    $g.SetClip($path)

    $dest = New-Object System.Drawing.Rectangle([int][Math]::Round($pad), [int][Math]::Round($pad), [int][Math]::Round($w), [int][Math]::Round($w))
    if ($grayscale) {
      $cm = New-Object System.Drawing.Imaging.ColorMatrix
      $cm.Matrix00 = 0.24; $cm.Matrix01 = 0.24; $cm.Matrix02 = 0.24
      $cm.Matrix10 = 0.48; $cm.Matrix11 = 0.48; $cm.Matrix12 = 0.48
      $cm.Matrix20 = 0.12; $cm.Matrix21 = 0.12; $cm.Matrix22 = 0.12
      $cm.Matrix33 = 0.88
      $ia = New-Object System.Drawing.Imaging.ImageAttributes
      $ia.SetColorMatrix($cm)
      $g.DrawImage($src, $dest, 0, 0, $src.Width, $src.Height, [System.Drawing.GraphicsUnit]::Pixel, $ia)
      $ia.Dispose()
    } else {
      $g.DrawImage($src, $dest)
    }

    # 玻璃微光外缘高光（仅 >= 32px）
    $g.ResetClip()
    if ($size -ge 32) {
      $penW = [Math]::Max(1.0, $size / 128.0)
      $penCol = if ($grayscale) { [System.Drawing.Color]::FromArgb(45, 255, 255, 255) } else { [System.Drawing.Color]::FromArgb(72, 224, 206, 255) }
      $pen = New-Object System.Drawing.Pen($penCol, [float]$penW)
      $g.DrawPath($pen, $path)
      $pen.Dispose()
    }
    $path.Dispose()
  } finally {
    $g.Dispose()
  }
  return $bmp
}

function Write-MultiSizeIco([System.Drawing.Image]$src, [string]$outPath, [bool]$grayscale) {
  $sizes = @(16, 24, 32, 48, 64, 128, 256)
  $frames = New-Object System.Collections.ArrayList
  foreach ($sz in $sizes) {
    $b = New-SquircleBitmap $src $sz $grayscale
    $ms = New-Object System.IO.MemoryStream
    $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $b.Dispose()
    [void]$frames.Add(@{ Size = $sz; Bytes = $ms.ToArray() })
    $ms.Dispose()
  }

  $fs = New-Object System.IO.FileStream($outPath, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    # ICONDIR header (6 bytes)
    $bw.Write([uint16]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]$frames.Count)
    $offset = 6 + (16 * $frames.Count)
    foreach ($f in $frames) {
      $dim = if ($f.Size -ge 256) { [byte]0 } else { [byte]$f.Size }
      $bw.Write($dim)          # width
      $bw.Write($dim)          # height
      $bw.Write([byte]0)       # color count
      $bw.Write([byte]0)       # reserved
      $bw.Write([uint16]1)     # planes
      $bw.Write([uint16]32)    # bpp
      $bw.Write([uint32]$f.Bytes.Length)
      $bw.Write([uint32]$offset)
      $offset += $f.Bytes.Length
    }
    foreach ($f in $frames) { $bw.Write($f.Bytes) }
  } finally {
    $bw.Dispose()
    $fs.Dispose()
  }
}

$img = [System.Drawing.Image]::FromFile($SourcePng)
try {
  New-Item -ItemType Directory -Force -Path $IconsDir | Out-Null

  # 在线彩色全套
  $b512 = New-SquircleBitmap $img 512 $false
  $b512.Save((Join-Path $IconsDir 'starry_512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $b512.Dispose()

  $b180 = New-SquircleBitmap $img 180 $false
  $b180.Save((Join-Path $IconsDir 'apple-touch-icon.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $b180.Dispose()

  $b32 = New-SquircleBitmap $img 32 $false
  $b32.Save((Join-Path $IconsDir 'preview32.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $b32.Dispose()

  $b16 = New-SquircleBitmap $img 16 $false
  $b16.Save((Join-Path $IconsDir 'preview16.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $b16.Dispose()

  Write-MultiSizeIco $img (Join-Path $IconsDir 'starry.ico') $false

  # 离线暗灰全套
  $bo512 = New-SquircleBitmap $img 512 $true
  $bo512.Save((Join-Path $IconsDir 'starry_off_512.png'), [System.Drawing.Imaging.ImageFormat]::Png)
  $bo512.Dispose()

  Write-MultiSizeIco $img (Join-Path $IconsDir 'starry_off.ico') $true

  Write-Host "✓ 已生成全套多尺寸图标至：$IconsDir"
} finally {
  $img.Dispose()
}
