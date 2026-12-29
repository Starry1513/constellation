#Requires -Version 5.1
<#
  群星 Constellation · Windows 原生桌面壳一键编译脚本
  - 使用 Windows 自带 .NET Framework 4.8 csc.exe（零额外依赖，无需安装 Visual Studio / .NET SDK）
  - 可选：若传入 -IconPng <png路径>，自动生成带圆角方圆蒙版的多尺寸 starry.ico（16/24/32/48/64/128/256）与离线版 starry_off.ico
  - 输出：constellation\群星.exe（对标 Mac 版 app/mac/build.sh → 群星.app）
#>
param(
  [string]$IconPng = '',
  [switch]$Run
)
$ErrorActionPreference = 'Stop'
$Here = $PSScriptRoot
$Root = Split-Path (Split-Path $Here -Parent) -Parent
$Fw   = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$Csc  = Join-Path $Fw 'csc.exe'
$Wpf  = Join-Path $Fw 'WPF'
$Wv2  = Join-Path $Root 'app\webview2'
$Ico  = Join-Path $Root 'ui\icons\starry.ico'
$Out  = Join-Path $Root '群星.exe'
$Man  = Join-Path $Here 'app.manifest'
$Src  = Join-Path $Here 'Main.cs'

if (-not (Test-Path $Csc)) { throw "找不到 .NET Framework 4.8 编译器：$Csc" }
if (-not (Test-Path $Src)) { throw "找不到源码：$Src" }

# 若提供了新图标 PNG，先自动裁成 Apple/Win11 圆角方圆并生成多尺寸 ICO + PNG
if ($IconPng -and (Test-Path $IconPng)) {
  Write-Host "→ 从图像生成多尺寸群星图标：$IconPng"
  $genScript = Join-Path $Here 'make-icons.ps1'
  & $genScript -SourcePng $IconPng -IconsDir (Join-Path $Root 'ui\icons')
}

# 如果旧的 群星.exe 正在运行，先温和结束避免文件被占用
$running = Get-Process -Name '群星' -ErrorAction SilentlyContinue
if ($running) {
  Write-Host '→ 停止正在运行的旧版 群星.exe…'
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 600
}

$args = @(
  '/nologo',
  '/target:winexe',
  '/platform:x64',
  '/optimize+',
  '/utf8output',
  "/out:$Out",
  "/win32manifest:$Man",
  "/r:$Fw\System.dll",
  "/r:$Fw\System.Core.dll",
  "/r:$Fw\System.Drawing.dll",
  "/r:$Fw\System.Windows.Forms.dll",
  "/r:$Fw\System.Web.Extensions.dll",
  "/r:$Fw\System.Xml.dll",
  "/r:$Fw\System.Xaml.dll",
  "/r:$Wpf\WindowsBase.dll",
  "/r:$Wpf\PresentationCore.dll",
  "/r:$Wpf\PresentationFramework.dll"
)
if (Test-Path $Ico) { $args += "/win32icon:$Ico" }
$wvCore = Join-Path $Wv2 'Microsoft.Web.WebView2.Core.dll'
$wvForm = Join-Path $Wv2 'Microsoft.Web.WebView2.WinForms.dll'
if ((Test-Path $wvCore) -and (Test-Path $wvForm)) {
  $args += '/define:HAS_WEBVIEW2'
  $args += "/r:$wvCore"
  $args += "/r:$wvForm"
}
$args += $Src

Write-Host '→ 编译 群星.exe…'
& $Csc @args
if ($LASTEXITCODE -ne 0) { throw "csc 编译失败（退出码 $LASTEXITCODE）" }

$fi = Get-Item $Out
Write-Host ("✓ 编译成功：{0} ({1:N1} KB)" -f $fi.FullName, ($fi.Length / 1KB))

# 更新项目目录快捷方式指向 群星.exe
try {
  $lnk = Join-Path $Root '群星.lnk'
  $ws = New-Object -ComObject WScript.Shell
  $sc = $ws.CreateShortcut($lnk)
  $sc.TargetPath = $Out
  $sc.Arguments = ''
  $sc.WorkingDirectory = $Root
  $sc.IconLocation = "$Out,0"
  $sc.Description = '群星 Constellation'
  $sc.Save()
} catch { }

if ($Run) {
  Write-Host '→ 启动 群星.exe…'
  Start-Process -FilePath $Out -WorkingDirectory $Root
}
