#Requires -Version 5.1
<#
  群星 Constellation · 桌面端
  - 右下角托盘常驻；左键点星星 = 弹出/收起面板，右键 = 菜单
  - 自动在后台拉起中台（node hub.js），挂了自动重启；退出时一起关掉
  - 面板是无边框的 WebView2 窗口：Windows 11 上用系统亚克力磨砂（真的透出桌面），不支持时退回普通深色背景
  - 双击 群星.vbs 启动；再次双击只会把面板叫出来
#>
$ErrorActionPreference = 'Continue'
$App  = $PSScriptRoot
$Root = Split-Path $App -Parent
$Data = Join-Path $Root 'data'
New-Item -ItemType Directory -Force -Path $Data | Out-Null
$LogFile = Join-Path $Data 'app.log'
function Log([string]$m) { try { Add-Content -LiteralPath $LogFile -Value ((Get-Date -Format 'MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { } }
$PanelCmd = Join-Path $Data 'panel.cmd'
$ToastCmd = Join-Path $Data 'toast.cmd'

# ---------- 单实例：已经在跑就只叫出面板 ----------
$mutex = New-Object System.Threading.Mutex($false, 'Local\StarryConstellationApp')
if (-not $mutex.WaitOne(0)) { try { [IO.File]::WriteAllText($PanelCmd, 'show') } catch { }; exit }
Log '---- 群星启动 ----'

# ---------- Win32 / 窗体 ----------
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System; using System.Drawing; using System.Windows.Forms; using System.Runtime.InteropServices;
public static class Native {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [StructLayout(LayoutKind.Sequential)] public struct MARGINS { public int l, r, t, b; }
  [DllImport("dwmapi.dll")] public static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref MARGINS m);
  public static void Attr(IntPtr h, int a, int v) { DwmSetWindowAttribute(h, a, ref v, 4); }
  public static void Extend(IntPtr h, int all) { MARGINS m = new MARGINS(); m.l = all; m.r = all; m.t = all; m.b = all; DwmExtendFrameIntoClientArea(h, ref m); }
}
// 无边框但保留系统窗口框架：这样才有 Win11 的圆角、阴影和亚克力背景
public class GlassForm : Form {
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0083 && m.WParam != IntPtr.Zero) { m.Result = IntPtr.Zero; return; }   // WM_NCCALCSIZE：整窗都是内容区
    if (m.Msg == 0x0084) { m.Result = (IntPtr)1; return; }                                 // WM_NCHITTEST：不能拖拽缩放
    base.WndProc(ref m);
  }
  protected override CreateParams CreateParams { get { CreateParams cp = base.CreateParams; cp.ExStyle |= 0x80; return cp; } } // 工具窗口：不进任务栏
}
"@
try { [Native]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { }
[System.Windows.Forms.Application]::EnableVisualStyles()
$Scale = [Math]::Max(1.0, [Native]::GetDpiForSystem() / 96.0)

# ---------- 中台（node hub.js）托管 ----------
$Port = 8787
try { $Port = [int]((Get-Content (Join-Path $Root 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json).http.port) } catch { }
$Base = "http://127.0.0.1:$Port"
$Node = $null
$cmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($cmd) { $Node = $cmd.Source }
if (-not $Node) { foreach ($p in @("$env:ProgramFiles\nodejs\node.exe", "${env:ProgramFiles(x86)}\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) { if (Test-Path $p) { $Node = $p; break } } }

function Hub-Alive {
  try { $r = [Net.WebRequest]::Create("$Base/api/settings"); $r.Timeout = 1200; $r.Proxy = $null; $x = $r.GetResponse(); $x.Close(); return $true } catch { return $false }
}
$script:hubProc = $null
$script:hubStarts = @()
function Start-Hub {
  if (Hub-Alive) { return }
  if (-not $Node) { Log '找不到 node.exe'; return }
  # 端口被旧版中台（或别的 node）占着 → 结束它，换成这一版（用 netstat 绕开 WMI，避免系统 WMI 卡顿时拖死托盘）
  try {
    $line = (netstat -ano -p TCP | Select-String -Pattern ":$Port\s+\S+\s+LISTENING\s+(\d+)\s*$" | Select-Object -First 1)
    $owner = if ($line) { [int]$line.Matches[0].Groups[1].Value } else { 0 }
    if ($owner) { $op = Get-Process -Id $owner -ErrorAction SilentlyContinue; if ($op -and $op.ProcessName -eq 'node') { Log "结束占用端口的旧中台 pid=$owner"; Stop-Process -Id $owner -Force; Start-Sleep -Milliseconds 600 } }
  } catch { }
  # 1 分钟内连续崩 5 次就不再拉，避免死循环
  $script:hubStarts = @($script:hubStarts | Where-Object { ((Get-Date) - $_).TotalSeconds -lt 60 }) + (Get-Date)
  if ($script:hubStarts.Count -gt 5) { Log '中台反复崩溃，暂停自动重启'; return }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/d /s /c ""' + $Node + '" hub.js > "' + (Join-Path $Root 'hub.log') + '" 2>&1"'
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $script:hubProc = [Diagnostics.Process]::Start($psi)
  Log "中台已启动 pid=$($script:hubProc.Id)"
}
function Stop-Hub {
  if ($script:hubProc -and -not $script:hubProc.HasExited) {
    try { Stop-Process -Id $script:hubProc.Id -Force -ErrorAction SilentlyContinue } catch { }
  }
  # 同步清理监听该端口的 node 子进程，避免 taskkill /T 在部分机器上卡死
  try {
    $line = (netstat -ano -p TCP | Select-String -Pattern ":$Port\s+\S+\s+LISTENING\s+(\d+)\s*$" | Select-Object -First 1)
    $owner = if ($line) { [int]$line.Matches[0].Groups[1].Value } else { 0 }
    if ($owner) {
      $op = Get-Process -Id $owner -ErrorAction SilentlyContinue
      if ($op -and $op.ProcessName -eq 'node') { Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue }
    }
  } catch { }
  if ($script:hubProc) { Log '中台已停止' }
  $script:hubProc = $null
}
function Api([string]$path, $body) {
  $req = [Net.HttpWebRequest]::Create("$Base$path")
  $req.Proxy = $null; $req.Timeout = 3000; $req.ReadWriteTimeout = 3000
  if ($null -ne $body) {
    $req.Method = 'POST'; $req.ContentType = 'application/json; charset=utf-8'
    $req.Headers.Add('X-Starry', '1')
    $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress -Depth 6))
    $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
  }
  $resp = $req.GetResponse()
  try {
    $sr = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
    return $sr.ReadToEnd()
  } finally { $resp.Close() }
}
function Act([string]$adapter, [string]$action, [string]$device, [hashtable]$extra) {
  $a = @{}; if ($device) { $a.device = $device }; if ($extra) { foreach ($k in $extra.Keys) { $a[$k] = $extra[$k] } }
  try {
    $r = Api '/api/action' @{ adapter = $adapter; action = $action; args = $a } | ConvertFrom-Json
    if ($r.ok) { if ($r.result -is [string] -and $r.result.Length -lt 120) { $tray.ShowBalloonTip(2500, '群星', $r.result, 'Info') } }
    else { $tray.ShowBalloonTip(4000, '群星', [string]$r.error, 'Warning') }
  } catch { $tray.ShowBalloonTip(3000, '群星', '中台没有响应，正在重启…', 'Warning'); Start-Hub }
}

# ---------- 设置（和网页共用 data\settings.json） ----------
$SetFile = Join-Path $Data 'settings.json'
function Get-Settings {
  $d = @{ size = 'normal'; autoHide = $true; topmost = $true; bg = 'acrylic' }
  if (Test-Path $SetFile) { try { $j = Get-Content $SetFile -Raw -Encoding UTF8 | ConvertFrom-Json; foreach ($p in $j.PSObject.Properties) { $d[$p.Name] = $p.Value } } catch { } }
  return $d
}
$script:setStamp = $null

# ---------- 托盘图标：画一颗星 ----------
function New-StarIcon([System.Drawing.Color]$c) {
  $bmp = New-Object Drawing.Bitmap 32, 32
  $g = [Drawing.Graphics]::FromImage($bmp); $g.SmoothingMode = 'AntiAlias'
  $pts = New-Object 'Drawing.PointF[]' 10
  for ($i = 0; $i -lt 10; $i++) {
    $r = if ($i % 2 -eq 0) { 14.5 } else { 6.2 }
    $a = -[Math]::PI / 2 + $i * [Math]::PI / 5
    $pts[$i] = New-Object Drawing.PointF ([float](16 + $r * [Math]::Cos($a))), ([float](17 + $r * [Math]::Sin($a)))
  }
  $g.FillPolygon((New-Object Drawing.SolidBrush $c), $pts)
  $g.Dispose()
  return [Drawing.Icon]::FromHandle($bmp.GetHicon())
}
# 群星图标：ui\icons\starry.ico（中台连上）/ starry_off.ico（没连上）；文件不在就用画的星星
function Get-StarryIcon([string]$name, [System.Drawing.Color]$c) {
  $f = Join-Path $Root ("ui\icons\" + $name + ".ico")
  if (Test-Path $f) { try { return New-Object Drawing.Icon($f, [Windows.Forms.SystemInformation]::SmallIconSize) } catch { } }
  return New-StarIcon $c
}
$IconOk  = Get-StarryIcon 'starry' ([Drawing.Color]::FromArgb(255, 217, 138))
$IconOff = Get-StarryIcon 'starry_off' ([Drawing.Color]::FromArgb(130, 138, 160))

# 群星文件夹里放一个带图标的「群星」快捷方式，可以拖到桌面 / 任务栏 / 开始菜单
try {
  $lnk = Join-Path $Root '群星.lnk'; $ico = Join-Path $Root 'ui\icons\starry.ico'
  if ((Test-Path $ico) -and -not (Test-Path $lnk)) {
    $ws = New-Object -ComObject WScript.Shell; $sc = $ws.CreateShortcut($lnk)
    $sc.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
    $sc.Arguments = '"' + (Join-Path $Root '群星.vbs') + '"'
    $sc.WorkingDirectory = $Root; $sc.IconLocation = "$ico,0"; $sc.Description = '群星 Constellation'
    $sc.Save()
  }
} catch { Log ('快捷方式：' + $_.Exception.Message) }

$tray = New-Object Windows.Forms.NotifyIcon
$tray.Icon = $IconOff
$tray.Text = '群星 · 启动中'
$tray.Visible = $true

# ---------- 面板窗口 ----------
$form = New-Object GlassForm
$form.FormBorderStyle = 'Sizable'
$form.ControlBox = $false
$form.Text = '群星'
try { $form.Icon = New-Object Drawing.Icon((Join-Path $Root 'ui\icons\starry.ico'), 32, 32) } catch { }
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.BackColor = [Drawing.Color]::Black
$form.AutoScaleMode = 'None'

function Place-Panel {
  $s = Get-Settings
  $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $w = 430; $h = 760
  if ($s.size -eq 'large') { $w = 560; $h = 880 }
  $w = [int]($w * $Scale); $h = [int][Math]::Min($h * $Scale, $wa.Height - 24 * $Scale)
  $m = [int](12 * $Scale)
  $form.SetBounds($wa.Right - $w - $m, $wa.Bottom - $h - $m, $w, $h)
  $form.TopMost = [bool]$s.topmost
}
function Apply-Backdrop {
  if (-not $form.IsHandleCreated) { return }
  $h = $form.Handle; $s = Get-Settings
  [Native]::Attr($h, 20, 1)        # 深色模式
  [Native]::Attr($h, 33, 2)        # 圆角
  if ($s.bg -eq 'acrylic') { [Native]::Extend($h, -1); [Native]::Attr($h, 38, 3) }   # 系统亚克力
  else { [Native]::Extend($h, 0); [Native]::Attr($h, 38, 1) }
}
$script:hiddenAt = [DateTime]::MinValue
function Show-Panel {
  Place-Panel
  $form.Show(); Apply-Backdrop
  $form.Activate(); [Native]::SetForegroundWindow($form.Handle) | Out-Null
  if ($script:wv -and $script:wv.CoreWebView2) { try { $script:wv.CoreWebView2.PostWebMessageAsString('shown') } catch { } }
}
function Hide-Panel { $script:hiddenAt = Get-Date; $form.Hide() }
function Toggle-Panel {
  if ($form.Visible) { Hide-Panel }
  elseif (((Get-Date) - $script:hiddenAt).TotalMilliseconds -gt 350) { Show-Panel }   # 刚因为点托盘失焦收起的，这次不再弹
}
$form.add_Deactivate({ if ((Get-Settings).autoHide) { Hide-Panel } })
$form.add_FormClosing({ param($s, $e) if ($e.CloseReason -eq 'UserClosing') { $e.Cancel = $true; Hide-Panel } })

# ---------- WebView2 ----------
$script:wv = $null
$script:fallback = $false
$wvDir = Join-Path $App 'webview2'
function Open-InBrowser {
  foreach ($p in @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Google\Chrome\Application\chrome.exe")) {
    if (Test-Path $p) { Start-Process $p -ArgumentList "--app=$Base/", '--window-size=460,820'; return }
  }
  Start-Process "$Base/"
}
try {
  Add-Type -Path (Join-Path $wvDir 'Microsoft.Web.WebView2.Core.dll')
  Add-Type -Path (Join-Path $wvDir 'Microsoft.Web.WebView2.WinForms.dll')
  [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::SetLoaderDllFolderPath($wvDir)
  $wv = New-Object Microsoft.Web.WebView2.WinForms.WebView2
  $cp = New-Object Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties
  $cp.UserDataFolder = Join-Path $Data 'webview'
  $wv.CreationProperties = $cp
  $wv.DefaultBackgroundColor = [Drawing.Color]::Transparent
  $wv.Dock = 'Fill'
  $form.Controls.Add($wv)
  $wv.add_CoreWebView2InitializationCompleted({
    param($s, $e)
    if (-not $e.IsSuccess) { Log ('WebView2 初始化失败：' + $e.InitializationException); $script:fallback = $true; return }
    $c = $script:wv.CoreWebView2
    $c.Settings.IsStatusBarEnabled = $false
    $c.Settings.IsZoomControlEnabled = $false
    $c.add_NewWindowRequested({ param($s2, $e2) $e2.Handled = $true; Start-Process $e2.Uri })
    $c.add_WebMessageReceived({
      param($s2, $e2)
      $m = ''; try { $m = $e2.TryGetWebMessageAsString() } catch { }
      switch ($m) {
        'hide'     { Hide-Panel }
        'settings' { $script:setStamp = $null }
        'browser'  { Open-InBrowser }
      }
    })
    $c.add_NavigationCompleted({ param($s2, $e2) if (-not $e2.IsSuccess) { $script:navRetry = Get-Date } })
    Log 'WebView2 就绪'
  })
  $script:wv = $wv
  Log 'WebView2 已加载'
} catch {
  Log ('WebView2 加载失败，改用浏览器窗口：' + $_.Exception.Message)
  $script:fallback = $true
}
$script:navRetry = $null
$script:loaded = $false
function Load-Page {
  if ($script:wv) { $script:wv.Source = [Uri]("$Base/?app=1&t=" + [DateTime]::Now.Ticks); $script:loaded = $true }
}

# ---------- 右键菜单 ----------
$menu = New-Object Windows.Forms.ContextMenuStrip
function Add-Item([string]$text, [scriptblock]$fn) { $i = $menu.Items.Add($text); $i.add_Click($fn); return $i }
Add-Item '打开面板' { Show-Panel } | Out-Null
Add-Item '群星音乐' { Start-Process "$Base/music" } | Out-Null
$menu.Items.Add('-') | Out-Null
Add-Item '本机终端' { Act 'system' 'terminal' $null @{ kind = 'pc' } } | Out-Null
Add-Item '平板 root 终端' { Act 'system' 'terminal' 'pad' @{ kind = 'root' } } | Out-Null
Add-Item '投屏平板' { Act 'adb' 'mirror' 'pad' $null } | Out-Null
Add-Item 'KDE Connect' { Act 'kde' 'openApp' $null $null } | Out-Null
Add-Item '在浏览器里打开' { Start-Process "$Base/" } | Out-Null
$menu.Items.Add('-') | Out-Null
Add-Item '重启中台' { Stop-Hub; Start-Sleep -Milliseconds 400; $script:hubStarts = @(); Start-Hub; $script:loaded = $false } | Out-Null
$miAuto = Add-Item '开机自动启动' { Act 'system' 'autostart' $null @{ on = (-not $miAuto.Checked) }; $script:autoCheck = $null }
$menu.Items.Add('-') | Out-Null
Add-Item '退出群星' {
  $timer.Stop(); Stop-Hub; $tray.Visible = $false; $tray.Dispose(); $form.Dispose()
  [Windows.Forms.Application]::Exit()
} | Out-Null
$menu.add_Opening({
  $lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\群星.lnk'
  $miAuto.Checked = Test-Path $lnk
})
$tray.ContextMenuStrip = $menu
$tray.add_MouseClick({ param($s, $e) if ($e.Button -eq [Windows.Forms.MouseButtons]::Left) { if ($script:fallback) { Open-InBrowser } else { Toggle-Panel } } })

# ---------- 定时：中台守护、设置变化、托盘提示、外部"叫出面板" ----------
$script:tick = 0
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 500
$timer.add_Tick({
  $script:tick++
  # 另一个实例 / 网页让面板出来或收起
  if (Test-Path $PanelCmd) {
    $c = ''; try { $c = (Get-Content $PanelCmd -Raw).Trim() } catch { }
    Remove-Item $PanelCmd -Force -ErrorAction SilentlyContinue
    if ($c -eq 'show') { if ($script:fallback) { Open-InBrowser } else { Show-Panel } } elseif ($c -eq 'hide') { Hide-Panel }
  }
  if (Test-Path $ToastCmd) {
    $tj = $null; try { $tj = Get-Content $ToastCmd -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
    Remove-Item $ToastCmd -Force -ErrorAction SilentlyContinue
    if ($tj -and $tj.body) { $tt = if ($tj.title) { [string]$tj.title } else { '群星' }; $tray.ShowBalloonTip(2500, $tt, [string]$tj.body, 'Info') }
  }
  # 设置变了 → 重新摆位置、置顶、背景
  $st = $null; try { $st = (Get-Item $SetFile -ErrorAction Stop).LastWriteTimeUtc.Ticks } catch { }
  if ($st -ne $script:setStamp) { $script:setStamp = $st; if ($form.Visible) { Place-Panel; Apply-Backdrop } }
  # 中台守护：每 5 秒
  if ($script:tick % 10 -eq 1) {
    if ($script:hubProc -and $script:hubProc.HasExited) { Log "中台退出了（code $($script:hubProc.ExitCode)），重启"; $script:hubProc = $null; Start-Hub; $script:loaded = $false }
    elseif (-not $script:hubProc -and $script:tick % 30 -eq 1 -and -not (Hub-Alive)) { Start-Hub; $script:loaded = $false }
  }
  if ($script:wv -and -not $script:loaded -and ($script:tick % 4 -eq 0) -and (Hub-Alive)) { Load-Page }
  if ($script:navRetry -and ((Get-Date) - $script:navRetry).TotalSeconds -gt 2) { $script:navRetry = $null; Load-Page }
  # 托盘提示：每 10 秒读一次状态
  if ($script:tick % 20 -eq 2) {
    try {
      $j = Api '/api/state' $null | ConvertFrom-Json
      $parts = @()
      foreach ($p in $j.devices.PSObject.Properties) {
        $d = $p.Value; if ($d.self -or $d.discovered) { continue }
        $t = $d.tailscale; $txt = '离线'
        if ($t -and $t.online) { $txt = if ($t.path -eq 'relay') { '中继' } else { '直连' }; if ($t.latencyMs) { $txt += " $($t.latencyMs)ms" } }
        $parts += "$($d.name) $txt"
      }
      $tip = '群星 · ' + ($parts -join ' · ')
      $tray.Text = $tip.Substring(0, [Math]::Min(63, $tip.Length))
      $tray.Icon = $IconOk
    } catch { $tray.Text = '群星 · 中台未连接'; $tray.Icon = $IconOff }
  }
})

Start-Hub
$timer.Start()
# 第一次启动直接把面板弹出来（同时让 WebView2 完成初始化）
$form.add_Shown({ Apply-Backdrop })
if (-not $script:fallback) { Show-Panel } else { Start-Sleep -Seconds 2; Open-InBrowser }
$tray.ShowBalloonTip(2500, '群星', '已在右下角常驻，点星星图标打开面板', 'Info')
[Windows.Forms.Application]::Run()
$mutex.ReleaseMutex()
