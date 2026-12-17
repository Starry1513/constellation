// 能力：clipboard / share（传文件、发文字）/ notify（通知）/ ring（找设备）。底层用电脑上的 KDE Connect（kdeconnect-cli）。
// 以后想换成 LocalSend、ClipCascade 之类，只要再写一个同样能力的适配器。
const Adapter = require('../../lib/adapter');
const { run, exists } = require('../../lib/run');
const path = require('path');

class KdeAdapter extends Adapter {
  constructor() { super('kde', ['clipboard', 'share', 'notify', 'ring']); this.ids = {}; this.notes = {}; this.notesAt = {}; }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('kdeconnect');
    if (!exists(this.exe)) this.exe = await locate();
  }

  // 用配置里的 kde 名字片段、设备名或当前 IP 认出是哪台设备，避免重复建卡片
  match(name, ip) {
    const n = String(name || '').toLowerCase();
    const clean = n.replace(/^群星[·\s]*/, '').trim();
    const base = this.hub.devices.filter(d => !d.discovered);
    return base.find(d => [].concat(d.kde || []).some(k => n.includes(String(k).toLowerCase())))
      || base.find(d => {
        const dn = String(d.name || '').toLowerCase().trim();
        return clean && dn && (dn === clean || dn.includes(clean) || clean.includes(dn));
      })
      || (ip ? base.find(d => [this.hub.get(d.id, 'reach', 'host'), this.hub.get(d.id, 'tailscale', 'ip')].includes(ip)) : null)
      || this.hub.devices.find(d => [].concat(d.kde || []).some(k => n.includes(String(k).toLowerCase())));
  }

  async probe() {
    if (!this.exe) return { _error: '没找到 kdeconnect-cli（电脑上的 KDE Connect 装了吗？）' };
    const r = await run(this.exe, ['-l'], { timeoutMs: 10000 });
    if (r.missing) { this.exe = null; return { _error: 'kdeconnect-cli 不见了' }; }
    if (r.code !== 0 && !/device/.test(r.out)) return { _error: 'KDE Connect 没在运行：' + r.out.split('\n')[0].slice(0, 80) };
    // 能连上的设备单独再问一次（--id-name-only 输出不受系统语言影响，最可靠）
    const av = await run(this.exe, ['-a', '--id-name-only'], { timeoutMs: 8000 });
    const avail = new Set(av.code === 0 ? av.out.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(Boolean) : []);
    const res = {};
    let n = 0;
    for (const line of r.out.split('\n')) {
      // 兼容中文界面：全角冒号/括号、"已配对且可访问"之类
      // 例：- 一加平板 2 Pro: 89f2…43ca on 192.168.0.93 via LAN (paired and reachable)
      const m = line.match(/^-\s*(.+?)\s*[:：]\s*([\w-]{16,})(?:\s+on\s+(\S+?)(?:\s+via\s+(\S+))?)?\s*[(（](.*)[)）]\s*$/);
      if (!m) continue;
      n++;
      const [, name, id, ip, link, flags] = m;
      let d = this.match(name, ip);
      if (!d) d = this.hub.discover('kde:' + id, { name, type: 'phone', kde: [name] });
      if (d.self) continue;
      const paired = /paired|配对|配對/i.test(flags) && !/unpaired|not paired|未配对|未配對/i.test(flags);
      const reachable = avail.has(id) || (/reachable|可访问|可達|可达|可连|在线/i.test(flags) && !/unreachable|not reachable|不可/i.test(flags));
      this.ids[d.id] = id;
      if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) this.hub.hint(d.id, ip); // KDE 告诉我们它在哪 → 给内网选路当线索
      res[d.id] = { name, id, ip: ip || null, link: link || null, paired, reachable, notifications: reachable && paired ? await this.notifications(d.id, id) : undefined };
    }
    if (!n) res._note = { raw: r.out.trim().slice(0, 200) || '(kdeconnect-cli 没输出任何设备)' };
    return res;
  }

  // 设备上当前的通知（KDE Connect 转发过来的），1 分钟刷新一次
  async notifications(devId, kid) {
    if (this.notes[devId] && Date.now() - this.notesAt[devId] < 60000) return this.notes[devId];
    const r = await run(this.exe, ['-d', kid, '--list-notifications'], { timeoutMs: 8000 });
    const list = r.code === 0 ? r.out.split('\n').map(s => s.replace(/^- /, '').trim()).filter(Boolean).slice(0, 20) : [];
    this.notes[devId] = list; this.notesAt[devId] = Date.now();
    return list;
  }

  need(device) {
    const id = this.ids[device];
    if (!id) throw new Error('这台设备不在 KDE Connect 里');
    if (!this.hub.get(device, 'kde', 'reachable')) throw new Error('KDE Connect 现在连不上这台设备');
    return id;
  }

  async cli(device, args, timeoutMs = 15000) {
    const r = await run(this.exe, ['-d', this.need(device), ...args], { timeoutMs });
    if (r.code !== 0) throw new Error(r.out.trim() || 'kdeconnect-cli 失败');
    return r.out.trim() || 'ok';
  }

  actions() {
    return {
      ping: ({ device, msg }) => this.cli(device, msg ? ['--ping-msg', msg] : ['--ping']),
      ring: ({ device }) => this.cli(device, ['--ring']),
      // 发起配对：设备上会弹出请求，点"接受"就好
      pair: async ({ device }) => {
        const id = this.ids[device];
        if (!id) throw new Error('KDE Connect 现在看不到这台设备');
        const r = await run(this.exe, ['-d', id, '--pair'], { timeoutMs: 15000 });
        return (r.out.trim() || '已发送配对请求') + '\n去设备上点"接受"';
      },
      // 把电脑当前的剪贴板发过去
      sendClipboard: ({ device }) => this.cli(device, ['--send-clipboard']),
      // 发一段文字（设备上会弹出，可复制）
      shareText: ({ device, text }) => { if (!text) throw new Error('文字是空的'); return this.cli(device, ['--share-text', text]); },
      // 发文件（电脑上的路径）
      shareFile: ({ device, file }) => this.cli(device, ['--share', path.resolve(file)], 120000),
      // 打开 KDE Connect 自己的窗口（它的控制台）
      openApp: async () => {
        const dir = this.exe && path.dirname(this.exe);
        const app = dir && ['kdeconnect-app.exe', 'kdeconnect-indicator.exe'].map(f => path.join(dir, f)).find(exists);
        if (!app) throw new Error('找不到 KDE Connect 程序');
        require('child_process').spawn(app, [], { detached: true, stdio: 'ignore' }).unref();
        return '已打开 KDE Connect';
      },
      refresh: async () => (await run(this.exe, ['--refresh'], { timeoutMs: 10000 })).out || 'ok'
    };
  }
}

// 找 kdeconnect-cli.exe：常规安装目录，或者微软商店版的安装位置
async function locate() {
  if (process.platform !== 'win32') return null;
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  for (const c of [path.join(pf, 'KDE Connect', 'bin', 'kdeconnect-cli.exe'), path.join(pf, 'kdeconnect', 'bin', 'kdeconnect-cli.exe')]) {
    if (exists(c)) return c;
  }
  const r = await run('powershell.exe', ['-NoProfile', '-Command',
    "(Get-AppxPackage | Where-Object { $_.Name -like '*kdeconnect*' } | Select-Object -First 1).InstallLocation"], { timeoutMs: 15000 });
  const loc = r.out.trim().split('\n').pop().trim();
  if (loc) for (const c of [path.join(loc, 'bin', 'kdeconnect-cli.exe'), path.join(loc, 'kdeconnect-cli.exe')]) if (exists(c)) return c;
  return null;
}

module.exports = KdeAdapter;
