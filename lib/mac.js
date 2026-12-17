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
function queueNotify(title, body = '', url = '', dir = DATA_DIR) {
  if (!appAlive(dir)) return false;
  const t = String(title || '群星').slice(0, 120);
  const b = String(body || '').slice(0, 300);
  const u = url ? String(url) : '';
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'notify.jsonl'), JSON.stringify({ title: t, body: b, url: u, at: Date.now() }) + '\n');
    return true;
  } catch (e) { return false; }
}
function notify(title, body = '', url) {
  if (queueNotify(title, body, url)) return true;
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

// ---------- 打开 ----------
const open = target => detach('open', [String(target)]);
const reveal = file => detach('open', ['-R', String(file)]);
const openText = file => detach('open', ['-t', String(file)]);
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
async function frontmost() {
  const [raw, i] = await Promise.all([osa(FRONT_JXA, [], 'JavaScript'), idleSeconds()]);
  let o = {}; try { o = JSON.parse(String(raw || '').trim() || '{}'); } catch (e) {}
  const name = String(o.p || '');
  return { t: String(o.t || ''), p: PROC[name] || name, app: name, i };
}
function watchForeground(cb, ms = 3000) {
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

module.exports = {
  MAC, which, exec, osa, shq, readClip, writeClip, watchClip, notify, open, reveal, openText, terminal,
  ring, muteToggle, lock, sleep, shell, frontmost, watchForeground, idleSeconds, wallpaper, disks, sysinfo,
  autostart, autostartOn, appPath, appAlive, queueNotify
};
