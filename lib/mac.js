// macOS 平台层：Windows 上用 PowerShell 做的事，在 Mac 上的对应做法都集中在这里。
// 剪贴板（pbcopy/pbpaste）、系统通知、前台 App + 空闲时间（学习统计）、响铃、静音、锁屏、打开文件/终端、找工具。
// 只在 process.platform === 'darwin' 时被调用；Windows 那边的代码不受影响。
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAC = process.platform === 'darwin';
const ENV = Object.assign({}, process.env, { LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' });

function exec(file, args, { input, timeoutMs = 8000 } = {}) {
  return new Promise(resolve => {
    const p = execFile(file, args, { env: ENV, timeout: timeoutMs, maxBuffer: 16 << 20, encoding: 'utf8' },
      (err, out) => resolve(err && err.code === 'ENOENT' ? null : String(out || '')));
    if (input != null) p.stdin.end(input);
  });
}
function detach(file, args, cwd) {
  try { const p = spawn(file, args, { cwd, env: ENV, detached: true, stdio: 'ignore' }); p.on('error', () => {}); p.unref(); return true; } catch (e) { return false; }
}
const osa = (script, args = [], lang) => exec('osascript', [...(lang ? ['-l', lang] : []), '-e', script, ...args]);
const asq = s => '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';   // AppleScript 字符串
const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";                          // shell 单引号

// ---------- 工具路径：图形界面启动时 PATH 很短，自己去常见位置找 ----------
const EXTRA_PATH = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools'),
  '/Applications/Tailscale.app/Contents/MacOS', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const KNOWN = {
  tailscale: ['/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'],
  adb: ['/opt/homebrew/bin/adb', '/usr/local/bin/adb', path.join(os.homedir(), 'Library', 'Android', 'sdk', 'platform-tools', 'adb')],
  scrcpy: ['/opt/homebrew/bin/scrcpy', '/usr/local/bin/scrcpy']
};
function isFile(f) { try { return fs.statSync(f).isFile(); } catch (e) { return false; } }
function which(name) {
  for (const f of KNOWN[name] || []) if (isFile(f)) return f;
  const dirs = [...String(process.env.PATH || '').split(':'), ...EXTRA_PATH];
  for (const d of dirs) if (d && isFile(path.join(d, name))) return path.join(d, name);
  return '';
}
// 让子进程（adb、python…）也找得到 Homebrew 里的工具
if (MAC) {
  const cur = String(process.env.PATH || '').split(':');
  process.env.PATH = [...cur, ...EXTRA_PATH.filter(d => !cur.includes(d))].filter(Boolean).join(':');
}

// ---------- 剪贴板 ----------
const readClip = () => exec('pbpaste', []);
const writeClip = text => exec('pbcopy', [], { input: String(text) });
// 把本地 PNG / JPG 图片直接写入 macOS 系统剪贴板（可直接 ⌘V 贴图）
async function writeClipImage(filePath) {
  if (!MAC || !filePath || !isFile(filePath)) return false;
  const ext = path.extname(filePath).toLowerCase();
  const cls = ext === '.jpg' || ext === '.jpeg' ? 'JPEG picture' : '«class PNGf»';
  const script = `set the clipboard to (read (POSIX file ${asq(filePath)}) as ${cls})`;
  const r = await osa(script);
  return r !== null;
}
// 读取当前前台浏览器（Chrome / Safari / Arc / Edge / Brave）活跃标签页 URL + 标题 + 视频时间戳（给 Handoff 接力用）
async function frontBrowserTab() {
  if (!MAC) return null;
  const videoJs = '(function(){var v=document.querySelector("video");return v&&v.currentTime>1?String(Math.floor(v.currentTime)):"0"})()';
  const script = `
  tell application "System Events"
    set fp to name of first application process whose frontmost is true
  end tell
  if fp is "Google Chrome" or fp is "Arc" or fp is "Microsoft Edge" or fp is "Brave Browser" then
    tell application fp
      if (count of windows) > 0 then
        set u to URL of active tab of front window
        set t to title of active tab of front window
        set sec to "0"
        if u contains "bilibili.com/video" or u contains "youtube.com/watch" or u contains "youtu.be/" then
          try
            set sec to execute active tab of front window javascript ${asq(videoJs)}
          end try
        end if
        return u & linefeed & t & linefeed & sec
      end if
    end tell
  else if fp is "Safari" then
    tell application "Safari"
      if (count of documents) > 0 then
        set u to URL of front document
        set t to name of front document
        set sec to "0"
        if u contains "bilibili.com/video" or u contains "youtube.com/watch" or u contains "youtu.be/" then
          try
            set sec to do JavaScript ${asq(videoJs)} in front document
          end try
        end if
        return u & linefeed & t & linefeed & sec
      end if
    end tell
  end if
  return ""
  `;
  const parseOut = (raw) => {
    const lines = String(raw || '').trim().split(/\r?\n/);
    if (!lines[0] || !/^https?:\/\//i.test(lines[0])) return null;
    const sec = Math.max(0, Math.floor(Number(lines[2]) || 0));
    return { url: lines[0].trim(), title: (lines[1] || '').trim(), positionSec: sec };
  };
  const hit = parseOut(await osa(script));
  if (hit) return hit;
  // 若当前前台不是浏览器，尝试回退读取已打开的 Chrome / Safari / Arc / Edge 活跃标签页
  const fallback = `
  repeat with b in {"Google Chrome", "Arc", "Safari", "Microsoft Edge", "Brave Browser"}
    if application b is running then
      try
        if b is "Safari" then
          tell application "Safari"
            if (count of documents) > 0 then
              set u to URL of front document
              set t to name of front document
              set sec to "0"
              if u contains "bilibili.com/video" or u contains "youtube.com/watch" or u contains "youtu.be/" then
                try
                  set sec to do JavaScript ${asq(videoJs)} in front document
                end try
              end if
              return u & linefeed & t & linefeed & sec
            end if
          end tell
        else
          tell application b
            if (count of windows) > 0 then
              set u to URL of active tab of front window
              set t to title of active tab of front window
              set sec to "0"
              if u contains "bilibili.com/video" or u contains "youtube.com/watch" or u contains "youtu.be/" then
                try
                  set sec to execute active tab of front window javascript ${asq(videoJs)}
                end try
              end if
              return u & linefeed & t & linefeed & sec
            end if
          end tell
        end if
      end try
    end if
  end repeat
  return ""
  `;
  return parseOut(await osa(fallback));
}
// 每 0.7 秒看一眼，变了就回调（启动时已有的内容只当作初始值）
function watchClip(cb, onInit, ms = 700) {
  let last = null, busy = false;
  const t = setInterval(async () => {
    if (busy) return; busy = true;
    try {
      const v = await readClip();
      if (v == null) return;
      if (last === null) { last = v; if (onInit) onInit(v); return; }
      if (v !== last) { last = v; if (v) cb(v); }
    } finally { busy = false; }
  }, ms);
  return { stop: () => clearInterval(t), mark: v => { last = v; } };
}

// ---------- 系统通知 ----------
// 群星.app 在跑时交给它发原生 UNUserNotificationCenter 通知（点通知/查看直接弹出右上角群星面板，不再走 osascript 误弹 Finder / 脚本编辑器）；
// 没跑菜单栏 App 时再退回 terminal-notifier 或 AppleScript 通知
const DATA_DIR = path.join(__dirname, '..', 'data');
function appAlive(dir = DATA_DIR) {
  try {
    const pid = +String(fs.readFileSync(path.join(dir, 'app.pid'), 'utf8')).trim();
    if (!pid || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}
function queueNotify(title, body = '', url = '', opts = null, dir = DATA_DIR) {
  if (typeof opts === 'string') { dir = opts; opts = null; }
  if (!appAlive(dir)) return false;
  const t = String(title || '群星').slice(0, 120);
  const b = String(body || '').slice(0, 300);
  const u = url ? String(url) : '';
  const rec = { title: t, body: b, url: u, at: Date.now() };
  if (opts && opts.category) rec.category = String(opts.category);
  if (opts && opts.actions && typeof opts.actions === 'object') rec.actions = opts.actions;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'notify.jsonl'), JSON.stringify(rec) + '\n');
    return true;
  } catch (e) { return false; }
}
function notify(title, body = '', url, opts) {
  if (queueNotify(title, body, url, opts)) return true;
  const t = String(title || '群星').slice(0, 120);
  const b = String(body || '').slice(0, 300);
  const u = url ? String(url) : '';
  const tn = which('terminal-notifier');
  if (tn) {
    const a = ['-title', t, '-message', b || ' ', '-group', 'starry-' + Date.now() % 1000, '-sender', 'com.starry.constellation'];
    if (u) a.push('-open', u);
    return detach(tn, a);
  }
  return detach('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', t, b]);
}

// ---------- 打开与置顶 ----------
const open = target => detach('open', [String(target)]);
const reveal = file => detach('open', ['-R', String(file)]);
const openText = file => detach('open', ['-t', String(file)]);
let _browserCache = { id: '', at: 0 };
async function defaultBrowserBundle() {
  if (!MAC) return '';
  if (_browserCache.id && Date.now() - _browserCache.at < 60000) return _browserCache.id;
  try {
    const plist = path.join(os.homedir(), 'Library', 'Preferences', 'com.apple.LaunchServices', 'com.apple.launchservices.secure.plist');
    const raw = await exec('plutil', ['-convert', 'json', '-o', '-', plist], { timeout: 2000 });
    if (raw) {
      const data = JSON.parse(raw);
      const list = Array.isArray(data.LSHandlers) ? data.LSHandlers : [];
      const hit = list.find(h => h && (h.LSHandlerURLScheme === 'https' || h.LSHandlerURLScheme === 'http') && h.LSHandlerRoleAll);
      if (hit && hit.LSHandlerRoleAll) {
        _browserCache = { id: String(hit.LSHandlerRoleAll), at: Date.now() };
        return _browserCache.id;
      }
    }
  } catch (e) {}
  return '';
}
// 把指定 PID 的窗口（如 scrcpy 投屏 / 单应用独立窗口）强制拉到屏幕最顶层并聚焦
function bringPidToFront(pid, { delays = [700, 1500, 2600] } = {}) {
  const n = Number(pid);
  if (!MAC || !Number.isInteger(n) || n <= 0) return false;
  const script = `tell application "System Events"
  set ps to (every process whose unix id is ${n})
  if (count of ps) > 0 then
    set p to item 1 of ps
    set frontmost of p to true
    try
      if (count of windows of p) > 0 then perform action "AXRaise" of window 1 of p
    end try
    return "ok"
  end if
end tell`;
  for (const ms of delays) {
    const t = setTimeout(() => {
      try { process.kill(n, 0); } catch (e) { if (e && e.code === 'ESRCH') return; }
      osa(script).catch(() => {});
    }, ms);
    if (t.unref) t.unref();
  }
  return true;
}
// 打开链接或目标并自动把对应窗口拉到屏幕最前面（避免接力网页留在后台）
function openFront(target) {
  const s = String(target || '');
  if (!s) return false;
  open(s);
  if (MAC && /^https?:\/\//i.test(s)) {
    const t = setTimeout(async () => {
      const bid = await defaultBrowserBundle();
      if (bid) {
        await osa(`tell application id ${asq(bid)} to activate`).catch(() => {});
      }
    }, 220);
    if (t.unref) t.unref();
  }
  return true;
}
// 新开一个「终端」窗口，在 cwd 里跑一行命令（cmd 为空就只是进到那个目录）
function terminal(cmd, cwd) {
  const line = (cwd ? 'cd ' + shq(cwd) + '; ' : '') + (cmd || '');
  return osa(`tell application "Terminal"\nactivate\ndo script ${asq(line)}\nend tell`);
}

// ---------- 电脑动作（手机上的「电脑命令」用） ----------
function ring(seconds = 30) {
  osa('set volume output muted false\nset volume output volume 100');
  const end = Date.now() + seconds * 1000;
  const once = () => { if (Date.now() < end) { const p = spawn('afplay', ['/System/Library/Sounds/Sosumi.aiff']); p.on('exit', once); p.on('error', () => {}); } };
  once();
}
const muteToggle = () => osa('set volume output muted (not (output muted of (get volume settings)))');
const lock = () => detach('pmset', ['displaysleepnow']);
const sleep = () => detach('pmset', ['sleepnow']);
const shell = (cmd, onErr) => { const p = spawn('/bin/sh', ['-c', cmd], { env: ENV, detached: true, stdio: 'ignore' }); p.on('error', e => onErr && onErr(e)); p.unref(); };

// ---------- 前台 App + 空闲时间（给学习统计，格式和 Windows 版一样：{ t 标题, p 进程名, i 空闲秒 }） ----------
// 进程名尽量对齐 Windows 版的写法，这样 lib/studycat.js 的规则两边通用
const PROC = {
  'Google Chrome': 'chrome', 'Google Chrome Canary': 'chrome', 'Microsoft Edge': 'msedge', 'Safari': 'safari', 'Firefox': 'firefox',
  'Arc': 'arc', 'Brave Browser': 'brave', 'Opera': 'opera', 'Vivaldi': 'vivaldi', 'Chromium': 'chrome',
  'Code': 'code', 'Visual Studio Code': 'code', 'Cursor': 'cursor', 'Terminal': 'terminal', 'iTerm2': 'iterm2', 'Warp': 'warp',
  'WeChat': 'WeChat', '微信': 'WeChat', 'QQ': 'QQ', 'Claude': 'claude', 'Eudic': 'eudic', '欧路词典': 'eudic'
};
const FRONT_JXA = "var se=Application('System Events');var p=se.applicationProcesses.whose({frontmost:true})[0];var n='',t='';" +
  "try{n=p.name()}catch(e){}try{var w=p.windows();if(w.length)t=w[0].name()||''}catch(e){}JSON.stringify({p:n,t:t})";
async function idleSeconds() {
  const out = await exec('ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeoutMs: 5000 });
  const m = /"HIDIdleTime"\s*=\s*(\d+)/.exec(out || '');
  return m ? Math.floor(+m[1] / 1e9) : 0;
}
const normProc = (name) => { const n = String(name || ''); return PROC[n] || n; };
const CHROMIUM_APPS = new Set(['Google Chrome', 'Google Chrome Canary', 'Arc', 'Microsoft Edge', 'Brave Browser', 'Chromium', 'Opera', 'Vivaldi']);
async function activeBrowserTab(appName) {
  if (!MAC || !appName) return null;
  let script = '';
  if (CHROMIUM_APPS.has(appName)) {
    script = `tell application ${asq(appName)}\nif (count of windows) > 0 then\nreturn (URL of active tab of front window) & linefeed & (title of active tab of front window)\nend if\nend tell`;
  } else if (appName === 'Safari') {
    script = 'tell application "Safari"\nif (count of documents) > 0 then\nreturn (URL of front document) & linefeed & (name of front document)\nend if\nend tell';
  } else return null;
  const raw = await osa(script, [], 'AppleScript');
  if (!raw) return null;
  const [u = '', t = ''] = String(raw).split(/\r?\n/);
  return { u: u.trim(), t: t.trim() };
}
async function frontmost() {
  const [raw, i] = await Promise.all([osa(FRONT_JXA, [], 'JavaScript'), idleSeconds()]);
  let o = {}; try { o = JSON.parse(String(raw || '').trim() || '{}'); } catch (e) {}
  const name = String(o.p || '');
  let t = String(o.t || ''), u = '';
  if (CHROMIUM_APPS.has(name) || name === 'Safari') {
    const tab = await activeBrowserTab(name).catch(() => null);
    if (tab) {
      if (tab.u) u = tab.u;
      if (tab.t) t = tab.t;
    }
  }
  return { t, u, p: normProc(name), app: name, i };
}
function watchForeground(cb, ms = 15000) {
  let busy = false;
  const t = setInterval(async () => {
    if (busy) return; busy = true;
    try { cb(await frontmost()); } catch (e) {} finally { busy = false; }
  }, ms);
  return { stop: () => clearInterval(t) };
}

// ---------- 其他 ----------
async function wallpaper() {
  const out = await osa('tell application "System Events" to get picture of current desktop');
  const f = String(out || '').trim();
  return f && isFile(f) ? f : null;
}
async function disks() {
  const out = await exec('df', ['-k', '-l']);
  const rows = [];
  for (const ln of String(out || '').split('\n').slice(1)) {
    const c = ln.trim().split(/\s+/);
    if (c.length < 6) continue;
    const mnt = c.slice(8).join(' ') || c[c.length - 1];
    // APFS：「/」只是只读系统卷，真正的占用在 /System/Volumes/Data
    if (!(mnt === '/' || mnt === '/System/Volumes/Data' || mnt.startsWith('/Volumes/'))) continue;
    rows.push({ mnt, name: mnt.startsWith('/Volumes/') ? path.basename(mnt) : 'Macintosh HD', used: +c[2] * 1024, free: +c[3] * 1024 });
  }
  const data = rows.find(r => r.mnt === '/System/Volumes/Data');
  return rows.filter(r => !(data && r.mnt === '/'));
}
async function sysinfo() {
  const [ver, cpu, mem] = await Promise.all([exec('sw_vers', ['-productVersion']), exec('sysctl', ['-n', 'machdep.cpu.brand_string']), exec('sysctl', ['-n', 'hw.memsize'])]);
  return { os: 'macOS ' + String(ver || '').trim(), cpu: String(cpu || '').trim(), memGB: Math.round(+String(mem || '0').trim() / 1073741824) };
}

// 开机自启：~/Library/LaunchAgents 里放一个登录时打开 群星.app 的 plist
const AGENT = path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.starry.constellation.login.plist');
function appPath() {
  for (const p of [path.join(os.homedir(), 'Applications', '群星.app'), '/Applications/群星.app']) if (fs.existsSync(p)) return p;
  return null;
}
function autostart(on) {
  if (!on) { try { fs.unlinkSync(AGENT); } catch (e) {} return false; }
  const app = appPath();
  if (!app) throw new Error('没找到 群星.app（先运行 app/mac/build.sh 安装）');
  fs.mkdirSync(path.dirname(AGENT), { recursive: true });
  fs.writeFileSync(AGENT, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.starry.constellation.login</string>
  <key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-g</string><string>${app}</string></array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`);
  return true;
}
const autostartOn = () => isFile(AGENT);

// ---------- Mac 本机权限检测与系统设置直达（星枢 Mac 端用） ----------
const PERM_SETTINGS = {
  accessibility: { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility', name: '辅助功能' },
  automation:    { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Automation', name: '自动化' },
  notifications: { url: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension', name: '系统通知' },
  bluetooth:     { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Bluetooth', name: '蓝牙' },
  localnet:      { url: 'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork', name: '本地网络' }
};

function openPermSettings(key) {
  if (!MAC) throw new Error('仅 macOS 支持直达系统权限设置');
  const item = PERM_SETTINGS[String(key || '')];
  if (!item) throw new Error('未知的系统设置项：' + key);
  open(item.url);
  return '已打开系统设置 → ' + item.name;
}

function readNotifPermFromLog(dir = DATA_DIR) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
    const lines = raw.split(/\r?\n/).slice(-300).reverse();
    for (const ln of lines) {
      if (ln.includes('通知权限：已允许')) return 'granted';
      if (ln.includes('通知权限：未允许') || ln.includes('系统未开启「群星」通知权限')) return 'denied';
    }
  } catch (e) {}
  return 'unknown';
}

function readBleFromLog(dir = DATA_DIR) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
    const lines = raw.split(/\r?\n/).slice(-200).reverse();
    for (const ln of lines) {
      if (ln.includes('BLE 开始扫描')) return 'poweredOn';
      if (ln.includes('蓝牙未授权') || ln.includes('unauthorized')) return 'unauthorized';
      if (ln.includes('蓝牙已关闭') || ln.includes('poweredOff')) return 'poweredOff';
    }
  } catch (e) {}
  return '';
}

async function checkPerms(hub) {
  if (!MAC) {
    return { platform: process.platform, host: os.hostname(), checkedAt: Date.now(), summary: { ok: 0, warn: 0, fail: 0, total: 0 }, items: [] };
  }
  const [axRaw, fm] = await Promise.all([
    osa('ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "1" : "0"', [], 'JavaScript'),
    frontmost().catch(() => ({ t: '', p: '', app: '', i: 0 }))
  ]);
  const axTrusted = String(axRaw || '').trim() === '1' || !!fm.t;
  const autoOk = !!fm.app;
  const alive = appAlive();
  const notifLog = readNotifPermFromLog();

  // 蓝牙（BLE 扫描状态由群星.app 实时上报到 starlink 适配器；中台刚重启尚未收到新一轮上报时从 app.log 回溯）
  const slA = hub && hub.adapter ? hub.adapter('starlink') : null;
  const ble = (slA && slA.ble) || {};
  let bleState = String(ble.state || '');
  let bleScanning = !!ble.scanning;
  if ((!bleState || (bleState === 'off' && !ble.lastAt)) && alive) {
    const logged = readBleFromLog();
    if (logged) { bleState = logged; if (logged === 'poweredOn') bleScanning = true; }
  }

  // 本地网络 & 1716 端口 & Tailscale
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

  // 工具链
  const adbPath = which('adb');
  const scrcpyPath = which('scrcpy');
  const tsPath = which('tailscale');
  const missingTools = [!adbPath && 'adb', !scrcpyPath && 'scrcpy', !tsPath && 'tailscale'].filter(Boolean);

  const items = [
    {
      id: 'accessibility',
      name: '辅助功能（Accessibility）',
      status: axTrusted ? 'ok' : (autoOk ? 'warn' : 'fail'),
      detail: axTrusted
        ? '已授权：可读取窗口标题，支持学习统计与前台状态识别'
        : '未授权：无法读取窗口标题，请在「系统设置 → 隐私与安全性 → 辅助功能」勾选群星',
      settingKey: 'accessibility'
    },
    {
      id: 'automation',
      name: '自动化控制（System Events）',
      status: autoOk ? 'ok' : 'fail',
      detail: autoOk
        ? `已授权：当前前台 ${fm.app}，浏览器接力与系统指令可用`
        : '未授权控制 System Events：浏览器接力 Handoff、前台监控与桌面指令受限',
      settingKey: 'automation'
    },
    {
      id: 'notifications',
      name: '系统通知与菜单栏常驻',
      status: !alive ? 'warn' : (notifLog === 'denied' ? 'fail' : 'ok'),
      detail: !alive
        ? '群星.app 菜单栏未运行（当前仅命令行中台在跑）'
        : (notifLog === 'denied'
          ? '系统未开启「群星」通知权限，请在系统设置里允许通知'
          : '群星.app 运行中，原生系统通知与灵动岛就绪'),
      settingKey: 'notifications'
    },
    {
      id: 'bluetooth',
      name: '蓝牙权限（BLE 加密 IP 发现）',
      status: bleState === 'poweredOn' ? 'ok' : (bleState === 'unauthorized' ? 'fail' : 'warn'),
      detail: bleState === 'poweredOn'
        ? (bleScanning ? '已授权并开启，正在后台扫描同账号设备 IP 广播' : '蓝牙已开启')
        : bleState === 'unauthorized'
          ? '未授予蓝牙权限：请在「系统设置 → 隐私与安全性 → 蓝牙」勾选群星'
          : bleState === 'poweredOff'
            ? 'Mac 蓝牙未开启（打开后可自动发现换网设备的最新 IP）'
            : `蓝牙状态：${bleState || '等待群星.app 上报'}`,
      settingKey: 'bluetooth'
    },
    {
      id: 'network',
      name: '本地网络 · 1716 端口 · Tailscale',
      status: portConflict ? 'fail' : (lanIps.length || tsOn ? 'ok' : 'warn'),
      detail: portConflict
        ? '1716 端口被占用（可能与 KDE Connect 冲突，影响星链发现）'
        : `${lanIps.length ? '局域网 ' + lanIps.slice(0, 2).join(', ') : '无局域网 IP'} · 1716 端口正常 · Tailscale ${tsOn ? '运行中' : '未运行'}`,
      settingKey: 'localnet'
    },
    {
      id: 'tools',
      name: '本机工具链（adb / scrcpy / tailscale）',
      status: !adbPath ? 'fail' : (missingTools.length ? 'warn' : 'ok'),
      detail: !missingTools.length
        ? 'adb、scrcpy、tailscale 均已就绪（支持无线 ADB、单应用投屏与内网穿透）'
        : (!adbPath ? '缺少 adb：无法连接有线/无线 ADB 及一键修复手机权限' : `adb 已就绪；缺少 ${missingTools.join('、')}`)
    }
  ];

  const summary = {
    ok: items.filter(x => x.status === 'ok').length,
    warn: items.filter(x => x.status === 'warn').length,
    fail: items.filter(x => x.status === 'fail').length,
    total: items.length
  };
  return { platform: 'darwin', host: os.hostname(), checkedAt: Date.now(), summary, items };
}

module.exports = {
  MAC, which, exec, osa, shq, readClip, writeClip, writeClipImage, frontBrowserTab, activeBrowserTab, watchClip, notify, open, openFront, bringPidToFront, defaultBrowserBundle, reveal, openText, terminal,
  ring, muteToggle, lock, sleep, shell, frontmost, watchForeground, normProc, idleSeconds, wallpaper, disks, sysinfo,
  autostart, autostartOn, appPath, appAlive, queueNotify, PERM_SETTINGS, openPermSettings, checkPerms
};
