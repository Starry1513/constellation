// Windows 平台层：与 lib/mac.js 对称，封装 Windows 专用的剪贴板、前台浏览器标签页读取、
// 窗口置顶、安全打开链接、本机环境/权限体检、Windows 设置直达、托盘通知队列与原生授权确认框。
// 零第三方依赖，仅在 process.platform === 'win32' 时执行系统调用。
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const WIN = process.platform === 'win32';
const ROOT = path.join(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');

const BROWSER_PROCS = new Set([
  'chrome', 'msedge', 'brave', 'firefox', 'arc', 'vivaldi', 'opera', 'chromium', '360chrome', 'qqbrowser'
]);

const isFile = p => { try { return !!p && fs.statSync(p).isFile(); } catch (e) { return false; } };

function psEncoded(script, { timeoutMs = 8000, sta = false, input = null } = {}) {
  if (!WIN) return Promise.resolve({ code: -1, out: '', err: 'not win32', timeout: false });
  const args = ['-NoProfile', '-NonInteractive'];
  if (sta) args.push('-STA');
  args.push('-EncodedCommand', Buffer.from(String(script || ''), 'utf16le').toString('base64'));
  return new Promise((resolve) => {
    const p = execFile('powershell.exe', args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        out: String(stdout || ''),
        err: String(stderr || ''),
        timeout: !!(err && err.killed),
      });
    });
    if (input != null) {
      try { p.stdin.end(String(input)); } catch (e) {}
    }
  });
}

function detach(file, args) {
  if (!WIN) return false;
  try {
    const p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
    p.on('error', () => {});
    p.unref();
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- URL 与浏览器解析工具（可跨平台单测） ----------
function normalizeBrowserUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048 || /\s/.test(s)) return null;
  if (/^https?:\/\/[^\s"'<>]+$/i.test(s)) return s;
  if (/^(?:chrome|edge|about|file|view-source|devtools|brave|opera|vivaldi|arc|javascript|data):/i.test(s)) return null;
  // Chrome / Edge 地址栏常常隐藏 https:// 前缀（如 www.bilibili.com/video/BV1... 或 github.com/...）
  if (/^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d{1,5})?(?:\/[^\s"'<>]*)?$/i.test(s)) {
    const isLocal = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.)/i.test(s);
    return (isLocal ? 'http://' : 'https://') + s;
  }
  return null;
}

function extractUrlTimestamp(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const t = u.searchParams.get('t') || u.searchParams.get('start') || '';
    if (!t) return 0;
    const m = String(t).match(/^(\d+)s?$/i);
    if (m) return Math.max(0, Number(m[1]) || 0);
    const hms = String(t).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i);
    if (hms && (hms[1] || hms[2] || hms[3])) {
      return (Number(hms[1] || 0) * 3600) + (Number(hms[2] || 0) * 60) + Number(hms[3] || 0);
    }
  } catch (e) {}
  return 0;
}

function parseBrowserTabOutput(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  let obj = null;
  try {
    obj = JSON.parse(txt);
  } catch (e) {
    try {
      const b64 = txt.split(/\r?\n/).reverse().find(l => l.trim().startsWith('TAB '));
      if (b64) obj = JSON.parse(Buffer.from(b64.trim().slice(4), 'base64').toString('utf8'));
    } catch (e2) {}
  }
  if (!obj || typeof obj !== 'object') return null;
  const url = normalizeBrowserUrl(obj.url || obj.u);
  if (!url) return null;
  const title = String(obj.title || obj.t || '').trim();
  const proc = String(obj.proc || obj.p || '').trim();
  const positionSec = Math.max(0, Math.floor(Number(obj.positionSec) || extractUrlTimestamp(url) || 0));
  return { url, title, proc, positionSec };
}

// ---------- 剪贴板 ----------
async function readClip() {
  if (!WIN) return '';
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$t = ""',
    'try { if ([Windows.Forms.Clipboard]::ContainsText()) { $t = [Windows.Forms.Clipboard]::GetText() } } catch {}',
    '[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t)))'
  ].join('; ');
  const r = await psEncoded(ps, { timeoutMs: 5000, sta: true });
  if (r.code !== 0 || !r.out.trim()) return '';
  try { return Buffer.from(r.out.trim(), 'base64').toString('utf8'); } catch (e) { return ''; }
}

async function writeClip(text) {
  if (!WIN) return false;
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$b = [Console]::In.ReadToEnd().Trim()',
    '$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b))',
    'if ($t.Length -gt 0) { [Windows.Forms.Clipboard]::SetText($t) }'
  ].join('; ');
  const r = await psEncoded(ps, { timeoutMs: 6000, sta: true, input: Buffer.from(String(text || ''), 'utf8').toString('base64') });
  return r.code === 0;
}

async function writeClipImage(filePath) {
  if (!WIN || !filePath || !isFile(filePath)) return false;
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    '$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))',
    '$img = [Drawing.Image]::FromFile($p)',
    'try { [Windows.Forms.Clipboard]::SetImage($img) } finally { $img.Dispose() }'
  ].join('; ');
  const r = await psEncoded(ps, { timeoutMs: 10000, sta: true, input: Buffer.from(String(filePath), 'utf8').toString('base64') });
  return r.code === 0;
}

// ---------- 前台浏览器标签页（Windows UIAutomation，无需调试端口，支持 Chrome / Edge / Brave / Firefox / Arc / Vivaldi / Opera） ----------
const UIA_TAB_SCRIPT = `
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinTabNative {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int max);
}
"@
$browsers = @('chrome','msedge','brave','firefox','arc','vivaldi','opera','chromium')
function Get-WinTitle([IntPtr]$h) {
  $sb = New-Object System.Text.StringBuilder 512
  [void][WinTabNative]::GetWindowText($h, $sb, 512)
  return $sb.ToString()
}
function Read-BrowserUrl([IntPtr]$h, [string]$procName) {
  if ($h -eq [IntPtr]::Zero) { return $null }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    if ($null -eq $root) { return $null }
    $cond = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    )
    $edits = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
    $best = ''
    for ($i = 0; $i -lt $edits.Count -and $i -lt 25; $i++) {
      $el = $edits.Item($i)
      $nm = ''
      $aid = ''
      try { $nm = [string]$el.Current.Name } catch {}
      try { $aid = [string]$el.Current.AutomationId } catch {}
      $vp = $null
      if (-not $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) { continue }
      $val = ''
      try { $val = [string]$vp.Current.Value } catch {}
      $val = $val.Trim()
      if (-not $val) { continue }
      $isAddr = ($nm -match 'Address|地址|Search|搜索|URL|Location|网址') -or ($aid -match 'url|address|omnibox|view_1022')
      if ($isAddr) { $best = $val; break }
      if (-not $best -and ($val -match '^https?://' -or $val -match '^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+(/|$)')) { $best = $val }
    }
    if ($best) {
      return @{ url = $best; title = (Get-WinTitle $h); proc = $procName }
    }
  } catch {}
  return $null
}

$res = $null
$fg = [WinTabNative]::GetForegroundWindow()
if ($fg -ne [IntPtr]::Zero) {
  $fpid = [uint32]0
  [void][WinTabNative]::GetWindowThreadProcessId($fg, [ref]$fpid)
  try {
    $fp = (Get-Process -Id $fpid -ErrorAction Stop).ProcessName.ToLower()
    if ($browsers -contains $fp) {
      $res = Read-BrowserUrl $fg $fp
    }
  } catch {}
}
if ($null -eq $res) {
  foreach ($bn in $browsers) {
    $ps = Get-Process -Name $bn -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero }
    foreach ($p in $ps) {
      $res = Read-BrowserUrl $p.MainWindowHandle $bn
      if ($null -ne $res) { break }
    }
    if ($null -ne $res) { break }
  }
}
if ($null -ne $res) {
  $json = $res | ConvertTo-Json -Compress
  [Console]::Out.WriteLine('TAB ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
}
`;

let _tabCache = { at: 0, val: null };
async function frontBrowserTab({ maxAgeMs = 1500 } = {}) {
  if (!WIN) return null;
  if (_tabCache.at && Date.now() - _tabCache.at < maxAgeMs) return _tabCache.val;
  const r = await psEncoded(UIA_TAB_SCRIPT, { timeoutMs: 4500 });
  const parsed = r.code === 0 ? parseBrowserTabOutput(r.out) : null;
  _tabCache = { at: Date.now(), val: parsed };
  return parsed;
}

async function activeBrowserTab(procName) {
  if (!WIN) return null;
  const pn = String(procName || '').toLowerCase().replace(/\.exe$/i, '');
  if (pn && !BROWSER_PROCS.has(pn)) return null;
  const tab = await frontBrowserTab({ maxAgeMs: 4000 });
  if (!tab) return null;
  if (pn && tab.proc && tab.proc.toLowerCase() !== pn) return null;
  return { u: tab.url, t: tab.title };
}

// ---------- 安全打开链接 & 置顶窗口 ----------
// 不用 `cmd /c start "" <url>`：遇到含 `&` 的链接（如 YouTube ?v=xxx&t=83s）会被 cmd 截断！
function open(target) {
  const s = String(target || '').trim();
  if (!WIN || !s) return false;
  if (/^ms-settings:/i.test(s)) return detach('explorer.exe', [s]);
  if (/^https?:\/\//i.test(s)) return detach('rundll32.exe', ['url.dll,FileProtocolHandler', s]);
  return detach('explorer.exe', [s]);
}

function openFront(target) {
  const s = String(target || '').trim();
  if (!WIN || !s) return false;
  if (/^https?:\/\//i.test(s)) {
    // rundll32 url.dll,FileProtocolHandler 原生调用 ShellExecuteW，完整保留 & 参数并激活默认浏览器前台
    return detach('rundll32.exe', ['url.dll,FileProtocolHandler', s]);
  }
  return open(s);
}

function bringPidToFront(pid, { delays = [700, 1500, 2600] } = {}) {
  const n = Number(pid);
  if (!WIN || !Number.isInteger(n) || n <= 0) return false;
  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinRaise {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  public static void FocusPid(uint targetPid) {
    EnumWindows((h, l) => {
      uint p = 0; GetWindowThreadProcessId(h, out p);
      if (p == targetPid && IsWindowVisible(h)) {
        ShowWindow(h, 9);
        BringWindowToTop(h);
        SetForegroundWindow(h);
        return false;
      }
      return true;
    }, IntPtr.Zero);
  }
}
"@
[WinRaise]::FocusPid([uint32]${n})
`;
  for (const ms of delays) {
    const t = setTimeout(() => {
      try { process.kill(n, 0); } catch (e) { if (e && e.code === 'ESRCH') return; }
      psEncoded(script, { timeoutMs: 3000 }).catch(() => {});
    }, ms);
    if (t.unref) t.unref();
  }
  return true;
}

// ---------- 托盘存活检测与通知队列 ----------
function trayAlive(dir = DATA_DIR) {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'tray.pid'), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function queueToast(title, body = '', url = '', opts = null, dir = DATA_DIR) {
  if (!WIN && dir === DATA_DIR) return false;
  const t = String(title || '群星').slice(0, 120);
  const b = String(body || '').slice(0, 300);
  const u = url ? String(url) : '';
  const rec = { title: t, body: b, url: u, at: Date.now() };
  if (opts && opts.category) rec.category = String(opts.category);
  if (opts && opts.actions && typeof opts.actions === 'object') rec.actions = opts.actions;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'toast.jsonl'), JSON.stringify(rec) + '\n', 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

// ---------- Windows 本机权限与运行环境体检（与 lib/mac.js 对称） ----------
const PERM_SETTINGS = {
  notifications: { url: 'ms-settings:notifications', name: '系统通知与操作' },
  bluetooth:     { url: 'ms-settings:bluetooth', name: '蓝牙和其他设备' },
  network:       { url: 'ms-settings:network-status', name: '网络和 Internet' },
  firewall:      { url: 'ms-settings:windowsdefender', name: 'Windows 安全中心 / 防火墙' },
  startup:       { url: 'ms-settings:startupapps', name: '启动应用' },
  privacy:       { url: 'ms-settings:privacy', name: '隐私和安全性' },
};

function openPermSettings(key) {
  if (!WIN) throw new Error('仅 Windows 支持直达 Windows 系统设置');
  const item = PERM_SETTINGS[String(key || '')];
  if (!item) throw new Error('未知的系统设置项：' + key);
  open(item.url);
  return '已打开 Windows 设置 → ' + item.name;
}

function resolveToolPath(hub, key) {
  const v = hub && typeof hub.tool === 'function' ? hub.tool(key) : '';
  if (!v) return null;
  if (/[\\/]/.test(v)) {
    const abs = path.isAbsolute(v) ? v : path.resolve(ROOT, v);
    return isFile(abs) ? abs : null;
  }
  const exts = ['.exe', '.cmd', '.bat', ''];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const d of dirs) {
    for (const ext of exts) {
      const cand = path.join(d, v.toLowerCase().endsWith(ext) ? v : v + ext);
      if (isFile(cand)) return cand;
    }
  }
  return null;
}

// ---------- Windows 防火墙自检（检测当前网络分类与 node.exe 入站拦截） ----------
function parseFirewallCheckOutput(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return { ok: true, blocked: false, unknown: true, netName: null, category: null, blockCount: 0, allowCount: 0 };
  try {
    const obj = JSON.parse(txt);
    const profiles = Array.isArray(obj.profiles) ? obj.profiles : (obj.profiles ? [obj.profiles] : []);
    const fwProfiles = Array.isArray(obj.fwProfiles) ? obj.fwProfiles : (obj.fwProfiles ? [obj.fwProfiles] : []);
    const rules = Array.isArray(obj.rules) ? obj.rules : (obj.rules ? [obj.rules] : []);
    // 优先选真实 WLAN / 以太网连接（过滤 Tailscale / Radmin / vgate 等虚拟网卡）
    const isVirt = s => /tailscale|radmin|vgate|wintun|vethernet|wsl|vmware|virtualbox|zerotier/i.test(String(s || ''));
    const active = profiles.find(p => !isVirt(p.InterfaceAlias) && !isVirt(p.Name)) || profiles[0] || null;
    const category = active ? String(active.NetworkCategory || '') : '';
    const netName = active ? String(active.Name || active.InterfaceAlias || '') : '';
    const fw = fwProfiles.find(f => String(f.Name || '').toLowerCase() === category.toLowerCase());
    const fwEnabled = fw ? (fw.Enabled === true || fw.Enabled === 1 || String(fw.Enabled).toLowerCase() === 'true') : true;

    const matchProfile = (ruleProfile, cat) => {
      const rp = String(ruleProfile || '').toLowerCase();
      if (!rp || rp === 'any' || rp === '0') return true;
      return !cat || rp.includes(cat.toLowerCase());
    };
    let blockCount = 0;
    let allowCount = 0;
    for (const r of rules) {
      const en = r.Enabled === true || r.Enabled === 1 || String(r.Enabled).toLowerCase() === 'true';
      if (!en) continue;
      if (String(r.Direction || '').toLowerCase() !== 'inbound' && r.Direction !== 1) continue;
      if (!matchProfile(r.Profile, category)) continue;
      const act = String(r.Action || '').toLowerCase();
      if (act === 'block' || r.Action === 4) blockCount++;
      else if (act === 'allow' || r.Action === 2) allowCount++;
    }
    const blocked = !!(fwEnabled && blockCount > 0);
    return { ok: !blocked, blocked, fwEnabled, netName, category, blockCount, allowCount };
  } catch (e) {
    return { ok: true, blocked: false, unknown: true, error: e.message };
  }
}

let _fwCache = { at: 0, val: null };
async function checkFirewall({ maxAgeMs = 30000 } = {}) {
  if (!WIN) return { ok: true, blocked: false, unsupported: true };
  if (_fwCache.val && Date.now() - _fwCache.at < maxAgeMs) return _fwCache.val;
  const ps = [
    '$p = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue | Select-Object Name,InterfaceAlias,@{n="NetworkCategory";e={$_.NetworkCategory.ToString()}})',
    '$f = @(Get-NetFirewallProfile -ErrorAction SilentlyContinue | Select-Object Name,Enabled)',
    '$r = @(Get-NetFirewallRule -Direction Inbound -Enabled True -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match "Node\\.js|Starry|群星" } | ForEach-Object { $af = $_ | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue; [PSCustomObject]@{ DisplayName=$_.DisplayName; Action=$_.Action.ToString(); Direction=$_.Direction.ToString(); Enabled=$_.Enabled.ToString(); Profile=$_.Profile.ToString(); Program=$af.Program } } | Where-Object { !$_.Program -or $_.Program -match "node\\.exe" })',
    '[PSCustomObject]@{ profiles=$p; fwProfiles=$f; rules=$r } | ConvertTo-Json -Depth 4 -Compress'
  ].join('; ');
  const r = await psEncoded(ps, { timeoutMs: 4500 });
  const parsed = r.code === 0 ? parseFirewallCheckOutput(r.out) : { ok: true, blocked: false, unknown: true };
  _fwCache = { at: Date.now(), val: parsed };
  return parsed;
}

/** 生成标准的 Windows 防火墙放行命令（需管理员 UAC 确认，仅在用户主动触发时使用） */
function firewallFixCommand(nodeExe = process.execPath) {
  const exe = String(nodeExe || 'C:\\Program Files\\nodejs\\node.exe').replace(/'/g, "''");
  return [
    `Get-NetFirewallRule -Direction Inbound -Action Block -ErrorAction SilentlyContinue | Where-Object { ($_.DisplayName -match 'Node\\.js') -and (($_ | Get-NetFirewallApplicationFilter -EA SilentlyContinue).Program -like '*node.exe*') } | Set-NetFirewallRule -Action Allow`,
    `if (-not (Get-NetFirewallRule -DisplayName 'Starry Hub (Node.js Inbound)' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'Starry Hub (Node.js Inbound)' -Direction Inbound -Action Allow -Program '${exe}' -Profile Any | Out-Null }`
  ].join('; ');
}

function fixFirewall() {
  if (!WIN) throw new Error('仅 Windows 支持一键放行防火墙');
  const cmd = firewallFixCommand(process.execPath);
  const enc = Buffer.from(cmd, 'utf16le').toString('base64');
  // 使用系统标准 UAC 提权弹窗（由用户亲自确认授权）
  const launch = `Start-Process powershell.exe -Verb RunAs -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'`;
  _fwCache = { at: 0, val: null };
  return psEncoded(launch, { timeoutMs: 10000 }).then(r => {
    if (r.code !== 0) throw new Error('未完成管理员授权或已取消');
    return '已请求 Windows 管理员授权放行 Node.js 入站防火墙（请在 UAC 弹窗点击“是”）';
  });
}

async function checkPerms(hub) {
  const alive = trayAlive();
  const wvDll = path.join(ROOT, 'app', 'webview2', 'Microsoft.Web.WebView2.Core.dll');
  const hasWv2 = isFile(wvDll);

  const slA = hub && hub.adapter ? hub.adapter('starlink') : null;
  const ble = (slA && slA.ble) || {};
  const shineA = hub && hub.adapter ? hub.adapter('shine') : null;
  const shineRunning = !!(shineA && shineA.proc);
  const bleState = String(ble.state || (shineRunning ? 'poweredOn' : 'off'));

  let lanIps = [];
  try {
    const { lanNets } = require('./probe');
    lanIps = (lanNets() || []).map(x => x.address || x.ip).filter(Boolean);
  } catch (e) {}
  const clipA = hub && hub.adapter ? hub.adapter('clip') : null;
  const portConflict = !!(clipA && clipA.portConflict);
  const tsA = hub && hub.adapter ? hub.adapter('tailscale') : null;
  const tsNote = (hub && hub.state && hub.state.adapters && hub.state.adapters.tailscale && hub.state.adapters.tailscale.note)
    || (tsA && tsA.lastNote) || {};
  const tsOn = tsNote.backend === 'Running';

  const adbPath = resolveToolPath(hub, 'adb');
  const scrcpyPath = resolveToolPath(hub, 'scrcpy');
  const tsPath = resolveToolPath(hub, 'tailscale');
  const missingTools = [!adbPath && 'adb', !scrcpyPath && 'scrcpy', !tsPath && 'tailscale'].filter(Boolean);
  const fw = await checkFirewall().catch(() => ({ ok: true, blocked: false }));

  const items = [
    {
      id: 'tray',
      name: '群星托盘与 Windows 悬浮小窗',
      status: alive && hasWv2 ? 'ok' : (hasWv2 ? 'warn' : 'fail'),
      detail: alive
        ? (hasWv2 ? '群星托盘运行中，右下角磨砂小窗与顶栏灵动岛就绪' : '托盘运行中，但缺少 WebView2 DLL（将以浏览器窗口打开）')
        : '托盘未运行（当前仅命令行中台在跑；双击 群星.exe 或 群星.vbs 可启动右下角小窗与顶栏灵动岛）',
      settingKey: 'startup',
    },
    {
      id: 'notifications',
      name: 'Windows 系统通知与交互弹窗',
      status: alive ? 'ok' : 'warn',
      detail: alive
        ? '托盘交互卡片与系统通知已就绪（支持配对确认与 LocalSend 接收）'
        : '仅使用系统 Toast；启动群星托盘后可使用深空玻璃交互通知卡片',
      settingKey: 'notifications',
    },
    {
      id: 'handoff',
      name: '桌面接力（UIAutomation 浏览器读取）',
      status: 'ok',
      detail: 'Windows 原生 UIAutomation 已就绪（免额外权限，支持 Chrome / Edge / Brave / Firefox 网页接力）',
    },
    {
      id: 'bluetooth',
      name: '蓝牙 BLE 加密发现（群星闪耀）',
      status: bleState === 'poweredOn' || shineRunning ? 'ok' : 'warn',
      detail: shineRunning
        ? '群星闪耀 BLE 扫描/广播运行中，自动发现换网设备 IP'
        : '未开启蓝牙扫描（可选：在「依赖与模块」启用 shine 或在系统设置打开蓝牙）',
      settingKey: 'bluetooth',
    },
    {
      id: 'network',
      name: '本地网络 · 1716 端口 · 防火墙 · Tailscale',
      status: (portConflict || fw.blocked) ? 'fail' : (lanIps.length || tsOn ? 'ok' : 'warn'),
      detail: portConflict
        ? '1716 端口被占用（可能与 KDE Connect 冲突，影响星链发现）'
        : (fw.blocked
          ? `防火墙拦截了 Node.js 入站（当前 ${fw.netName || 'Wi-Fi'} 为 ${fw.category || 'Public'} 公用网络，${fw.blockCount} 条 Block 规则），星链/局域网回连会被阻断，请将网络改为专用或放行 node.exe`
          : `${lanIps.length ? '局域网 ' + lanIps.slice(0, 2).join(', ') : '无局域网 IP'} · 1716 端口正常 · 防火墙正常 · Tailscale ${tsOn ? '运行中' : '未运行'}`),
      settingKey: fw.blocked ? 'firewall' : 'network',
    },
    {
      id: 'tools',
      name: '本机工具链（adb / scrcpy / tailscale）',
      status: !adbPath ? 'fail' : (missingTools.length ? 'warn' : 'ok'),
      detail: !missingTools.length
        ? 'adb、scrcpy、tailscale 均已就绪（支持无线 ADB、单应用独立小窗与内网穿透）'
        : (!adbPath ? '缺少 adb：无法连接有线/无线 ADB 及一键修复手机权限' : `adb 已就绪；缺少 ${missingTools.join('、')}`),
      settingKey: 'firewall',
    },
  ];

  const summary = {
    ok: items.filter(x => x.status === 'ok').length,
    warn: items.filter(x => x.status === 'warn').length,
    fail: items.filter(x => x.status === 'fail').length,
    total: items.length,
  };
  return { platform: 'win32', host: os.hostname(), checkedAt: Date.now(), summary, items };
}

// ---------- Windows 原生 MCP OAuth 桌面授权确认框 ----------
function approvePopup(title, message, timeoutSec = 120) {
  if (!WIN) return Promise.resolve('unsupported');
  const tB64 = Buffer.from(String(title || '✦ 群星 MCP 授权请求'), 'utf8').toString('base64');
  const mB64 = Buffer.from(String(message || ''), 'utf8').toString('base64');
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${tB64}'))
$m = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${mB64}'))
$f = New-Object Windows.Forms.Form
$f.TopMost = $true
$f.StartPosition = 'CenterScreen'
$f.ShowInTaskbar = $false
$f.Opacity = 0
$f.Size = New-Object Drawing.Size(1, 1)
$f.Show()
$r = [Windows.Forms.MessageBox]::Show($f, $m, $t, [Windows.Forms.MessageBoxButtons]::YesNo, [Windows.Forms.MessageBoxIcon]::Warning, [Windows.Forms.MessageBoxDefaultButton]::Button1)
$f.Close()
if ($r -eq [Windows.Forms.DialogResult]::Yes) { Write-Output 'APPROVE' } else { Write-Output 'DENY' }
`;
  return psEncoded(ps, { timeoutMs: Math.max(10, Number(timeoutSec) || 120) * 1000, sta: true })
    .then(r => (r.timeout ? 'timeout' : (String(r.out || '').trim() === 'APPROVE' ? 'approved' : 'denied')));
}

module.exports = {
  WIN,
  BROWSER_PROCS,
  DATA_DIR,
  PERM_SETTINGS,
  psEncoded,
  normalizeBrowserUrl,
  extractUrlTimestamp,
  parseBrowserTabOutput,
  readClip,
  writeClip,
  writeClipImage,
  frontBrowserTab,
  activeBrowserTab,
  open,
  openFront,
  bringPidToFront,
  trayAlive,
  queueToast,
  openPermSettings,
  parseFirewallCheckOutput,
  checkFirewall,
  firewallFixCommand,
  fixFirewall,
  checkPerms,
  approvePopup,
};
