#Requires -Version 5.1
<#
  群星 Constellation · Windows 桌面端（托盘小窗 + 原生顶栏灵动岛 + 交互通知卡片）
  - 右下角托盘常驻；左键点星星 = 弹出/收起磨砂星空小窗面板，右键 = 菜单
  - 屏幕顶部居中贴边隐藏「群星灵动岛」小窗（深空星空玻璃风，悬停自动展开，不抢占前台焦点）：
    媒体播控 / 音量调节 / 双向 Handoff 接力 / 单应用独立窗口 / B站剪贴板链接胶囊
  - 自动托管中台（node hub.js），支持父进程退出跟随、挂了自动重启、面板收起自动拉取 WebDAV
  - 双击 群星.vbs 启动；再次双击只会把面板叫出来
#>
$ErrorActionPreference = 'Continue'
$App  = $PSScriptRoot
$Root = Split-Path $App -Parent
$Data = Join-Path $Root 'data'
New-Item -ItemType Directory -Force -Path $Data | Out-Null
$LogFile = Join-Path $Data 'app.log'
function Log([string]$m) { try { Add-Content -LiteralPath $LogFile -Value ((Get-Date -Format 'MM-dd HH:mm:ss') + ' ' + $m) -Encoding UTF8 } catch { } }
$PanelCmd  = Join-Path $Data 'panel.cmd'
$ToastCmd  = Join-Path $Data 'toast.cmd'
$ToastLog  = Join-Path $Data 'toast.jsonl'
$PidFile   = Join-Path $Data 'tray.pid'

# ---------- 单实例：已经在跑就只叫出面板 ----------
$mutex = New-Object System.Threading.Mutex($false, 'Local\StarryConstellationApp')
if (-not $mutex.WaitOne(0)) { try { [IO.File]::WriteAllText($PanelCmd, 'show') } catch { }; exit }
try { [IO.File]::WriteAllText($PidFile, [string]$PID) } catch { }
Log '---- 群星 Windows 启动 ----'

# ---------- Win32 / WinForms / WPF 窗体 ----------
Add-Type -AssemblyName System.Windows.Forms, System.Drawing, PresentationFramework, PresentationCore, WindowsBase
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System;
using System.Collections.Concurrent;
using System.Drawing;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using System.Runtime.InteropServices;

public static class Native {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr h, int n);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] private static extern IntPtr SetWindowLongPtr64(IntPtr h, int n, IntPtr v);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] private static extern int GetWindowLong32(IntPtr h, int n);
  [DllImport("user32.dll", EntryPoint="SetWindowLongW")] private static extern int SetWindowLong32(IntPtr h, int n, int v);
  [DllImport("dwmapi.dll")] public static extern int DwmSetWindowAttribute(IntPtr h, int a, ref int v, int s);
  [StructLayout(LayoutKind.Sequential)] public struct MARGINS { public int l, r, t, b; }
  [DllImport("dwmapi.dll")] public static extern int DwmExtendFrameIntoClientArea(IntPtr h, ref MARGINS m);

  public static void Attr(IntPtr h, int a, int v) { DwmSetWindowAttribute(h, a, ref v, 4); }
  public static void Extend(IntPtr h, int all) { MARGINS m = new MARGINS(); m.l = all; m.r = all; m.t = all; m.b = all; DwmExtendFrameIntoClientArea(h, ref m); }

  // 设为无焦点工具浮窗（WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE）：不进任务栏、Alt+Tab 不可见、点击不抢占当前浏览器焦点
  public static void MakeNoActivateTool(IntPtr h) {
    if (h == IntPtr.Zero) return;
    const int GWL_EXSTYLE = -20;
    const long WS_EX_TOOLWINDOW = 0x00000080L;
    const long WS_EX_NOACTIVATE = 0x08000000L;
    if (IntPtr.Size == 8) {
      long cur = GetWindowLongPtr64(h, GWL_EXSTYLE).ToInt64();
      SetWindowLongPtr64(h, GWL_EXSTYLE, new IntPtr(cur | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE));
    } else {
      int cur = GetWindowLong32(h, GWL_EXSTYLE);
      SetWindowLong32(h, GWL_EXSTYLE, cur | (int)WS_EX_TOOLWINDOW | (int)WS_EX_NOACTIVATE);
    }
  }
}

public class StarryHttpResult {
  public int Id;
  public string Body;
  public string Error;
}

public static class StarryHttp {
  public static ConcurrentQueue<StarryHttpResult> Results = new ConcurrentQueue<StarryHttpResult>();
  public static void Send(int id, string url, string jsonBody, int timeoutMs) {
    ThreadPool.QueueUserWorkItem(_ => {
      StarryHttpResult r = new StarryHttpResult { Id = id };
      try {
        HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
        req.Proxy = null;
        req.Timeout = timeoutMs;
        req.ReadWriteTimeout = timeoutMs;
        req.Headers.Add("X-Starry", "1");
        if (jsonBody != null) {
          req.Method = "POST";
          req.ContentType = "application/json; charset=utf-8";
          byte[] bytes = Encoding.UTF8.GetBytes(jsonBody);
          req.ContentLength = bytes.Length;
          using (Stream s = req.GetRequestStream()) { s.Write(bytes, 0, bytes.Length); }
        }
        using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
        using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8)) {
          r.Body = sr.ReadToEnd();
        }
      } catch (WebException we) {
        try {
          if (we.Response != null) {
            using (StreamReader sr = new StreamReader(we.Response.GetResponseStream(), Encoding.UTF8)) {
              r.Body = sr.ReadToEnd();
            }
          } else {
            r.Error = we.Message;
          }
        } catch { r.Error = we.Message; }
      } catch (Exception ex) {
        r.Error = ex.Message;
      }
      Results.Enqueue(r);
    });
  }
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
  try { $r = [Net.WebRequest]::Create("$Base/api/settings"); $r.Timeout = 1000; $r.Proxy = $null; $x = $r.GetResponse(); $x.Close(); return $true } catch { return $false }
}
$script:hubProc = $null
$script:hubStarts = @()
$script:hubOnline = $false

function Start-Hub {
  if (Hub-Alive) { $script:hubOnline = $true; return }
  if (-not $Node) { Log '找不到 node.exe'; return }
  # 端口被旧版中台（或别的 node）占着 → 结束它，换成这一版
  try {
    $line = (netstat -ano -p TCP | Select-String -Pattern ":$Port\s+\S+\s+LISTENING\s+(\d+)\s*$" | Select-Object -First 1)
    $owner = if ($line) { [int]$line.Matches[0].Groups[1].Value } else { 0 }
    if ($owner) { $op = Get-Process -Id $owner -ErrorAction SilentlyContinue; if ($op -and $op.ProcessName -eq 'node') { Log "结束占用端口的旧中台 pid=$owner"; Stop-Process -Id $owner -Force; Start-Sleep -Milliseconds 600 } }
  } catch { }
  $script:hubStarts = @($script:hubStarts | Where-Object { ((Get-Date) - $_).TotalSeconds -lt 60 }) + (Get-Date)
  if ($script:hubStarts.Count -gt 5) { Log '中台反复崩溃，暂停自动重启'; return }
  $psi = New-Object Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/d /s /c ""' + $Node + '" hub.js >> "' + (Join-Path $Root 'hub.log') + '" 2>&1"'
  $psi.WorkingDirectory = $Root
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.EnvironmentVariables['STARRY_PARENT_PID'] = [string]$PID
  $script:hubProc = [Diagnostics.Process]::Start($psi)
  Log "中台已启动 pid=$($script:hubProc.Id) parent=$PID"
}
function Stop-Hub {
  if ($script:hubProc) {
    try { $script:hubProc.StandardInput.Close() } catch { }
    if (-not $script:hubProc.HasExited) {
      try { Stop-Process -Id $script:hubProc.Id -Force -ErrorAction SilentlyContinue } catch { }
    }
  }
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
  $script:hubOnline = $false
}

function Api([string]$path, $body, [int]$timeoutMs = 3500) {
  $req = [Net.HttpWebRequest]::Create("$Base$path")
  $req.Proxy = $null; $req.Timeout = $timeoutMs; $req.ReadWriteTimeout = $timeoutMs
  $req.Headers.Add('X-Starry', '1')
  if ($null -ne $body) {
    $req.Method = 'POST'; $req.ContentType = 'application/json; charset=utf-8'
    $bytes = [Text.Encoding]::UTF8.GetBytes(($body | ConvertTo-Json -Compress -Depth 8))
    $req.ContentLength = $bytes.Length
    $s = $req.GetRequestStream(); $s.Write($bytes, 0, $bytes.Length); $s.Close()
  }
  $resp = $req.GetResponse()
  try {
    $sr = New-Object IO.StreamReader($resp.GetResponseStream(), [Text.Encoding]::UTF8)
    return $sr.ReadToEnd()
  } finally { $resp.Close() }
}

# 异步 HTTP 封装（纯线程池 + ConcurrentQueue，零泄漏、绝不阻塞 UI 线程）
$script:asyncSeq = 0
$script:asyncCallbacks = @{}
function Api-Async([string]$path, $body, [scriptblock]$onDone, [int]$timeoutMs = 5000) {
  $script:asyncSeq++
  $id = $script:asyncSeq
  if ($onDone) { $script:asyncCallbacks[$id] = $onDone }
  $jsonBody = if ($null -ne $body) { $body | ConvertTo-Json -Compress -Depth 8 } else { $null }
  [StarryHttp]::Send($id, "$Base$path", $jsonBody, $timeoutMs)
}

function Act([string]$adapter, [string]$action, [string]$device, [hashtable]$extra) {
  $a = @{}; if ($device) { $a.device = $device }; if ($extra) { foreach ($k in $extra.Keys) { $a[$k] = $extra[$k] } }
  Api-Async '/api/action' @{ adapter = $adapter; action = $action; args = $a } {
    param($res, $err)
    if ($err) {
      $tray.ShowBalloonTip(3000, '群星', '中台没有响应，正在重启…', 'Warning')
      Start-Hub
      return
    }
    try {
      $r = $res | ConvertFrom-Json
      if ($r.ok) { if ($r.result -is [string] -and $r.result.Length -lt 120) { $tray.ShowBalloonTip(2500, '群星', $r.result, 'Info') } }
      else { $tray.ShowBalloonTip(4000, '群星', [string]$r.error, 'Warning') }
    } catch { }
  }
}

# 切后台 / 隐藏面板自动触发 WebDAV 拉取（15 秒节流，与 Mac 群星.app 一致）
$script:lastWebdavPull = [DateTime]::MinValue
function Pull-WebdavInBackground([string]$reason) {
  if (-not $script:hubOnline) { return }
  if (((Get-Date) - $script:lastWebdavPull).TotalSeconds -lt 15) { return }
  $script:lastWebdavPull = Get-Date
  Api-Async '/api/webdav/pull' @{ trigger = "win_bg:$reason" } { param($r, $e) }
}

# ---------- 设置（和网页共用 data\settings.json） ----------
$SetFile = Join-Path $Data 'settings.json'
function Get-Settings {
  $d = @{ size = 'normal'; autoHide = $true; topmost = $true; bg = 'acrylic'; island = $true }
  if (Test-Path $SetFile) { try { $j = Get-Content $SetFile -Raw -Encoding UTF8 | ConvertFrom-Json; foreach ($p in $j.PSObject.Properties) { $d[$p.Name] = $p.Value } } catch { } }
  return $d
}
function Save-SettingPatch([hashtable]$patch) {
  $s = Get-Settings
  foreach ($k in $patch.Keys) { $s[$k] = $patch[$k] }
  try { Api-Async '/api/settings' $patch { param($r, $e) } } catch { }
  try { [IO.File]::WriteAllText($SetFile, ($s | ConvertTo-Json -Depth 4), [Text.UTF8Encoding]::new($false)) } catch { }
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
function Get-StarryIcon([string]$name, [System.Drawing.Color]$c) {
  $f = Join-Path $Root ("ui\icons\" + $name + ".ico")
  if (Test-Path $f) { try { return New-Object Drawing.Icon($f, [Windows.Forms.SystemInformation]::SmallIconSize) } catch { } }
  return New-StarIcon $c
}
$IconOk  = Get-StarryIcon 'starry' ([Drawing.Color]::FromArgb(255, 217, 138))
$IconOff = Get-StarryIcon 'starry_off' ([Drawing.Color]::FromArgb(130, 138, 160))

# 快捷方式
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

# ---------- 右下角磨砂星空小窗面板（WebView2） ----------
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
  if ($s.size -eq 'mini') { $w = 380; $h = 640 }
  elseif ($s.size -eq 'large') { $w = 560; $h = 880 }
  $w = [int]($w * $Scale); $h = [int][Math]::Min($h * $Scale, $wa.Height - 24 * $Scale)
  $m = [int](12 * $Scale)
  $form.SetBounds($wa.Right - $w - $m, $wa.Bottom - $h - $m, $w, $h)
  $form.TopMost = [bool]$s.topmost
}
function Apply-Backdrop {
  if (-not $form.IsHandleCreated) { return }
  $h = $form.Handle; $s = Get-Settings
  [Native]::Attr($h, 20, 1)        # 深色模式
  [Native]::Attr($h, 33, 2)        # Win11 圆角
  if ($s.bg -eq 'acrylic') { [Native]::Extend($h, -1); [Native]::Attr($h, 38, 3) }   # 系统亚克力
  else { [Native]::Extend($h, 0); [Native]::Attr($h, 38, 1) }
}
$script:hiddenAt = [DateTime]::MinValue
function Show-Panel([string]$notifyUrl = '') {
  Place-Panel
  $form.Show(); Apply-Backdrop
  $form.Activate(); [Native]::SetForegroundWindow($form.Handle) | Out-Null
  if ($script:wv -and $script:wv.CoreWebView2) {
    try {
      $script:wv.CoreWebView2.PostWebMessageAsString('shown')
      if ($notifyUrl) {
        $msgJson = (@{ type = 'notify'; url = $notifyUrl } | ConvertTo-Json -Compress)
        $script:wv.CoreWebView2.PostWebMessageAsJson($msgJson)
      }
    } catch { }
  }
}
function Hide-Panel {
  $wasVis = $form.Visible
  $script:hiddenAt = Get-Date
  $form.Hide()
  if ($wasVis) { Pull-WebdavInBackground 'hide_panel' }
}
function Toggle-Panel {
  if ($form.Visible) { Hide-Panel }
  elseif (((Get-Date) - $script:hiddenAt).TotalMilliseconds -gt 350) { Show-Panel }
}
$form.add_Deactivate({ if ((Get-Settings).autoHide) { Hide-Panel } else { Pull-WebdavInBackground 'deactivate' } })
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

# ---------- WPF 通用助手：加载 App PNG 图标（不锁文件） ----------
$script:bmpCache = @{}
function Get-WpfAppIcon([string]$pkg) {
  $key = if ($pkg) { $pkg } else { '_starry' }
  if ($script:bmpCache.ContainsKey($key)) { return $script:bmpCache[$key] }
  $file = if ($pkg) { Join-Path $Root ("ui\icons\apps\$pkg.png") } else { Join-Path $Root 'ui\icons\starry_512.png' }
  if (-not (Test-Path $file)) {
    if ($pkg) { return Get-WpfAppIcon '' }
    return $null
  }
  try {
    $bi = New-Object Windows.Media.Imaging.BitmapImage
    $bi.BeginInit()
    $bi.CacheOption = [Windows.Media.Imaging.BitmapCacheOption]::OnLoad
    $bi.UriSource = [Uri]$file
    $bi.DecodePixelWidth = 64
    $bi.EndInit()
    $bi.Freeze()
    $script:bmpCache[$key] = $bi
    return $bi
  } catch {
    if ($pkg) { return Get-WpfAppIcon '' }
    return $null
  }
}

function Get-Brush([string]$hex) {
  return (New-Object Windows.Media.BrushConverter).ConvertFromString($hex)
}

# ==============================================================================
# Windows 原生顶栏贴边隐藏「群星灵动岛」小窗（深空星空玻璃风 · 无焦点不抢窗）
# 1:1 复刻 Mac 顶栏 IslandHUD：媒体播控 + 双向 Handoff 接力 + 单应用独立小窗 + B站胶囊
# ==============================================================================
$script:isl = @{
  enabled       = [bool](Get-Settings).island
  win           = $null
  expanded      = $false
  hovering      = $false
  visible       = $false
  curDevice     = ''
  curPkg        = ''
  curFgPkg      = ''
  lastTitle     = ''
  lastClipKey   = ''
  clipLink      = $null
  normalSub     = ''
  feedbackUntil = [DateTime]::MinValue
  collapseTimer = $null
  feedbackTimer = $null
  polling       = $false
  colW          = 144.0
  colH          = 16.0
  expW          = 478.0
  expH          = 92.0
  els           = @{}
}

$islandXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" ResizeMode="NoResize"
        Width="156" Height="24" UseLayoutRounding="True" SnapsToDevicePixels="True"
        FontFamily="Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI">
  <Window.Resources>
    <Style x:Key="MediaBtn" TargetType="Button">
      <Setter Property="Width" Value="28"/>
      <Setter Property="Height" Value="28"/>
      <Setter Property="Margin" Value="3,0"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Focusable" Value="False"/>
      <Setter Property="Foreground" Value="#F3F5FF"/>
      <Setter Property="Background" Value="#1CFFFFFF"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="14" Background="{TemplateBinding Background}" BorderBrush="#1AFFFFFF" BorderThickness="0.8">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#33FFFFFF"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.78"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="PlayBtn" TargetType="Button" BasedOn="{StaticResource MediaBtn}">
      <Setter Property="Width" Value="30"/>
      <Setter Property="Height" Value="30"/>
      <Setter Property="Background" Value="#EBFA7399"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="15" Background="{TemplateBinding Background}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="Background" Value="#FFFB86A8"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.82"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="ChipBtn" TargetType="Button">
      <Setter Property="Height" Value="26"/>
      <Setter Property="Padding" Value="10,0"/>
      <Setter Property="Margin" Value="0,0,6,0"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Focusable" Value="False"/>
      <Setter Property="Foreground" Value="#FFFFFF"/>
      <Setter Property="FontSize" Value="11"/>
      <Setter Property="FontWeight" Value="SemiBold"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="13" Background="{TemplateBinding Background}" BorderBrush="#26FFFFFF" BorderThickness="0.8" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="BorderBrush" Value="#59FFD98A"/>
                <Setter TargetName="bd" Property="Opacity" Value="0.95"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.75"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="AppIconBtn" TargetType="Button">
      <Setter Property="Width" Value="28"/>
      <Setter Property="Height" Value="28"/>
      <Setter Property="Margin" Value="4,0,0,0"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Focusable" Value="False"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="7" BorderBrush="#38FFFFFF" BorderThickness="0.8" Background="#16FFFFFF" ClipToBounds="True">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True">
                <Setter TargetName="bd" Property="BorderBrush" Value="#99C9A7FF"/>
              </Trigger>
              <Trigger Property="IsPressed" Value="True">
                <Setter TargetName="bd" Property="Opacity" Value="0.75"/>
              </Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>

  <Grid x:Name="RootGrid" Background="{x:Null}" VerticalAlignment="Top" HorizontalAlignment="Center">
    <!-- 收起态：贴顶边隐藏细胶囊把手（不挡窗口标题栏，鼠标贴顶滑过即展开） -->
    <Border x:Name="PeekBox" Width="136" Height="13" Margin="0,0,0,0" VerticalAlignment="Top" HorizontalAlignment="Center"
            CornerRadius="0,0,9,9" Background="#F00D101B" BorderBrush="#30FFFFFF" BorderThickness="1,0,1,1"
            Cursor="Hand" Visibility="Visible">
      <Border.Effect>
        <DropShadowEffect BlurRadius="10" ShadowDepth="2" Opacity="0.45" Color="#000000"/>
      </Border.Effect>
      <StackPanel Orientation="Horizontal" HorizontalAlignment="Center" VerticalAlignment="Center">
        <Ellipse x:Name="PeekDot" Width="6" Height="6" Fill="#FB7299" Margin="0,0,6,0"/>
        <Border Width="48" Height="3" CornerRadius="1.5" Background="#70FFFFFF"/>
      </StackPanel>
    </Border>

    <!-- 展开态：群星深空玻璃灵动岛卡片（478 x 92） -->
    <Border x:Name="ExpBox" Width="478" Height="92" Margin="10,6,10,16" VerticalAlignment="Top" HorizontalAlignment="Center"
            CornerRadius="22" Background="#F20D101C" BorderBrush="#30FFFFFF" BorderThickness="1" Visibility="Collapsed">
      <Border.Effect>
        <DropShadowEffect BlurRadius="22" ShadowDepth="6" Opacity="0.58" Color="#000000"/>
      </Border.Effect>
      <Grid Margin="14,9,14,9">
        <!-- 常规媒体 + Handoff + 单窗视图 -->
        <Grid x:Name="MainLayer">
          <Grid.RowDefinitions>
            <RowDefinition Height="34"/>
            <RowDefinition Height="9"/>
            <RowDefinition Height="30"/>
          </Grid.RowDefinitions>

          <!-- 第一行：App 图标 + 曲目/状态 + 5 个媒体控制圆钮 -->
          <Grid Grid.Row="0">
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width="34"/>
              <ColumnDefinition Width="*"/>
              <ColumnDefinition Width="Auto"/>
            </Grid.ColumnDefinitions>
            <Border x:Name="AppIconBox" Grid.Column="0" Width="28" Height="28" CornerRadius="7" BorderBrush="#38FFFFFF" BorderThickness="0.8"
                    Background="#18FFFFFF" VerticalAlignment="Center" HorizontalAlignment="Left" RenderOptions.BitmapScalingMode="HighQuality"/>
            <StackPanel Grid.Column="1" VerticalAlignment="Center" Margin="4,0,8,0">
              <TextBlock x:Name="TitleTxt" Text="群星灵动岛" Foreground="#F6F8FF" FontSize="12.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
              <TextBlock x:Name="SubTxt" Text="悬停即可控播、跨端接力或单窗投屏" Foreground="#AEB7CE" FontSize="10.5" TextTrimming="CharacterEllipsis" Margin="0,1,0,0"/>
            </StackPanel>
            <StackPanel x:Name="MediaBar" Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
              <Button x:Name="BtnPrev" Style="{StaticResource MediaBtn}" ToolTip="上一首 / 上一个">
                <Path Data="M6,6 H8 V18 H6 Z M9.5,12 L18,18 V6 Z" Fill="#FFFFFF" Width="11" Height="11" Stretch="Uniform"/>
              </Button>
              <Button x:Name="BtnPlay" Style="{StaticResource PlayBtn}" ToolTip="播放 / 暂停">
                <Path x:Name="PlayIcon" Data="M6,5 H10 V19 H6 Z M14,5 H18 V19 H14 Z" Fill="#FFFFFF" Width="12" Height="12" Stretch="Uniform"/>
              </Button>
              <Button x:Name="BtnNext" Style="{StaticResource MediaBtn}" ToolTip="下一首 / 下一个">
                <Path Data="M16,6 H18 V18 H16 Z M6,18 L14.5,12 L6,6 Z" Fill="#FFFFFF" Width="11" Height="11" Stretch="Uniform"/>
              </Button>
              <Button x:Name="BtnVolDown" Style="{StaticResource MediaBtn}" ToolTip="降低手机音量">
                <Path Data="M11,5 L6,9 H2 V15 H6 L11,19 Z M15,10 A3,3 0 0 1 15,14" Stroke="#FFFFFF" StrokeThickness="1.7" Fill="Transparent" Width="12" Height="12" Stretch="Uniform"/>
              </Button>
              <Button x:Name="BtnVolUp" Style="{StaticResource MediaBtn}" ToolTip="提高手机音量">
                <Path Data="M11,5 L6,9 H2 V15 H6 L11,19 Z M15,9 A4,4 0 0 1 15,15 M18,7 A7,7 0 0 1 18,17" Stroke="#FFFFFF" StrokeThickness="1.7" Fill="Transparent" Width="13" Height="13" Stretch="Uniform"/>
              </Button>
            </StackPanel>
          </Grid>

          <!-- 分割线 -->
          <Border Grid.Row="1" Height="1" Background="#1AFFFFFF" VerticalAlignment="Center"/>

          <!-- 第二行：推手机 / 接力来 / 单窗 + 5 个常用 App 独立单窗图标 -->
          <Grid Grid.Row="2">
            <Grid.ColumnDefinitions>
              <ColumnDefinition Width="Auto"/>
              <ColumnDefinition Width="*"/>
              <ColumnDefinition Width="Auto"/>
            </Grid.ColumnDefinitions>
            <StackPanel Grid.Column="0" Orientation="Horizontal" VerticalAlignment="Center">
              <Button x:Name="BtnToPhone" Style="{StaticResource ChipBtn}" Background="#5E6366F1"
                      ToolTip="Handoff：把 Windows 当前浏览器标签页推送到手机打开">
                <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                  <Path Data="M7,2 H17 A2,2 0 0 1 19,4 V20 A2,2 0 0 1 17,22 H7 A2,2 0 0 1 5,20 V4 A2,2 0 0 1 7,2 Z M11,18 H13"
                        Stroke="#FFFFFF" StrokeThickness="1.8" Fill="Transparent" Width="11" Height="11" Stretch="Uniform" Margin="0,0,5,0"/>
                  <TextBlock Text="推手机" VerticalAlignment="Center"/>
                </StackPanel>
              </Button>
              <Button x:Name="BtnToPc" Style="{StaticResource ChipBtn}" Background="#5410B981"
                      ToolTip="Handoff：把手机正在看的 B站/YouTube（带时间戳）、浏览器页面或剪贴板链接接力到电脑打开">
                <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                  <Path Data="M3,5 H21 V16 H3 Z M1,19 H23"
                        Stroke="#FFFFFF" StrokeThickness="1.8" Fill="Transparent" Width="12" Height="11" Stretch="Uniform" Margin="0,0,5,0"/>
                  <TextBlock Text="接力来" VerticalAlignment="Center"/>
                </StackPanel>
              </Button>
              <Button x:Name="BtnMirrorCur" Style="{StaticResource ChipBtn}" Background="#24FFFFFF" Margin="0"
                      ToolTip="单应用独立窗口打开手机当前 App（scrcpy --new-display，不占手机屏）">
                <StackPanel Orientation="Horizontal" VerticalAlignment="Center">
                  <Path Data="M3,4 H16 V15 H3 Z M8,9 H21 V20 H8 Z"
                        Stroke="#FFFFFF" StrokeThickness="1.8" Fill="Transparent" Width="12" Height="11" Stretch="Uniform" Margin="0,0,5,0"/>
                  <TextBlock Text="单窗" VerticalAlignment="Center"/>
                </StackPanel>
              </Button>
            </StackPanel>
            <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
              <Button x:Name="BtnAppWx" Style="{StaticResource AppIconBtn}" ToolTip="独立窗口打开微信（不抢占手机屏）">
                <Border x:Name="ImgWx" Width="26" Height="26" CornerRadius="6.2" RenderOptions.BitmapScalingMode="HighQuality"/>
              </Button>
              <Button x:Name="BtnAppXhs" Style="{StaticResource AppIconBtn}" ToolTip="独立窗口打开小红书（不抢占手机屏）">
                <Border x:Name="ImgXhs" Width="26" Height="26" CornerRadius="6.2" RenderOptions.BitmapScalingMode="HighQuality"/>
              </Button>
              <Button x:Name="BtnAppBili" Style="{StaticResource AppIconBtn}" ToolTip="独立窗口打开哔哩哔哩（不抢占手机屏）">
                <Border x:Name="ImgBili" Width="26" Height="26" CornerRadius="6.2" RenderOptions.BitmapScalingMode="HighQuality"/>
              </Button>
              <Button x:Name="BtnAppDy" Style="{StaticResource AppIconBtn}" ToolTip="独立窗口打开抖音（不抢占手机屏）">
                <Border x:Name="ImgDy" Width="26" Height="26" CornerRadius="6.2" RenderOptions.BitmapScalingMode="HighQuality"/>
              </Button>
              <Button x:Name="BtnAppZh" Style="{StaticResource AppIconBtn}" ToolTip="独立窗口打开知乎（不抢占手机屏）">
                <Border x:Name="ImgZh" Width="26" Height="26" CornerRadius="6.2" RenderOptions.BitmapScalingMode="HighQuality"/>
              </Button>
            </StackPanel>
          </Grid>
        </Grid>

        <!-- B站剪贴板链接快捷跳转覆盖条 -->
        <Grid x:Name="ClipLayer" Visibility="Collapsed">
          <Grid.ColumnDefinitions>
            <ColumnDefinition Width="40"/>
            <ColumnDefinition Width="*"/>
            <ColumnDefinition Width="Auto"/>
          </Grid.ColumnDefinitions>
          <Border x:Name="ClipIconBox" Grid.Column="0" Width="34" Height="34" CornerRadius="9" BorderBrush="#66FB7299" BorderThickness="1" Background="#18FFFFFF" VerticalAlignment="Center" HorizontalAlignment="Left" RenderOptions.BitmapScalingMode="HighQuality"/>
          <StackPanel Grid.Column="1" VerticalAlignment="Center" Margin="6,0,10,0">
            <TextBlock x:Name="ClipTitle" Text="检测到 B站链接" Foreground="#FFFFFF" FontSize="13" FontWeight="SemiBold" TextTrimming="CharacterEllipsis"/>
            <TextBlock x:Name="ClipSub" Text="点击直接跳转手机哔哩哔哩或电脑打开" Foreground="#B4BFD6" FontSize="11" TextTrimming="CharacterEllipsis" Margin="0,2,0,0"/>
          </StackPanel>
          <StackPanel Grid.Column="2" Orientation="Horizontal" VerticalAlignment="Center">
            <Button x:Name="BtnClipGo" Style="{StaticResource ChipBtn}" Background="#F0FB7299" Padding="12,0" Height="28" Content="打开 B站"/>
            <Button x:Name="BtnClipDismiss" Style="{StaticResource MediaBtn}" Width="26" Height="26" Margin="2,0,0,0" ToolTip="收起">
              <TextBlock Text="×" FontSize="15" Foreground="#E6ECF8" Margin="0,-2,0,0"/>
            </Button>
          </StackPanel>
        </Grid>
      </Grid>
    </Border>
  </Grid>
</Window>
'@

function Get-WpfDipScale([Windows.Window]$w) {
  try {
    $src = [Windows.PresentationSource]::FromVisual($w)
    if ($src -and $src.CompositionTarget) { return [double]$src.CompositionTarget.TransformToDevice.M11 }
  } catch { }
  return [double]$Scale
}

function Place-Island {
  $w = $script:isl.win
  if (-not $w) { return }
  $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $dip = Get-WpfDipScale $w
  $workLeft = $wa.Left / $dip
  $workTop  = $wa.Top / $dip
  $workW    = $wa.Width / $dip
  $w.Left = [Math]::Round($workLeft + ($workW - $w.Width) / 2.0)
  $w.Top  = [Math]::Round($workTop)
}

function Set-IslandExpanded([bool]$expand) {
  $w = $script:isl.win
  if (-not $w) { return }
  $script:isl.expanded = $expand
  $peek = $script:isl.els['PeekBox']
  $exp  = $script:isl.els['ExpBox']
  if ($expand) {
    $w.Width  = 498.0
    $w.Height = 116.0
    $peek.Visibility = [Windows.Visibility]::Collapsed
    $exp.Visibility  = [Windows.Visibility]::Visible
    $anim = New-Object Windows.Media.Animation.DoubleAnimation(0.75, 1.0, [Windows.Duration]::new([TimeSpan]::FromMilliseconds(160)))
    $exp.BeginAnimation([Windows.UIElement]::OpacityProperty, $anim)
  } else {
    $exp.Visibility  = [Windows.Visibility]::Collapsed
    $peek.Visibility = [Windows.Visibility]::Visible
    $w.Width  = 156.0
    $w.Height = 24.0
  }
  Place-Island
}

function Schedule-IslandCollapse([int]$ms = 750) {
  if ($script:isl.collapseTimer) { $script:isl.collapseTimer.Stop() }
  if (-not $script:isl.collapseTimer) {
    $t = New-Object Windows.Forms.Timer
    $t.add_Tick({
      $script:isl.collapseTimer.Stop()
      if (-not $script:isl.hovering -and -not $script:isl.clipLink) {
        Set-IslandExpanded $false
      }
    })
    $script:isl.collapseTimer = $t
  }
  $script:isl.collapseTimer.Interval = $ms
  $script:isl.collapseTimer.Start()
}

function Show-IslandFeedback([string]$msg, [bool]$isError = $false) {
  $w = $script:isl.win
  if (-not $w -or -not $script:isl.enabled) { return }
  $script:isl.feedbackUntil = (Get-Date).AddSeconds(2.8)
  $sub = $script:isl.els['SubTxt']
  $sub.Foreground = if ($isError) { Get-Brush '#FF8585' } else { Get-Brush '#73F0B8' }
  $sub.Text = $msg
  if (-not $script:isl.visible) {
    Place-Island
    $w.Show()
    $script:isl.visible = $true
  }
  Set-IslandExpanded $true
  if (-not $script:isl.hovering) { Schedule-IslandCollapse 2600 }
  if (-not $script:isl.feedbackTimer) {
    $ft = New-Object Windows.Forms.Timer
    $ft.Interval = 2900
    $ft.add_Tick({
      $script:isl.feedbackTimer.Stop()
      if ((Get-Date) -ge $script:isl.feedbackUntil) {
        $script:isl.els['SubTxt'].Foreground = Get-Brush '#AEB7CE'
        $script:isl.els['SubTxt'].Text = $script:isl.normalSub
      }
    })
    $script:isl.feedbackTimer = $ft
  }
  $script:isl.feedbackTimer.Stop()
  $script:isl.feedbackTimer.Start()
}

function Control-Island([string]$cmd, [string]$pkg = '', [string]$name = '', [string]$url = '') {
  $dev = $script:isl.curDevice
  if (-not $pkg -and $cmd -ne 'mirror_app') { $pkg = if ($script:isl.curPkg) { $script:isl.curPkg } else { $script:isl.curFgPkg } }
  $payload = @{ device = $dev; cmd = $cmd; pkg = $pkg }
  if ($name) { $payload.name = $name }
  if ($url)  { $payload.url  = $url }
  Log "灵动岛指令：$cmd dev=$dev pkg=$pkg"
  Api-Async '/api/island/control' $payload {
    param($res, $err)
    if ($err) { Show-IslandFeedback $err $true; return }
    try {
      $o = $res | ConvertFrom-Json
      if ($o.ok) {
        Update-Island $o
        if ($o.toast) { Show-IslandFeedback ([string]$o.toast) $false }
      } elseif ($o.error) {
        Show-IslandFeedback ([string]$o.error) $true
      }
    } catch { }
  }
}

function Set-RoundedIcon($box, [string]$pkg) {
  if (-not $box) { return }
  $bi = Get-WpfAppIcon $pkg
  if ($bi) {
    $ib = New-Object Windows.Media.ImageBrush $bi
    $ib.Stretch = [Windows.Media.Stretch]::UniformToFill
    [Windows.Media.RenderOptions]::SetBitmapScalingMode($ib, [Windows.Media.BitmapScalingMode]::HighQuality)
    $box.Background = $ib
  } else {
    $box.Background = Get-Brush '#18FFFFFF'
  }
}

function Update-Island($snap) {
  $w = $script:isl.win
  if (-not $w) { return }
  $active = if ($snap) { $snap.active } else { $null }
  $pdev   = if ($snap) { $snap.primaryDevice } else { $null }
  $clip   = if ($snap) { $snap.clipLink } else { $null }
  $hasClip = ($null -ne $clip -and [string]$clip.url)

  if (-not $script:isl.enabled) {
    if ($script:isl.collapseTimer) { $script:isl.collapseTimer.Stop() }
    $script:isl.lastTitle = ''
    $script:isl.clipLink = $null
    if ($script:isl.visible) { $w.Hide(); $script:isl.visible = $false }
    return
  }
  if (-not $active -and -not $pdev -and -not $hasClip) {
    $script:isl.clipLink = $null
    $script:isl.lastClipKey = ''
    $script:isl.curDevice = ''
    $script:isl.curPkg = ''
    $script:isl.curFgPkg = ''
    $script:isl.els['ClipLayer'].Visibility = [Windows.Visibility]::Collapsed
    $script:isl.els['MainLayer'].Visibility = [Windows.Visibility]::Visible
    $script:isl.els['ExpBox'].BorderBrush   = Get-Brush '#30FFFFFF'
    Set-RoundedIcon $script:isl.els['AppIconBox'] ''
    $script:isl.els['TitleTxt'].Text        = '群星灵动岛 · 待机就绪'
    $script:isl.normalSub                   = '等待手机连入 · 悬停可接力网页或开启单窗'
    $script:isl.els['PlayIcon'].Data        = [Windows.Media.Geometry]::Parse('M8,5 V19 L19,12 Z')
    $script:isl.els['MediaBar'].Opacity     = 0.35
    $script:isl.els['PeekDot'].Fill         = Get-Brush '#C9A7FF'
    if ((Get-Date) -ge $script:isl.feedbackUntil) {
      $script:isl.els['SubTxt'].Foreground = Get-Brush '#AEB7CE'
      $script:isl.els['SubTxt'].Text = $script:isl.normalSub
    }
    if (-not $script:isl.visible -and $script:hubOnline) {
      Place-Island
      Set-IslandExpanded $false
      $w.Show()
      $script:isl.visible = $true
    }
    return
  }

  $mainLayer = $script:isl.els['MainLayer']
  $clipLayer = $script:isl.els['ClipLayer']
  $expBox    = $script:isl.els['ExpBox']
  $peekDot   = $script:isl.els['PeekDot']

  if ($hasClip) {
    $script:isl.clipLink = $clip
    $clipKey = [string]($clip.id + '|' + $clip.url)
    $isNewClip = ($clipKey -ne $script:isl.lastClipKey)
    $script:isl.lastClipKey = $clipKey
    Set-RoundedIcon $script:isl.els['ClipIconBox'] ([string]$clip.pkg)
    $script:isl.els['ClipTitle'].Text = if ($clip.title) { [string]$clip.title } else { '检测到 B站链接' }
    $script:isl.els['ClipSub'].Text   = if ($clip.sub) { [string]$clip.sub } else { '点击直接跳转哔哩哔哩' }
    $script:isl.els['BtnClipGo'].Content = if ($clip.cta) { [string]$clip.cta } else { '打开 B站' }
    $mainLayer.Visibility = [Windows.Visibility]::Collapsed
    $clipLayer.Visibility = [Windows.Visibility]::Visible
    $expBox.BorderBrush   = Get-Brush '#88FB7299'
    $peekDot.Fill         = Get-Brush '#FFD98A'
    if (-not $script:isl.visible) { Place-Island; $w.Show(); $script:isl.visible = $true }
    if ($isNewClip) { Set-IslandExpanded $true }
    return
  }

  $script:isl.clipLink = $null
  $script:isl.lastClipKey = ''
  $clipLayer.Visibility = [Windows.Visibility]::Collapsed
  $mainLayer.Visibility = [Windows.Visibility]::Visible
  $expBox.BorderBrush   = Get-Brush '#30FFFFFF'

  $script:isl.curFgPkg = if ($pdev -and $pdev.fgPkg) { [string]$pdev.fgPkg } else { '' }
  $mediaBar = $script:isl.els['MediaBar']
  $playPath = $script:isl.els['PlayIcon']

  if ($active -and [string]$active.title) {
    $script:isl.curDevice = if ($active.device) { [string]$active.device } elseif ($pdev) { [string]$pdev.id } else { '' }
    $script:isl.curPkg    = if ($active.pkg) { [string]$active.pkg } else { $script:isl.curFgPkg }
    $appName = if ($active.appName) { [string]$active.appName } else { '媒体' }
    $devName = if ($active.deviceName) { [string]$active.deviceName } else { $script:isl.curDevice }
    $artist  = [string]$active.artist
    $pos     = [string]$active.positionText
    $playing = [bool]$active.playing
    $title   = [string]$active.title

    Set-RoundedIcon $script:isl.els['AppIconBox'] $script:isl.curPkg
    $script:isl.els['TitleTxt'].Text = $title
    $parts = @($appName, $pos, $artist, $devName) | Where-Object { $_ }
    $script:isl.normalSub = $parts -join ' · '
    $playPath.Data = [Windows.Media.Geometry]::Parse($(if ($playing) { 'M6,5 H10 V19 H6 Z M14,5 H18 V19 H14 Z' } else { 'M8,5 V19 L19,12 Z' }))
    $mediaBar.Opacity = 1.0
    $peekDot.Fill = if ($playing) { Get-Brush '#FB7299' } else { Get-Brush '#949EB8' }

    $isNewTrack = ($title -ne $script:isl.lastTitle)
    $script:isl.lastTitle = $title
    if ((Get-Date) -ge $script:isl.feedbackUntil) {
      $script:isl.els['SubTxt'].Foreground = Get-Brush '#AEB7CE'
      $script:isl.els['SubTxt'].Text = $script:isl.normalSub
    }
    if (-not $script:isl.visible) {
      Place-Island
      Set-IslandExpanded $true
      $w.Show()
      $script:isl.visible = $true
      if (-not $script:isl.hovering) { Schedule-IslandCollapse 2500 }
    } elseif ($isNewTrack -and -not $script:isl.hovering) {
      Set-IslandExpanded $true
      Schedule-IslandCollapse 2500
    }
  } elseif ($pdev) {
    $script:isl.curDevice = [string]$pdev.id
    $script:isl.curPkg    = $script:isl.curFgPkg
    $devName = if ($pdev.name) { [string]$pdev.name } else { $script:isl.curDevice }
    $fgName  = [string]$pdev.fgAppName
    Set-RoundedIcon $script:isl.els['AppIconBox'] $script:isl.curFgPkg
    $script:isl.els['TitleTxt'].Text = "$devName · 跨端接力"
    $script:isl.normalSub = if ($fgName) { "当前前台：$fgName · 接力 / 单窗就绪" } else { '悬停即可接力网页/视频或单窗投屏' }
    $playPath.Data = [Windows.Media.Geometry]::Parse('M8,5 V19 L19,12 Z')
    $mediaBar.Opacity = 0.45
    $peekDot.Fill = Get-Brush '#8FD3FF'
    if ((Get-Date) -ge $script:isl.feedbackUntil) {
      $script:isl.els['SubTxt'].Foreground = Get-Brush '#AEB7CE'
      $script:isl.els['SubTxt'].Text = $script:isl.normalSub
    }
    if (-not $script:isl.visible) {
      Place-Island
      Set-IslandExpanded $false
      $w.Show()
      $script:isl.visible = $true
    }
  }
}

function Init-IslandWindow {
  try {
    $reader = [Xml.XmlNodeReader]::new([xml]$islandXaml)
    $w = [Windows.Markup.XamlReader]::Load($reader)
    $script:isl.win = $w
    foreach ($n in @('RootGrid','PeekBox','PeekDot','ExpBox','MainLayer','ClipLayer','AppIconBox','TitleTxt','SubTxt','MediaBar','PlayIcon','BtnPrev','BtnPlay','BtnNext','BtnVolDown','BtnVolUp','BtnToPhone','BtnToPc','BtnMirrorCur','BtnAppWx','BtnAppXhs','BtnAppBili','BtnAppDy','BtnAppZh','ImgWx','ImgXhs','ImgBili','ImgDy','ImgZh','ClipIconBox','ClipTitle','ClipSub','BtnClipGo','BtnClipDismiss')) {
      $script:isl.els[$n] = $w.FindName($n)
    }
    $w.add_SourceInitialized({
      param($sender, $e)
      $ih = (New-Object Windows.Interop.WindowInteropHelper($sender)).Handle
      [Native]::MakeNoActivateTool($ih)
      Place-Island
    })
    # 加载图标（ImageBrush 抗锯齿圆角裁切）
    Set-RoundedIcon $script:isl.els['AppIconBox'] ''
    Set-RoundedIcon $script:isl.els['ImgWx']      'com.tencent.mm'
    Set-RoundedIcon $script:isl.els['ImgXhs']     'com.xingin.xhs'
    Set-RoundedIcon $script:isl.els['ImgBili']    'tv.danmaku.bili'
    Set-RoundedIcon $script:isl.els['ImgDy']      'com.ss.android.ugc.aweme'
    Set-RoundedIcon $script:isl.els['ImgZh']      'com.zhihu.android'

    # 悬停展开 / 移开延迟收起
    $w.add_MouseEnter({
      $script:isl.hovering = $true
      if ($script:isl.collapseTimer) { $script:isl.collapseTimer.Stop() }
      if (-not $script:isl.expanded) { Set-IslandExpanded $true }
    })
    $w.add_MouseLeave({
      $script:isl.hovering = $false
      if (-not $script:isl.clipLink) { Schedule-IslandCollapse 750 }
    })
    $script:isl.els['PeekBox'].add_MouseLeftButtonUp({ Set-IslandExpanded $true })

    # 绑定按钮事件
    $script:isl.els['BtnPrev'].add_Click({ Control-Island 'prev' })
    $script:isl.els['BtnPlay'].add_Click({ Control-Island 'play_pause' })
    $script:isl.els['BtnNext'].add_Click({ Control-Island 'next' })
    $script:isl.els['BtnVolDown'].add_Click({ Control-Island 'vol_down' })
    $script:isl.els['BtnVolUp'].add_Click({ Control-Island 'vol_up' })
    $script:isl.els['BtnToPhone'].add_Click({ Control-Island 'handoff_to_phone' })
    $script:isl.els['BtnToPc'].add_Click({ Control-Island 'handoff_to_pc' })
    $script:isl.els['BtnMirrorCur'].add_Click({ Control-Island 'mirror_app' })
    $script:isl.els['BtnAppWx'].add_Click({ Control-Island 'mirror_app' 'com.tencent.mm' '微信' })
    $script:isl.els['BtnAppXhs'].add_Click({ Control-Island 'mirror_app' 'com.xingin.xhs' '小红书' })
    $script:isl.els['BtnAppBili'].add_Click({ Control-Island 'mirror_app' 'tv.danmaku.bili' 'B站' })
    $script:isl.els['BtnAppDy'].add_Click({ Control-Island 'mirror_app' 'com.ss.android.ugc.aweme' '抖音' })
    $script:isl.els['BtnAppZh'].add_Click({ Control-Island 'mirror_app' 'com.zhihu.android' '知乎' })
    $script:isl.els['BtnClipGo'].add_Click({
      $u = if ($script:isl.clipLink) { [string]$script:isl.clipLink.url } else { '' }
      $p = if ($script:isl.clipLink) { [string]$script:isl.clipLink.pkg } else { 'tv.danmaku.bili' }
      Control-Island 'open_clip_link' $p '' $u
    })
    $script:isl.els['BtnClipDismiss'].add_Click({ Control-Island 'dismiss_clip_link' })

    # 右键菜单
    $cm = New-Object Windows.Controls.ContextMenu
    $mOpen = New-Object Windows.Controls.MenuItem; $mOpen.Header = '打开群星小窗面板'
    $mOpen.add_Click({ if ($script:fallback) { Open-InBrowser } else { Show-Panel } })
    $mHide = New-Object Windows.Controls.MenuItem; $mHide.Header = '关闭顶栏灵动岛'
    $mHide.add_Click({
      $script:isl.enabled = $false
      Update-Island $null
      Save-SettingPatch @{ island = $false }
    })
    [void]$cm.Items.Add($mOpen); [void]$cm.Items.Add($mHide)
    $script:isl.els['RootGrid'].ContextMenu = $cm
    Log 'Windows 顶栏灵动岛小窗已初始化'
  } catch {
    Log ('初始化灵动岛小窗失败：' + $_.Exception.Message)
  }
}

function Refresh-Island {
  if (-not $script:hubOnline -or -not $script:isl.enabled -or $script:isl.polling) { return }
  $script:isl.polling = $true
  Api-Async '/api/island' $null {
    param($res, $err)
    $script:isl.polling = $false
    if ($err -or -not $res) { return }
    try {
      $o = $res | ConvertFrom-Json
      if ($o.ok) { Update-Island $o }
    } catch { }
  }
}

# ==============================================================================
# 深空星空玻璃交互通知卡片（支持配对接受/拒绝、发现设备配对、LocalSend 接收/拒收）
# ==============================================================================
$script:toastWin = $null
$script:toastTimer = $null
$toastXaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent"
        Topmost="True" ShowInTaskbar="False" ShowActivated="False" ResizeMode="NoResize"
        SizeToContent="Height" Width="376" UseLayoutRounding="True" SnapsToDevicePixels="True"
        FontFamily="Segoe UI Variable Text, Microsoft YaHei UI, Segoe UI">
  <Window.Resources>
    <Style x:Key="ToastCloseBtn" TargetType="Button">
      <Setter Property="Width" Value="22"/>
      <Setter Property="Height" Value="22"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Focusable" Value="False"/>
      <Setter Property="Foreground" Value="#9EA7C0"/>
      <Setter Property="Background" Value="Transparent"/>
      <Setter Property="FontSize" Value="14"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="11" Background="{TemplateBinding Background}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center" Margin="0,-1,0,0"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Background" Value="#24FFFFFF"/><Setter Property="Foreground" Value="#FFFFFF"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="bd" Property="Opacity" Value="0.75"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
    <Style x:Key="ToastPillBtn" TargetType="Button">
      <Setter Property="Height" Value="26"/>
      <Setter Property="Padding" Value="13,0"/>
      <Setter Property="Margin" Value="6,0,0,0"/>
      <Setter Property="Cursor" Value="Hand"/>
      <Setter Property="Focusable" Value="False"/>
      <Setter Property="FontSize" Value="11.5"/>
      <Setter Property="Template">
        <Setter.Value>
          <ControlTemplate TargetType="Button">
            <Border x:Name="bd" CornerRadius="13" Background="{TemplateBinding Background}" BorderBrush="{TemplateBinding BorderBrush}" BorderThickness="{TemplateBinding BorderThickness}" Padding="{TemplateBinding Padding}">
              <ContentPresenter HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <ControlTemplate.Triggers>
              <Trigger Property="IsMouseOver" Value="True"><Setter TargetName="bd" Property="Opacity" Value="0.88"/></Trigger>
              <Trigger Property="IsPressed" Value="True"><Setter TargetName="bd" Property="Opacity" Value="0.72"/></Trigger>
            </ControlTemplate.Triggers>
          </ControlTemplate>
        </Setter.Value>
      </Setter>
    </Style>
  </Window.Resources>
  <Border Margin="8" CornerRadius="16" Background="#F2101424" BorderBrush="#38C9A7FF" BorderThickness="1">
    <Border.Effect>
      <DropShadowEffect BlurRadius="18" ShadowDepth="5" Opacity="0.55" Color="#000000"/>
    </Border.Effect>
    <StackPanel Margin="14,11,12,12">
      <Grid>
        <Grid.ColumnDefinitions>
          <ColumnDefinition Width="*"/>
          <ColumnDefinition Width="Auto"/>
        </Grid.ColumnDefinitions>
        <TextBlock x:Name="ToastTitle" Grid.Column="0" Text="群星" Foreground="#FFD98A" FontSize="12.5" FontWeight="SemiBold" TextTrimming="CharacterEllipsis" VerticalAlignment="Center"/>
        <Button x:Name="ToastClose" Grid.Column="1" Style="{StaticResource ToastCloseBtn}" Content="×"/>
      </Grid>
      <TextBlock x:Name="ToastBody" Text="" Foreground="#E8ECF7" FontSize="12" TextWrapping="Wrap" MaxHeight="68" Margin="0,5,0,0" LineHeight="18"/>
      <StackPanel x:Name="ToastActions" Orientation="Horizontal" HorizontalAlignment="Right" Margin="0,10,0,0"/>
    </StackPanel>
  </Border>
</Window>
'@

function Close-StarryToast {
  if ($script:toastTimer) { $script:toastTimer.Stop() }
  if ($script:toastWin) {
    try { $script:toastWin.Close() } catch { }
    $script:toastWin = $null
  }
}

function Show-StarryToast($item) {
  if (-not $item) { return }
  $title = if ($item.title) { [string]$item.title } else { '群星' }
  $body  = [string]$item.body
  $url   = [string]$item.url
  $actions = $item.actions
  $hasActions = ($null -ne $actions -and $actions.PSObject.Properties.Count -gt 0)

  # 普通无按钮通知：用深空浮窗短暂展示（不抢焦点，点击可直达面板）
  try {
    Close-StarryToast
    $reader = [Xml.XmlNodeReader]::new([xml]$toastXaml)
    $tw = [Windows.Markup.XamlReader]::Load($reader)
    $tw.add_SourceInitialized({
      param($sender, $e)
      $th = (New-Object Windows.Interop.WindowInteropHelper($sender)).Handle
      [Native]::MakeNoActivateTool($th)
    })
    $tw.FindName('ToastTitle').Text = $title
    $tw.FindName('ToastBody').Text  = $body
    $tw.FindName('ToastClose').add_Click({ Close-StarryToast })
    $actPanel = $tw.FindName('ToastActions')

    $labelMap = @{ accept = '接受'; reject = '拒绝'; pair = '配对'; once = '接收'; no = '拒收' }
    $primaryKeys = @('accept', 'pair', 'once')

    $pillStyle = $tw.TryFindResource('ToastPillBtn')
    if ($hasActions) {
      foreach ($prop in $actions.PSObject.Properties) {
        $k = $prop.Name
        $spec = $prop.Value
        $lbl = if ($labelMap.ContainsKey($k)) { $labelMap[$k] } else { $k }
        $isPri = $primaryKeys -contains $k
        $btn = New-Object Windows.Controls.Button
        if ($pillStyle) { $btn.Style = $pillStyle }
        $btn.Content = $lbl
        $btn.FontWeight = if ($isPri) { [Windows.FontWeights]::SemiBold } else { [Windows.FontWeights]::Normal }
        $btn.Foreground = if ($isPri) { Get-Brush '#0B0D17' } else { Get-Brush '#E8ECF7' }
        $btn.Background = if ($isPri) { Get-Brush '#C9A7FF' } else { Get-Brush '#1EFFFFFF' }
        $btn.BorderBrush = if ($isPri) { Get-Brush '#00FFFFFF' } else { Get-Brush '#2EFFFFFF' }
        $btn.BorderThickness = New-Object Windows.Thickness(1)
        $btn.Tag = $spec
        $btn.add_Click({
          param($s, $e)
          $sp = $s.Tag
          Close-StarryToast
          if ($sp) {
            Api-Async '/api/action' $sp {
              param($res, $err)
              if ($err) { $tray.ShowBalloonTip(3000, '群星 · 操作失败', $err, 'Warning'); return }
              try {
                $o = $res | ConvertFrom-Json
                if ($o.ok) { $tray.ShowBalloonTip(2200, '群星', ([string]$o.result), 'Info') }
                elseif ($o.error) { $tray.ShowBalloonTip(3500, '群星 · 操作失败', ([string]$o.error), 'Warning') }
              } catch { }
            }
          }
        })
        [void]$actPanel.Children.Add($btn)
      }
    }
    if ($url) {
      $btnV = New-Object Windows.Controls.Button
      if ($pillStyle) { $btnV.Style = $pillStyle }
      $btnV.Content = '查看'
      $btnV.Foreground = Get-Brush '#D8DEF2'
      $btnV.Background = Get-Brush '#18FFFFFF'
      $btnV.BorderBrush = Get-Brush '#26FFFFFF'
      $btnV.BorderThickness = New-Object Windows.Thickness(1)
      $btnV.Tag = $url
      $btnV.add_Click({
        param($s, $e)
        $u = [string]$s.Tag
        Close-StarryToast
        if ($u -match '^https?://(127\.0\.0\.1|localhost)' -and -not $script:fallback) { Show-Panel $u }
        elseif ($u) { Start-Process $u }
      })
      [void]$actPanel.Children.Add($btnV)
    }
    if ($actPanel.Children.Count -eq 0) { $actPanel.Visibility = [Windows.Visibility]::Collapsed }

    $tw.Left = -10000
    $tw.Top  = -10000
    $tw.Opacity = 0
    $tw.Show()
    $tw.UpdateLayout()
    $wa = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $dip = Get-WpfDipScale $tw
    $tw.Left = [Math]::Round(($wa.Right / $dip) - $tw.ActualWidth - 8)
    $tw.Top  = [Math]::Round(($wa.Bottom / $dip) - $tw.ActualHeight - 8)
    $tw.BeginAnimation([Windows.UIElement]::OpacityProperty, (New-Object Windows.Media.Animation.DoubleAnimation(0.0, 1.0, [Windows.Duration]([TimeSpan]::FromMilliseconds(140)))))
    $script:toastWin = $tw

    if (-not $script:toastTimer) {
      $script:toastTimer = New-Object Windows.Forms.Timer
      $script:toastTimer.add_Tick({ Close-StarryToast })
    }
    $script:toastTimer.Stop()
    $script:toastTimer.Interval = if ($hasActions) { 16000 } else { 5200 }
    $script:toastTimer.Start()
  } catch {
    Log ('通知浮窗出错：' + $_.Exception.Message)
    $tray.ShowBalloonTip(3000, $title, $body, 'Info')
  }
}

function Drain-Toasts {
  if (Test-Path $ToastLog) {
    $lines = @()
    try { $lines = Get-Content $ToastLog -Encoding UTF8 -ErrorAction SilentlyContinue } catch { }
    Remove-Item $ToastLog -Force -ErrorAction SilentlyContinue
    $last = $null
    foreach ($ln in $lines) {
      if (-not $ln -or -not $ln.Trim()) { continue }
      try { $o = $ln | ConvertFrom-Json; if ($o) { $last = $o } } catch { }
    }
    if ($last) { Show-StarryToast $last }
  }
  if (Test-Path $ToastCmd) {
    $tj = $null; try { $tj = Get-Content $ToastCmd -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
    Remove-Item $ToastCmd -Force -ErrorAction SilentlyContinue
    if ($tj -and $tj.body) { Show-StarryToast $tj }
  }
}

# ---------- 右键菜单 ----------
$menu = New-Object Windows.Forms.ContextMenuStrip
function Add-Item([string]$text, [scriptblock]$fn) { $i = $menu.Items.Add($text); $i.add_Click($fn); return $i }
Add-Item '打开小窗面板' { if ($script:fallback) { Open-InBrowser } else { Show-Panel } } | Out-Null
Add-Item '群星音乐' { Start-Process "$Base/music" } | Out-Null
Add-Item 'Stream Deck 快捷面板' { Start-Process "$Base/deck" } | Out-Null
$miIsland = Add-Item '顶栏悬浮灵动岛' {
  $script:isl.enabled = -not $script:isl.enabled
  Save-SettingPatch @{ island = $script:isl.enabled }
  if (-not $script:isl.enabled) { Update-Island $null } else { Refresh-Island }
}
$menu.Items.Add('-') | Out-Null
Add-Item '本机终端' { Act 'system' 'terminal' $null @{ kind = 'pc' } } | Out-Null
Add-Item '平板 root 终端' { Act 'system' 'terminal' 'pad' @{ kind = 'root' } } | Out-Null
Add-Item '投屏平板' { Act 'adb' 'mirror' 'pad' $null } | Out-Null
Add-Item '在浏览器里打开' { Start-Process "$Base/" } | Out-Null
$menu.Items.Add('-') | Out-Null
Add-Item '重启中台' { Stop-Hub; Start-Sleep -Milliseconds 400; $script:hubStarts = @(); Start-Hub; $script:loaded = $false } | Out-Null
$miAuto = Add-Item '开机自动启动' { Act 'system' 'autostart' $null @{ on = (-not $miAuto.Checked) } }
$menu.Items.Add('-') | Out-Null
Add-Item '退出群星' {
  $timer.Stop()
  Close-StarryToast
  if ($script:isl.win) { try { $script:isl.win.Close() } catch { } }
  Stop-Hub
  Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
  $tray.Visible = $false; $tray.Dispose(); $form.Dispose()
  [Windows.Forms.Application]::Exit()
} | Out-Null
$menu.add_Opening({
  $lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\群星.lnk'
  $miAuto.Checked = Test-Path $lnk
  $miIsland.Checked = [bool]$script:isl.enabled
})
$tray.ContextMenuStrip = $menu
$tray.add_MouseClick({ param($s, $e) if ($e.Button -eq [Windows.Forms.MouseButtons]::Left) { if ($script:fallback) { Open-InBrowser } else { Toggle-Panel } } })

# ---------- 定时循环：回调派发、中台守护、灵动岛刷新、设置监听、通知队列 ----------
$script:tick = 0
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 350
$timer.add_Tick({
  $script:tick++
  # 派发异步 HTTP 回调到 UI 线程
  $hr = $null
  while ([StarryHttp]::Results.TryDequeue([ref]$hr)) {
    if ($hr -and $script:asyncCallbacks.ContainsKey($hr.Id)) {
      $cb = $script:asyncCallbacks[$hr.Id]
      $script:asyncCallbacks.Remove($hr.Id)
      try { & $cb $hr.Body $hr.Error } catch { Log ('异步回调出错：' + $_.Exception.Message) }
    }
  }
  # 另一个实例 / 网页让面板出来或收起
  if (Test-Path $PanelCmd) {
    $c = ''; try { $c = (Get-Content $PanelCmd -Raw -Encoding UTF8).Trim() } catch { }
    Remove-Item $PanelCmd -Force -ErrorAction SilentlyContinue
    if ($c -eq 'show') { if ($script:fallback) { Open-InBrowser } else { Show-Panel } }
    elseif ($c -eq 'hide') { Hide-Panel }
    elseif ($c -eq 'toggle') { if ($script:fallback) { Open-InBrowser } else { Toggle-Panel } }
    elseif ($c -eq 'island') { $script:isl.enabled = -not $script:isl.enabled; if (-not $script:isl.enabled) { Update-Island $null } else { Refresh-Island } }
    elseif ($c -like 'open:*') { $u = $c.Substring(5); if ($script:fallback) { Open-InBrowser } else { Show-Panel $u } }
  }
  # 通知队列
  Drain-Toasts
  # 设置变了 → 同步小窗尺寸 / 置顶 / 背景 / 灵动岛开关
  $st = $null; try { $st = (Get-Item $SetFile -ErrorAction Stop).LastWriteTimeUtc.Ticks } catch { }
  if ($st -ne $script:setStamp) {
    $script:setStamp = $st
    $curS = Get-Settings
    if ($form.Visible) { Place-Panel; Apply-Backdrop }
    $wantIsl = ($curS.island -ne $false)
    if ($wantIsl -ne $script:isl.enabled) {
      $script:isl.enabled = $wantIsl
      if (-not $wantIsl) { Update-Island $null } else { Refresh-Island }
    }
  }
  # 中台守护：约每 5 秒
  if ($script:tick % 14 -eq 1) {
    if ($script:hubProc -and $script:hubProc.HasExited) {
      Log "中台退出了（code $($script:hubProc.ExitCode)），重启"
      $script:hubProc = $null; $script:hubOnline = $false
      Start-Hub; $script:loaded = $false
    } elseif (-not $script:hubProc -and $script:tick % 42 -eq 1 -and -not (Hub-Alive)) {
      Start-Hub; $script:loaded = $false
    }
  }
  if ($script:wv -and -not $script:loaded -and ($script:tick % 6 -eq 0) -and (Hub-Alive)) {
    $script:hubOnline = $true
    Load-Page
  }
  if ($script:navRetry -and ((Get-Date) - $script:navRetry).TotalSeconds -gt 2) { $script:navRetry = $null; Load-Page }
  # 灵动岛轮询：约每 3 秒（异步，不卡界面）
  if ($script:hubOnline -and $script:isl.enabled -and ($script:tick % 9 -eq 3)) { Refresh-Island }
  # 托盘状态提示：约每 10 秒（异步）
  if ($script:tick % 28 -eq 2) {
    Api-Async '/api/state' $null {
      param($res, $err)
      if ($err -or -not $res) {
        $script:hubOnline = $false
        $tray.Text = '群星 · 中台未连接'
        $tray.Icon = $IconOff
        return
      }
      try {
        $j = $res | ConvertFrom-Json
        $script:hubOnline = $true
        $parts = @()
        foreach ($p in $j.devices.PSObject.Properties) {
          $d = $p.Value; if ($d.self -or $d.discovered) { continue }
          $t = $d.tailscale; $txt = '离线'
          if ($t -and $t.online) { $txt = if ($t.path -eq 'relay') { '中继' } else { '直连' }; if ($t.latencyMs) { $txt += " $($t.latencyMs)ms" } }
          $parts += "$($d.name) $txt"
        }
        $tip = if ($parts.Count) { '群星 · ' + ($parts -join ' · ') } else { '群星 · 在线' }
        $tray.Text = $tip.Substring(0, [Math]::Min(63, $tip.Length))
        $tray.Icon = $IconOk
      } catch {
        $tray.Text = '群星 · 中台未连接'
        $tray.Icon = $IconOff
      }
    }
  }
})

Init-IslandWindow
Start-Hub
$timer.Start()
$form.add_Shown({ Apply-Backdrop })
if (-not $script:fallback) { Show-Panel } else { Start-Sleep -Seconds 2; Open-InBrowser }
$tray.ShowBalloonTip(2500, '群星', '已在右下角常驻，点星星打开小窗，顶栏已开启灵动岛', 'Info')
[Windows.Forms.Application]::Run()
Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
$mutex.ReleaseMutex()
