// 能力：console（本机控制台）。打开终端、打开各个工具窗口、Claude 桥接的开关、开机自启。
// 所有"打开某某"都在这里注册，界面的控制台页只认这里的 target 名字。
const Adapter = require('../../lib/adapter');
const { run, exists } = require('../../lib/run');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;

// 用 cmd 的 start 打开一个新窗口（终端、程序、网址、文件都行），不阻塞中台
function start(title, cmdline, cwd) {
  if (MAC) { mac.open(String(cmdline).replace(/^"|"$/g, '')); return 'ok'; }
  if (!WIN) return 'skipped (not windows): ' + cmdline;
  const p = spawn('cmd.exe', ['/d', '/s', '/c', `start "${title}" ${cmdline}`],
    { cwd, detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
  p.on('error', () => {}); p.unref();
  return 'ok';
}
const q = s => '"' + String(s).replace(/"/g, '') + '"';

class SystemAdapter extends Adapter {
  constructor() { super('system', ['console']); }

  async init(hub) {
    this.hub = hub;
    this.home = path.dirname(hub.root);                       // D:\android
    this.bridgeDir = path.join(this.home, 'adb', 'bridge');
    this.startup = path.join(process.env.APPDATA || os.homedir(), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', '群星.lnk');
    // 控制台页上的"窗口入口"。新增一个工具 = 在这里加一行
    this.targets = {
      folder:    { name: '项目文件夹', run: () => start('', 'explorer.exe ' + q(this.home)) },
      tailscale: { name: 'Tailscale 后台', run: () => start('', q('https://login.tailscale.com/admin/machines')) },
      usage:     { name: '使用统计看板', file: path.join(this.home, 'adb', 'usage', 'usage.html'), run: t => start('', q(t.file)) },
      glass:     { name: '随手面板', file: path.join(this.home, 'glass_panel', '启动随手面板.vbs'), run: t => start('', 'wscript.exe ' + q(t.file)) },
      oconnect:  { name: 'O+Connect 多开', file: path.join(this.home, 'apps', 'O+Connect_multi', 'O+Connect.exe'), run: t => start('', q(t.file)) },
      marks:     { name: '英语标记收件箱', run: () => start('', q('http://127.0.0.1:' + (((hub.cfg || {}).http || {}).port || 8787) + '/marks.html')) },
      music:     { name: '群星音乐', run: () => start('', q('http://127.0.0.1:' + (((hub.cfg || {}).http || {}).port || 8787) + '/music')) },
      findhub:   { name: '谷歌查找设备', run: () => start('', q('https://www.google.com/android/find')) },
      findmy:    { name: 'iCloud 查找', run: () => start('', q('https://www.icloud.com/find')) },
      hubLog:    { name: '中台日志', file: path.join(hub.root, 'hub.log'), run: t => start('', 'notepad.exe ' + q(t.file)) },
      config:    { name: '设备配置', file: path.join(hub.root, 'config.json'), run: t => start('', 'notepad.exe ' + q(t.file)) }
    };
    if (MAC) {
      const port = ((hub.cfg || {}).http || {}).port || 8787, web = p => () => mac.open('http://127.0.0.1:' + port + p);
      this.home = hub.root;
      this.targets = {
        folder:    { name: '项目文件夹', run: () => mac.open(hub.root) },
        downloads: { name: '下载 / 群星', run: () => { const d = path.join(os.homedir(), 'Downloads', '群星'); fs.mkdirSync(d, { recursive: true }); mac.open(d); } },
        tailscale: { name: 'Tailscale 后台', run: () => mac.open('https://login.tailscale.com/admin/machines') },
        marks:     { name: '英语标记收件箱', run: web('/marks.html') },
        music:     { name: '群星音乐', run: web('/music') },
        findhub:   { name: '谷歌查找设备', run: () => mac.open('https://www.google.com/android/find') },
        findmy:    { name: 'iCloud 查找', run: () => mac.open('https://www.icloud.com/find') },
        hubLog:    { name: '中台日志', file: path.join(hub.root, 'hub.log'), run: t => mac.openText(t.file) },
        config:    { name: '设备配置', file: path.join(hub.root, 'config.json'), run: t => mac.openText(t.file) }
      };
    }
    if (!WIN && !MAC) {
      this.targets = {
        hubLog: { name: '中台日志', file: path.join(hub.root, 'hub.log'), run: () => '无头主机请使用 journalctl 或查看 hub.log' },
        config: { name: '设备配置', file: path.join(hub.root, 'config.json'), run: () => '无头主机请在设置页或终端编辑配置' }
      };
    }
  }

  // 本机环境（只查一次）：系统版本、显卡、Python —— 给需要本地 AI 模型的功能（实时字幕等）判断用
  async env() {
    if (!WIN && !MAC && !this._env) {
      const py = await run('python3', ['--version'], { timeoutMs: 5000 }).then(r => r.code === 0 ? r.out.trim() : null).catch(() => null);
      this._env = {
        os: `${os.type()} ${os.release()} (${os.arch()})`,
        nvidia: null,
        py: null,
        python: py,
        hw: `${(os.cpus()[0] && os.cpus()[0].model) || 'CPU'} × ${os.cpus().length}\n${Math.round(os.totalmem() / 1073741824)} GB RAM`,
        android: null,
      };
      return this._env;
    }
    if (MAC && !this._env) {
      const [si, py] = await Promise.all([mac.sysinfo(), mac.exec('python3', ['--version'])]);
      const sdk = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library', 'Android', 'sdk')].filter(Boolean).find(d => { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } }) || null;
      const jv = await run('java', ['-version'], { timeoutMs: 8000 });
      this._env = { os: si.os, nvidia: null, py: null, python: String(py || '').trim(), hw: 'Apple GPU\n' + si.cpu + '\n' + si.memGB,
        android: { sdk, studio: fs.existsSync('/Applications/Android Studio.app') ? '/Applications/Android Studio.app' : null, sdkDirs: null, javaHome: process.env.JAVA_HOME || null, java: (jv.out || '').split('\n')[0] } };
      return this._env;
    }
    if (this._env || !WIN) return this._env;
    this._env = {};
    const q1 = async (f, a, t = 15000) => { const r = await run(f, a, { timeoutMs: t }); return r.code === 0 ? r.out.trim() : null; };
    const [os_, gpu, py, py2] = await Promise.all([
      q1('cmd.exe', ['/c', 'ver']),
      q1('nvidia-smi', ['--query-gpu=name,memory.total,driver_version', '--format=csv,noheader']),
      q1('py', ['-0p']),
      q1('python', ['--version'])
    ]);
    const vc = await q1('powershell.exe', ['-NoProfile', '-Command', "(Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name) -join '; '; (Get-CimInstance Win32_Processor).Name; [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB)"]);
    // 安卓构建环境（给"在电脑上编译安卓 App"用）
    const L = process.env.LOCALAPPDATA || '', PF = process.env.ProgramFiles || 'C:\\Program Files';
    const cands = { sdk: [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(L, 'Android', 'Sdk'), 'D:\\Android\\Sdk', 'D:\\coding\\Android\\Sdk'],
      studio: [path.join(PF, 'Android', 'Android Studio'), 'D:\\Android Studio', 'D:\\Program Files\\Android\\Android Studio'] };
    const found = {};
    for (const [k, list] of Object.entries(cands)) found[k] = list.filter(Boolean).find(d => { try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } }) || null;
    let sdkDirs = null;
    if (found.sdk) try { sdkDirs = fs.readdirSync(found.sdk).join(','); for (const sub of ['platforms', 'build-tools', 'ndk']) { try { sdkDirs += ' | ' + sub + ':' + fs.readdirSync(path.join(found.sdk, sub)).join(','); } catch (e) {} } } catch (e) {}
    const java = await q1('java', ['-version']).catch(() => null);
    const jv = await run('java', ['-version'], { timeoutMs: 8000 });
    this._env = { os: os_, nvidia: gpu, py: py, python: py2, hw: vc, android: { sdk: found.sdk, studio: found.studio, sdkDirs, javaHome: process.env.JAVA_HOME || null, java: (jv.out || '').split('\n')[0] } };
    return this._env;
  }

  bridge() {
    try {
      const t = Date.parse(fs.readFileSync(path.join(this.bridgeDir, 'alive.txt'), 'utf8').replace(/\0/g, '').trim());
      const age = Math.round((Date.now() - t) / 1000);
      return { alive: age >= 0 && age < 15, age: isNaN(age) ? null : age };
    } catch (e) { return { alive: false, age: null }; }
  }

  async probe() {
    const targets = {};
    for (const [k, t] of Object.entries(this.targets)) targets[k] = { name: t.name, ok: !t.file || exists(t.file) };
    return {
      _note: {
        host: os.hostname(), uptime: Math.round(process.uptime()), node: process.version,
        bridge: this.bridge(), autostart: MAC ? mac.autostartOn() : exists(this.startup), platform: process.platform, targets, env: this._env || (this.env().catch(() => {}), null),
        tools: { tailscale: exists(this.hub.tool('tailscale')), adb: exists(this.hub.tool('adb')), scrcpy: exists(this.hub.tool('scrcpy')) }
      }
    };
  }

  actions() {
    const adbExe = this.hub.tool('adb');
    return {
      // kind: pc = 本机 PowerShell（已带 adb）；adb / root = 进设备的 shell
      terminal: async ({ kind = 'pc', device }) => {
        if (MAC) {
          if (kind === 'pc') { await mac.terminal(`export PATH=${mac.shq(path.dirname(adbExe))}:$PATH; clear; echo '群星 · 本机终端（adb 已在 PATH 里）'`, this.home); return 'ok'; }
          const serial = this.hub.adapter('adb') && this.hub.adapter('adb').serialFor(device);
          if (!serial) throw new Error('这台设备的 adb 没连上');
          await mac.terminal(`${mac.shq(adbExe)} -s ${mac.shq(serial)} shell${kind === 'root' ? ' -t su' : ''}`);
          return 'ok';
        }
        if (kind === 'pc') {
          const pre = `$env:Path='${path.dirname(adbExe)};'+$env:Path; Write-Host '群星 · 本机终端（adb 已在 PATH 里）' -ForegroundColor Yellow`;
          return start('群星终端', `powershell.exe -NoExit -Command "${pre}"`, this.home);
        }
        const serial = this.hub.adapter('adb') && this.hub.adapter('adb').serialFor(device);
        if (!serial) throw new Error('这台设备的 adb 没连上');
        const d = this.hub.device(device);
        return start((d ? d.name : device) + (kind === 'root' ? ' · root' : ' · shell'),
          `${q(adbExe)} -s ${q(serial)} shell${kind === 'root' ? ' -t su' : ''}`, this.home);
      },
      open: async ({ target }) => {
        const t = this.targets[target];
        if (!t) throw new Error('没有这个入口：' + target);
        if (t.file && !exists(t.file)) throw new Error('找不到 ' + t.file);
        t.run(t);
        return '已打开 ' + t.name;
      },
      bridgeStart: async () => {
        if (MAC) return 'Mac 不需要 adb 桥接，中台直接调 adb';
        if (this.bridge().alive) return '桥接已经在运行';
        try { fs.unlinkSync(path.join(this.bridgeDir, 'stop.flag')); } catch (e) {}
        if (!WIN) return 'skipped';
        const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', path.join(this.home, 'adb', 'adb_bridge.ps1')],
          { detached: true, stdio: 'ignore', windowsHide: true });
        p.on('error', () => {}); p.unref();
        return '桥接已在后台启动';
      },
      bridgeStop: async () => { fs.writeFileSync(path.join(this.bridgeDir, 'stop.flag'), ''); return '已通知桥接停止'; },
      autostart: async ({ on }) => {
        if (MAC) return mac.autostart(!!on) ? '已开启开机自启（登录后自动打开群星）' : '已关闭开机自启';
        if (!on) { try { fs.unlinkSync(this.startup); } catch (e) {} return '已关闭开机自启'; }
        const exe = path.join(this.hub.root, '群星.exe');
        const vbs = path.join(this.hub.root, '群星.vbs');
        const useExe = exists(exe);
        const ico = useExe ? `${exe},0` : `${path.join(this.hub.root, 'ui', 'icons', 'starry.ico')},0`;
        const ps = useExe
          ? `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${this.startup}');$s.TargetPath='${exe}';$s.Arguments='';$s.WorkingDirectory='${this.hub.root}';$s.IconLocation='${ico}';$s.Save()`
          : `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${this.startup}');$s.TargetPath='wscript.exe';$s.Arguments='"${vbs}"';$s.WorkingDirectory='${this.hub.root}';$s.IconLocation='${ico}';$s.Save()`;
        const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 15000 });
        if (!exists(this.startup)) throw new Error('创建快捷方式失败：' + r.out.slice(0, 120));
        return '已开启开机自启';
      },
      // 重启群星的托盘 + 面板（换图标、更新 群星.exe / app\starry.ps1 之后用）。中台不受影响：新托盘看到中台活着就直接连上
      restartApp: async () => {
        // Mac 或原生 Windows 群星.exe：直接写 data/app.cmd = restart 让壳自己优雅重启
        const exe = path.join(this.hub.root, '群星.exe');
        if (MAC) { fs.writeFileSync(path.join(this.hub.root, 'data', 'app.cmd'), 'restart'); return '群星正在重启'; }
        if (exists(exe) && require('../../lib/win').trayAlive(path.join(this.hub.root, 'data'))) {
          fs.writeFileSync(path.join(this.hub.root, 'data', 'app.cmd'), 'restart');
          return '群星界面正在重启';
        }
        const root = this.hub.root.replace(/'/g, "''"), vbs = path.join(this.hub.root, '群星.vbs').replace(/'/g, "''"), exeEsc = exe.replace(/'/g, "''");
        const launchCmd = exists(exe)
          ? `Start-Process -FilePath '${exeEsc}' -WorkingDirectory '${root}'`
          : `Start-Process wscript.exe -ArgumentList ('"' + '${vbs}' + '"') -WorkingDirectory '${root}'`;
        const ps = `Start-Sleep -Milliseconds 800; ` +
          `Get-Process -Name '群星' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue; ` +
          `Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe'" | Where-Object { $_.CommandLine -like '*app\\starry.ps1*' } | ForEach-Object { Write-Output ('kill ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; ` +
          `Start-Sleep -Milliseconds 1200; ` +
          `try { $l='${(this.startup || '').replace(/'/g, "''")}'; if (Test-Path $l) { $w=New-Object -ComObject WScript.Shell; $s=$w.CreateShortcut($l); $s.IconLocation='${path.join(this.hub.root, 'ui', 'icons', 'starry.ico').replace(/'/g, "''")},0'; $s.Save() } } catch {}; ` +
          `${launchCmd}; Write-Output 'done'`;
        const logf = path.join(this.hub.root, 'data', 'restart.log').replace(/'/g, "''");
        const full = `Start-Transcript -LiteralPath '${logf}' -Force | Out-Null; try { ${ps} } catch { $_ | Out-String | Write-Output }; Stop-Transcript | Out-Null`;
        const p = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')], { stdio: 'ignore', windowsHide: true });
        let err = null; p.on('error', e => { err = e.message; }); p.unref();
        await new Promise(r => setTimeout(r, 400));
        if (err) throw new Error('没能启动重启脚本：' + err);
        return '群星界面正在重启（几秒后托盘图标会换成新的）';
      },
      // 诊断：现在有哪些群星托盘进程
      // 找电脑上装的软件：开始菜单快捷方式（名字 + 指向）+ 正在运行的进程
      findApp: async ({ q }) => {
        q = String(q || '').replace(/['"`$;|&]/g, ''); if (!q) throw new Error('要搜什么');
        if (MAC) {
          const apps = await mac.exec('mdfind', [`kMDItemContentType == 'com.apple.application-bundle' && kMDItemDisplayName == '*${q}*'cd`], { timeoutMs: 20000 });
          const ps = await mac.exec('ps', ['-axo', 'pid=,comm=']);
          const procs = String(ps || '').split('\n').filter(l => l.toLowerCase().includes(q.toLowerCase())).map(l => 'PROC ' + l.trim());
          return [...String(apps || '').split('\n').filter(Boolean).map(a => 'APP ' + a), ...procs].join('\n') || '没找到';
        }
        const ps = `$q='${q}'; $sh=New-Object -ComObject WScript.Shell;
          $dirs=@("$env:ProgramData\\Microsoft\\Windows\\Start Menu","$env:APPDATA\\Microsoft\\Windows\\Start Menu","$env:USERPROFILE\\Desktop","$env:PUBLIC\\Desktop");
          foreach($d in $dirs){ if(Test-Path $d){ Get-ChildItem $d -Recurse -Include *.lnk,*.url -ErrorAction SilentlyContinue | Where-Object { $_.BaseName -like "*$q*" } | ForEach-Object { 'LNK ' + $_.FullName + ' -> ' + $sh.CreateShortcut($_.FullName).TargetPath } } };
          Get-CimInstance Win32_Process | Where-Object { $_.Name -like "*$q*" -or $_.CommandLine -like "*$q*" -or $_.ExecutablePath -like "*$q*" } | ForEach-Object { 'PROC ' + $_.ProcessId + ' ' + $_.ExecutablePath };
          Get-ItemProperty HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*,HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\* -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like "*$q*" } | ForEach-Object { 'INST ' + $_.DisplayName + ' | ' + $_.InstallLocation + ' | ' + $_.DisplayIcon }`;
        const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 40000 });
        return r.out.trim() || '没找到';
      },
      appProcs: async () => {
        if (MAC) return String(await mac.exec('ps', ['-axo', 'pid=,command=']) || '').split('\n').filter(l => /群星|hub\.js|Constellation/.test(l)).join('\n');
        const r = await run('powershell.exe', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='pwsh.exe' OR Name='wscript.exe'\" | ForEach-Object { [string]$_.ProcessId + ' ' + $_.CommandLine }"], { timeoutMs: 20000 });
        return r.out.trim();
      }
    };
  }
}

module.exports = SystemAdapter;
