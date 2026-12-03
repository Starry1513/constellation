// 维护小工具：给远程排障用（只认本机 / tailnet 调用，和其它动作一样）
//   restartAdbMonitor：结束正在跑的 adb 自动重连监控（adb_auto_connect.ps1 -Monitor），
//                      托盘 30 秒内会用新代码把它拉起来（改了 ps1 之后用）
//   下载代办：往 data/maint/dl/ 放 {"url":"https://…","out":"D:\\android\\apps\\x.apk"} 的 .json，
//            电脑自己下载（只接受 https，只能存到 D:\\android 下面），结果写 同名.out.json —— 远程排障时用电脑的网络下大文件
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');

const fs = require('fs');
const path = require('path');

class MaintAdapter extends Adapter {
  constructor() { super('maint', ['maint']); }
  async init(hub) {
    this.hub = hub;
    this.dl = path.join(hub.root, 'data', 'maint', 'dl'); fs.mkdirSync(this.dl, { recursive: true });
    this.home = path.resolve(path.dirname(hub.root));
    this.timer = setInterval(() => this.pump().catch(() => { }), 5000);
  }
  async pump() {
    if (this.busy || process.platform !== 'win32') return;
    const f = fs.readdirSync(this.dl).find(n => n.endsWith('.json') && !n.endsWith('.out.json') && !fs.existsSync(path.join(this.dl, n.replace(/\.json$/, '.out.json'))));
    if (!f) return;
    this.busy = true; const outF = path.join(this.dl, f.replace(/\.json$/, '.out.json'));
    try {
      const { url, out } = JSON.parse(fs.readFileSync(path.join(this.dl, f), 'utf8'));
      const dst = path.resolve(String(out || ''));
      if (!/^https:\/\/[^'"\s]+$/.test(String(url))) throw new Error('只接受 https 地址');
      if (!dst.toLowerCase().startsWith(this.home.toLowerCase() + path.sep) || /['"]/.test(dst)) throw new Error('只能存到 ' + this.home + ' 下面');
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      const ps = `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri '${url}' -OutFile '${dst}.part'; Move-Item -Force '${dst}.part' '${dst}'; (Get-Item '${dst}').Length`;
      const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 3600000 });
      fs.writeFileSync(outF, JSON.stringify({ ok: r.code === 0, out: r.out.trim().slice(-500) }));
    } catch (e) { fs.writeFileSync(outF, JSON.stringify({ ok: false, error: e.message })); }
    finally { this.busy = false; }
  }
  actions() {
    return {
      restartAdbMonitor: async () => {
        if (process.platform !== 'win32') throw new Error('只在 Windows 上用');
        const ps = "$p = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*adb_auto_connect.ps1*-Monitor*' }; " +
          "$p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; 'stopped ' + @($p).Count";
        const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 30000 });
        return r.out.trim();
      },
    };
  }
}
module.exports = MaintAdapter;
