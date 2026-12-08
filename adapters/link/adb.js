// 能力：adb（安卓中控）+ mirror（scrcpy 投屏）。
// 不写死走哪条路：设备的 adb 目标按通道写（"adb": { "lan": "auto", "tailscale": ":5555" }），
// 按 reach 选出来的通道顺序去连 —— 在家走内网，出门自动换 Tailscale / 其他穿透。
//   "auto"       = 内网无线调试：从 adb 的 mDNS 广播里找这台设备（端口每次会变，不用管）
//   ":5555"      = 这条通道当前的地址 + 端口
//   "1.2.3.4:5555" / mDNS 服务名 = 原样使用
const Adapter = require('../../lib/adapter');
const { run, launch, exists } = require('../../lib/run');
const path = require('path');
const { Wadb, serialOfName } = require('../../lib/wadb');
const { AppSync } = require('../../lib/appsync');

class AdbAdapter extends Adapter {
  constructor() { super('adb', ['adb', 'mirror']); this.serial = {}; this.via = {}; this.lastConnect = {}; this.info = {}; this.infoAt = {}; this.staleN = {}; }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('adb');
    this.scrcpy = hub.tool('scrcpy');
    this.w = new Wadb(this);   // 无线 ADB：发现、记 IP、扫端口、修 offline、配对、内网穿透开关
    this.apps = new AppSync(this);   // 各设备的群星 App 版本 + 一键更新
  }

  adb(args, opt) { return run(this.exe, args, opt); }

  serialFor(id) { return this.serial[id] || null; }

  // adb mdns services → [{ name, ip, port }]，20 秒缓存
  async mdns() {
    if (this.mdnsList && Date.now() - this.mdnsAt < 20000) return this.mdnsList;
    const r = await this.adb(['mdns', 'services'], { timeoutMs: 8000 });
    const list = [];
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(\S+)\s+_adb-tls-connect\._tcp\.?\s+([\d.]+):(\d+)/);
      if (m) list.push({ name: m[1], ip: m[2], port: m[3] });
    }
    this.mdnsList = list; this.mdnsAt = Date.now();
    return list;
  }

  // 某条通道上可以用的 adb 序列号（可能有好几个写法指向同一台：ip:port 和 mDNS 服务名）
  targets(d, ch, mdns) {
    const t = d.adb[ch.via];
    if (!t) return [];
    if (t === 'auto' || /_adb-tls-connect/.test(t)) {
      const name = t === 'auto' ? null : t.split('._adb')[0];
      const sn = d.adb.serial || serialOfName(name);   // 按序列号认（服务名后半段变了也认得）
      const hit = mdns.filter(x => (name && x.name === name) || (sn && x.name.startsWith('adb-' + sn + '-')) || (ch.host && x.ip === ch.host));
      return [...hit.map(x => x.ip + ':' + x.port), ...hit.map(x => x.name + '._adb-tls-connect._tcp'), ...(t === 'auto' ? [] : [t])];
    }
    if (t.startsWith(':')) return ch.host ? [ch.host + t] : [];
    return [t];
  }

  async probe() {
    const r = await this.adb(['devices', '-l'], { timeoutMs: 10000 });
    if (r.missing) return { _error: '找不到 adb.exe：' + this.exe };
    const states = {};
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting)\b/);
      if (m) states[m[1]] = m[2];
    }
    const mdns = await this.mdns();
    const res = {};
    for (const d of this.hub.devices) {
      if (!d.adb) continue;
      // 把 mDNS 里看到的内网地址告诉选路（下次内网探测就知道去哪找它）
      if (typeof d.adb.lan === 'string' && /_adb-tls-connect/.test(d.adb.lan)) {
        const name = d.adb.lan.split('._adb')[0];
        for (const x of mdns) if (x.name === name) this.hub.hint(d.id, x.ip);
      }
      // 能通的通道按优先级；reach 还没结果时，按配置里写的顺序全试一遍
      let routes = this.hub.routes(d.id);
      if (!this.hub.adapter('reach')) routes = Object.keys(d.adb).filter(k => !['tailnet', 'serial', 'auto', 'tunnel'].includes(k)).map(via => ({ via }));
      if (d.adb.tunnel === false) routes = routes.filter(r => r.via === 'lan');   // 内网穿透关了：只走内网
      let serial = null, via = null, tried = [];
      for (const ch of routes) {
        const ts = this.targets(d, ch, mdns);
        // mDNS 没广播（或广播了带 " (2)" 的重名服务）时：已经连着的 ip:port / 同名服务也算这台
        const nm = typeof d.adb[ch.via] === 'string' && /_adb-tls-connect/.test(d.adb[ch.via]) ? d.adb[ch.via].split('._adb')[0] : null;
        for (const k of Object.keys(states)) if (!ts.includes(k) && ((ch.host && k.startsWith(ch.host + ':')) || (nm && k.replace(/\s*\(\d+\)/, '').startsWith(nm + '._adb')))) ts.push(k);
        const ok = ts.find(t => states[t] === 'device');
        if (ok) { serial = ok; via = ch.via; break; }
        tried.push([ch, ts]);
      }
      // 优先级更高的通道通了但 adb 还没连上 → 自动 adb connect（每个目标最多每分钟一次）
      for (const [ch, ts] of d.adb.auto === false ? [] : (serial ? tried.filter(([c]) => routes.indexOf(c) < routes.findIndex(x => x.via === via)) : tried)) {
        const t = ts.find(x => /^[\w.-]+:\d+$/.test(x));
        if (!t || Date.now() - (this.lastConnect[t] || 0) < 60000) continue;
        this.lastConnect[t] = Date.now();
        await this.adb(['connect', t], { timeoutMs: 8000 });
        const again = await this.adb(['-s', t, 'get-state'], { timeoutMs: 5000 });
        if (again.out.trim() === 'device') { serial = t; via = ch.via; states[t] = 'device'; break; }
      }
      const any = Object.values(d.adb).flatMap(t => [t]).map(t => states[t]).find(Boolean);
      this.serial[d.id] = serial; this.via[d.id] = via;
      const ch = serial && routes.find(c => c.via === via);
      const st = { state: serial ? 'connected' : (any || 'offline'), via, viaLabel: ch ? ch.label : null, serial };
      if (serial) Object.assign(st, await this.deviceInfo(d.id, serial));
      if (serial && st.stale) {
        // 别再把一条死连接当成「已连接」交给别的功能；连续两次没响应就断开它，让上面的自动重连接手
        this.staleN[d.id] = (this.staleN[d.id] || 0) + 1;
        st.state = 'stale';
        this.serial[d.id] = null;
        if (this.staleN[d.id] >= 2) {
          await this.adb(['disconnect', serial], { timeoutMs: 5000 });
          this.staleN[d.id] = 0;
        }
      } else if (serial) this.staleN[d.id] = 0;
      delete st.stale;
      res[d.id] = st;
    }
    try { await this.w.tick(states); } catch (e) {}
    res._note = Object.assign(this.w.status(), { apps: this.apps.status() });
    return res;
  }

  // 电量、是否亮屏、当前前台 App。30 秒刷新一次，中间用缓存。
  async deviceInfo(id, serial) {
    if (this.info[id] && Date.now() - this.infoAt[id] < 30000) return this.info[id];
    const cmd = 'dumpsys battery | grep -E "^  (level|status):"; dumpsys power | grep -E "mWakefulness=|mLastUserActivityTime|mLastInteractivePowerHintTime"; ' +
      'dumpsys window | grep -m1 -E "mCurrentFocus|mFocusedApp"; echo @@MS@@; ' +
      // 正在播的媒体（群星学习用：B站 / YouTube 的视频标题、UP 主）
      'dumpsys media_session | grep -E "^ +package=|state=PlaybackState|description="';
    const r = await this.adb(['-s', serial, 'shell', cmd], { timeoutMs: 10000 });
    // adb devices 里还显示 device，但连接其实已经断了（半开的 TCP）：命令卡到超时、什么都不回
    if (r.timeout || (r.code !== 0 && !String(r.out || '').trim())) return { stale: true };
    const [o, ms] = r.out.split('@@MS@@');
    const lv = o.match(/level: (\d+)/), stt = o.match(/status: (\d+)/);
    const fg = o.match(/ ([a-zA-Z][\w.]+)\/[\w.$]+[ }]/);
    const info = {
      battery: lv ? +lv[1] : null,
      charging: stt ? ['2', '5'].includes(stt[1]) : null,
      screen: /mWakefulness=Awake/.test(o) ? 'on' : (/mWakefulness=/.test(o) ? 'off' : null),
      app: fg ? fg[1] : null,
      media: parseMedia(ms || ''),
      // 多久没碰屏幕（秒）：取 power 里各个「xxx ms ago」最小的那个；idleAt = 读到的时刻，用的时候再加上过去的时间
      idle: (() => { const a = [...o.matchAll(/m(?:LastUserActivityTime|LastInteractivePowerHintTime)[^=\n]*=\d+ \((\d+) ms ago\)/g)].map(m => +m[1]); return a.length ? Math.round(Math.min(...a) / 1000) : null; })(),
      idleAt: Date.now()
    };
    this.info[id] = info; this.infoAt[id] = Date.now();
    return info;
  }

  need(device) {
    const s = this.serial[device];
    if (!s) throw new Error('这台设备的 adb 没连上');
    return s;
  }

  actions() {
    return {
      // 截屏 → PNG 的 base64（给 MCP 用）
      screencap: ({ device }) => new Promise((ok, no) => {
        require('child_process').execFile(this.exe, ['-s', this.need(device), 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 64 << 20, timeout: 20000, windowsHide: true },
          (e, out) => e ? no(new Error('截屏失败：' + e.message)) : out.length < 100 ? no(new Error('截屏是空的（锁屏或安全界面）')) : ok(out.toString('base64')));
      }),
      // { device, cmd } → 在设备上跑一条 shell
      shell: async ({ device, cmd }) => {
        const s = this.need(device);
        const r = await this.adb(['-s', s, 'shell', cmd], { timeoutMs: 30000 });
        // 连接已失效时 adb 会卡住直到超时、什么都不输出：明确报错，别让调用方误以为命令跑成功了
        if (r.timeout) throw new Error('adb 超时没响应（' + s + ' 可能已 offline，需要重连无线调试）');
        if (r.code !== 0 && !String(r.out || '').trim()) throw new Error('adb 执行失败（退出码 ' + r.code + '），' + s + ' 可能已断开');
        return r.out;
      },
      // 手动重连：按通道优先级挨个 adb connect
      connect: async ({ device }) => {
        const d = this.hub.device(device);
        if (!d || !d.adb) throw new Error('这台设备没有配置 adb');
        const mdns = await this.mdns();
        const out = [];
        for (const ch of this.hub.routes(device)) {
          const t = this.targets(d, ch, mdns).find(x => /^[\w.-]+:\d+$/.test(x));
          if (!t) continue;
          this.lastConnect[t] = Date.now();
          const r = (await this.adb(['connect', t], { timeoutMs: 10000 })).out.trim();
          out.push(ch.label + ' ' + t + ' → ' + r);
          if (/connected to|already connected/.test(r)) break;
        }
        if (!out.length) throw new Error('现在没有能用的通道（内网和穿透都不通）');
        return out.join('\n');
      },
      // 无线 ADB
      wadbPair: async ({ addr, code }) => this.w.pair(String(addr || '').trim(), String(code || '').trim()),
      wadbAdd: async (o) => this.w.addDevice(o),
      wadbQr: async () => this.w.qrStart(),
      wadbQrStop: async () => this.w.qrStop(),
      wadbSet: async (o) => this.w.setDevice(o),
      wadbScan: async ({ device }) => {
        const d = this.hub.device(device), sn = d && this.w.serialOf(d); if (!sn) throw new Error('这台设备没有序列号');
        const k = this.w.db.known[sn]; if (!k) throw new Error('还不知道这台设备的内网 IP（它在家里开过一次无线调试，群星就会记住）');
        const a = await this.w.scanFor(d, sn, k.ip); return a ? '扫到并连上了 ' + a : '没扫到，看日志';
      },
      appsRefresh: async () => { await this.apps.refresh(); return '已重新读取各设备的 App 和电脑上的 APK'; },
      appInstall: async ({ device, pkg }) => this.apps.install(device, pkg),
      appUpdateAll: async () => this.apps.updateAll(),
      wadbRefresh: async () => { await this.w.mdns(true); return '已重新扫描广播'; },
      wadbTakeover: async () => { this.w.db.takeover = true; this.w.save(); await this.w.takeover(); return '群星已接管无线 ADB'; },
      disconnect: async ({ device }) => { const s = this.need(device); const r = (await this.adb(['disconnect', s], { timeoutMs: 8000 })).out.trim(); this.lastConnect[s] = Date.now(); return r; },
      // 给设备装好的"群星信标"一键写入 id / 名字 / 口令并启动（不用在设备上打字）
      beaconSetup: async ({ device }) => {
        const d = this.hub.device(device), b = this.hub.cfg.beacon || {};
        if (!b.secret) throw new Error('config.json 里还没有 beacon.secret');
        const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
        const self = this.hub.devices.find(x => x.self);
        const tsIp = self && this.hub.get(self.id, 'tailscale', 'ip');
        const port = (this.hub.cfg.http && this.hub.cfg.http.port) || 8787;
        const hubs = [tsIp && tsIp + ':' + port].filter(Boolean).join(','); // 在外面经 Tailscale 上报；在家时信标会自己用局域网地址
        const cmd = `am start -n com.starry.beacon/.MainActivity --es id ${q(device)} --es name ${q(d ? d.name : device)} --es secret ${q(b.secret)}` +
          (hubs ? ` --es hub ${q(hubs)}` : '');
        const r = await this.adb(['-s', this.need(device), 'shell', cmd], { timeoutMs: 15000 });
        if (/Error|does not exist/.test(r.out)) throw new Error('设备上还没装群星信标：' + r.out.trim().split('\n').pop());
        return '已写入并启动信标';
      },
      // 打开 scrcpy 投屏窗口
      mirror: async ({ device }) => {
        const s = this.need(device);
        if (!exists(this.scrcpy)) throw new Error('找不到 scrcpy.exe：' + this.scrcpy);
        const d = this.hub.device(device);
        const args = ['-s', s, '--window-title', '群星 · ' + (d ? d.name : device), '--stay-awake', '--turn-screen-off'];
        if (this.via[device] && this.via[device] !== 'lan') args.push('--video-bit-rate=4M', '--max-size=1600'); // 跨网络时降一点码率更稳
        launch(this.scrcpy, args, path.dirname(this.scrcpy));
        return '投屏窗口已打开';
      },
      // 在设备上打开一个链接
      openUrl: async ({ device, url }) => {
        if (!/^(https?|bilibili|intent):/i.test(url || '')) throw new Error('只支持 http(s) 链接');
        const q = "'" + url.replace(/'/g, "'\\''") + "'";
        const r = await this.adb(['-s', this.need(device), 'shell', 'am start -a android.intent.action.VIEW -d ' + q]);
        return r.out.includes('Error') ? r.out : '已在设备上打开';
      },
      // 把电脑上的文件推到设备的 Download（KDE 不通时的后备）
      push: async ({ device, file }) => {
        const r = await this.adb(['-s', this.need(device), 'push', file, '/sdcard/Download/'], { timeoutMs: 300000 });
        return r.out.trim().split('\n').pop();
      }
    };
  }
}
// dumpsys media_session → 正在播的那个 { pkg, title, artist }。description 是「标题, 副标题(作者/UP主), 描述」
function parseMedia(txt) {
  const ss = []; let cur = null;
  for (const line of String(txt).split('\n')) {
    let m;
    if ((m = line.match(/^\s+package=(\S+)/))) { cur = { pkg: m[1] }; ss.push(cur); }
    else if (cur && (m = line.match(/state=PlaybackState \{state=(\w+)/))) cur.state = m[1];
    else if (cur && (m = line.match(/description=(.*)$/))) cur.desc = m[1].trim();
  }
  const p = ss.find(x => x.state === 'PLAYING' && x.desc && x.desc !== 'null');
  if (!p) return null;
  const parts = p.desc.split(', ').map(x => x === 'null' ? '' : x);
  const title = parts.length >= 3 ? parts.slice(0, -2).join(', ') : parts[0];
  return { pkg: p.pkg, title: (title || '').slice(0, 200), artist: (parts.length >= 3 ? parts[parts.length - 2] : parts[1] || '').slice(0, 80) };
}

module.exports = AdbAdapter;
