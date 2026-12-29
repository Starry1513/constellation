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
const MAC = process.platform === 'darwin';
const WIN = process.platform === 'win32';
const mac = MAC ? require('../../lib/mac') : null;
const win = WIN ? require('../../lib/win') : null;

const isTsIp = ip => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));
const isUsbSerial = s => !!s && !/:\d+$/.test(s) && !/_adb-tls-connect/.test(s);

class AdbAdapter extends Adapter {
  constructor() {
    super('adb', ['adb', 'mirror']);
    this.serial = {}; this.via = {}; this.usbSerial = {}; this.wifiSerial = {}; this.wifiVia = {};
    this.usbAll = []; this.wlanIpAt = {};
    this.lastConnect = {}; this.info = {}; this.infoAt = {}; this.staleN = {};
  }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('adb');
    this.scrcpy = hub.tool('scrcpy');
    this.w = new Wadb(this);   // 无线 ADB：发现、记 IP、扫端口、修 offline、配对、内网穿透开关
    this.apps = new AppSync(this);   // 各设备的群星 App 版本 + 一键更新
  }

  adb(args, opt) { return run(this.exe, args, opt); }

  // macOS 本地网络权限兜底：若旧 adb 守护进程不是由群星.app 拉起的，连局域网会报 No route to host；重启一次让群星.app 重新托管
  async adbConnect(target, timeoutMs = 10000) {
    let r = await this.adb(['connect', target], { timeoutMs });
    if (process.platform === 'darwin' && /No route to host/i.test(r.out || '') && Date.now() - (this.killAt || 0) > 300000) {
      this.killAt = Date.now();
      await this.adb(['kill-server'], { timeoutMs: 5000 }).catch(() => {});
      r = await this.adb(['connect', target], { timeoutMs });
    }
    return r;
  }

  serialFor(id) { return this.serial[id] || null; }
  usbFor(id) { return this.usbSerial[id] || null; }
  wifiFor(id) { return this.wifiSerial[id] || null; }
  routesFor(id) { return { usb: this.usbSerial[id] || null, wifi: this.wifiSerial[id] || null, wifiVia: this.wifiVia[id] || null, active: this.serial[id] || null, via: this.via[id] || null }; }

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
      const out = [...hit.map(x => x.ip + ':' + x.port), ...hit.map(x => x.name + '._adb-tls-connect._tcp'), ...(t === 'auto' ? [] : [t])];
      // 同局域网无线 ADB 也支持 adb tcpip 5555（不依赖 mDNS 广播）
      if (ch.via === 'lan' && ch.host && !out.includes(ch.host + ':5555')) out.push(ch.host + ':5555');
      return out;
    }
    if (t.startsWith(':')) return ch.host ? [ch.host + t] : [];
    return [t];
  }

  async probe() {
    const r = await this.adb(['devices', '-l'], { timeoutMs: 10000 });
    if (r.missing) return { _error: '找不到 adb.exe：' + this.exe };
    const states = {}, usbList = [];
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting)\b(.*)$/);
      if (!m) continue;
      states[m[1]] = m[2];
      if (isUsbSerial(m[1])) {
        const model = ((m[3] || '').match(/model:(\S+)/) || [])[1] || '';
        usbList.push({ serial: m[1], state: m[2], model: model.replace(/_/g, ' ') });
      }
    }
    this.usbAll = usbList;
    const mdns = await this.mdns();
    const res = {};
    for (const d of this.hub.devices) {
      if (!d.adb) continue;
      const sn = d.adb.serial || serialOfName(d.adb.lan);
      // 把 mDNS 里看到的内网地址告诉选路（下次内网探测就知道去哪找它）
      if (typeof d.adb.lan === 'string' && /_adb-tls-connect/.test(d.adb.lan)) {
        const name = d.adb.lan.split('._adb')[0];
        for (const x of mdns) if (x.name === name) this.hub.hint(d.id, x.ip);
      }
      // 1) 有线 ADB（USB 直连）：优先检查序列号是否在 USB 列表里
      let usb = null;
      if (sn && states[sn] === 'device' && isUsbSerial(sn)) usb = sn;
      this.usbSerial[d.id] = usb;
      // 有线连着时顺手读一次手机 wlan0 IP，喂给同局域网选路 & 无线 ADB
      if (usb && Date.now() - (this.wlanIpAt[d.id] || 0) > 60000) {
        this.wlanIpAt[d.id] = Date.now();
        this.adb(['-s', usb, 'shell', 'ip -4 addr show wlan0 2>/dev/null'], { timeoutMs: 5000 }).then(w => {
          const m = String(w.out || '').match(/inet\s+([\d.]+)\//);
          if (m && m[1] && !m[1].startsWith('127.')) {
            this.hub.hint(d.id, m[1]);
            if (this.w && this.w.db && sn) {
              const k = this.w.db.known[sn];
              if (!k || k.ip !== m[1]) { this.w.db.known[sn] = { ip: m[1], at: Date.now() }; this.w.save(); }
            }
          }
        }).catch(() => {});
      }

      // 2) 无线 ADB（同局域网 / Tailscale）：只挑网络通道
      let routes = this.hub.routes(d.id).filter(c => c.via !== 'usb' && c.via !== 'wadb');
      if (!this.hub.adapter('reach')) routes = Object.keys(d.adb).filter(k => !['tailnet', 'serial', 'auto', 'tunnel', 'usb', 'wadb'].includes(k)).map(via => ({ via }));
      if (d.adb.tunnel === false) routes = routes.filter(r => r.via === 'lan');   // 内网穿透关了：只走内网
      // 即使 reach 里 lan 还没探测到，如果 wadb 记住过内网 IP 且当前已有 ip:port 在线，也要认出来
      const knownIp = sn && this.w && this.w.db && this.w.db.known && this.w.db.known[sn] && this.w.db.known[sn].ip;
      let wifi = null, wifiVia = null, tried = [];
      for (const ch of routes) {
        const ts = this.targets(d, ch, mdns);
        // mDNS 没广播（或广播了带 " (2)" 的重名服务）时：已经连着的 ip:port / 同名服务也算这台
        const nm = typeof d.adb[ch.via] === 'string' && /_adb-tls-connect/.test(d.adb[ch.via]) ? d.adb[ch.via].split('._adb')[0] : null;
        for (const k of Object.keys(states)) if (!ts.includes(k) && ((ch.host && k.startsWith(ch.host + ':')) || (nm && k.replace(/\s*\(\d+\)/, '').startsWith(nm + '._adb')))) ts.push(k);
        const ok = ts.find(t => states[t] === 'device');
        if (ok) { wifi = ok; wifiVia = ch.via; break; }
        tried.push([ch, ts]);
      }
      if (!wifi && knownIp) {
        const hit = Object.keys(states).find(k => states[k] === 'device' && k.startsWith(knownIp + ':'));
        if (hit) { wifi = hit; wifiVia = isTsIp(knownIp) ? 'tailscale' : 'lan'; }
      }
      // 优先级更高的无线通道通了但无线 adb 还没连上 → 自动 adb connect（每个目标最多每分钟一次）
      for (const [ch, ts] of d.adb.auto === false ? [] : (wifi ? tried.filter(([c]) => routes.indexOf(c) < routes.findIndex(x => x.via === wifiVia)) : tried)) {
        const t = ts.find(x => /^[\w.-]+:\d+$/.test(x));
        if (!t || Date.now() - (this.lastConnect[t] || 0) < 60000) continue;
        this.lastConnect[t] = Date.now();
        await this.adbConnect(t, 8000);
        const again = await this.adb(['-s', t, 'get-state'], { timeoutMs: 5000 });
        if (again.out.trim() === 'device') { wifi = t; wifiVia = ch.via; states[t] = 'device'; break; }
      }
      this.wifiSerial[d.id] = wifi; this.wifiVia[d.id] = wifiVia;

      // 综合选路：有线 ADB 优先，没有有线时走无线 ADB
      let serial = usb || wifi, via = usb ? 'usb' : wifiVia;
      const any = [sn, ...Object.values(d.adb)].map(t => states[t]).find(Boolean);
      this.serial[d.id] = serial; this.via[d.id] = via;
      const ch = via && via !== 'usb' && routes.find(c => c.via === via);
      const viaLabel = via === 'usb' ? '有线 ADB' : (ch ? ch.label : (via === 'lan' ? '同局域网无线 ADB' : via === 'tailscale' ? 'Tailscale 无线 ADB' : null));
      const st = {
        state: serial ? 'connected' : (any || 'offline'),
        via, viaLabel, serial,
        usb: usb || null,
        wifi: wifi || null,
        wifiVia: wifiVia || null
      };
      if (serial) Object.assign(st, await this.deviceInfo(d.id, serial));
      if (serial && st.stale) {
        // 别再把一条死连接当成「已连接」交给别的功能；连续两次没响应就断开它，让上面的自动重连接手
        this.staleN[d.id] = (this.staleN[d.id] || 0) + 1;
        st.state = 'stale';
        this.serial[d.id] = null;
        if (via !== 'usb') {
          this.wifiSerial[d.id] = null;
          if (this.staleN[d.id] >= 2) {
            await this.adb(['disconnect', serial], { timeoutMs: 5000 });
            this.staleN[d.id] = 0;
          }
        } else {
          this.usbSerial[d.id] = null;
        }
      } else if (serial) this.staleN[d.id] = 0;
      delete st.stale;
      res[d.id] = st;
    }
    try { await this.w.tick(states, usbList); } catch (e) {}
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
      // 手动重连：按通道优先级挨个 adb connect（有线已连上时也能顺手连上无线 ADB）
      connect: async ({ device }) => {
        const d = this.hub.device(device);
        if (!d || !d.adb) throw new Error('这台设备没有配置 adb');
        const mdns = await this.mdns();
        const out = [];
        if (this.usbSerial[device]) out.push('有线 ADB ' + this.usbSerial[device] + ' → 已连接');
        for (const ch of this.hub.routes(device).filter(c => c.via !== 'usb' && c.via !== 'wadb')) {
          const t = this.targets(d, ch, mdns).find(x => /^[\w.-]+:\d+$/.test(x));
          if (!t) continue;
          this.lastConnect[t] = Date.now();
          const r = (await this.adbConnect(t, 10000)).out.trim();
          out.push(ch.label + ' ' + t + ' → ' + r);
          if (/connected to|already connected/.test(r)) break;
        }
        if (!out.length) throw new Error('现在没有能用的通道（有线、内网和穿透都不通）');
        return out.join('\n');
      },
      // 经有线 ADB 一键开启并连上无线 ADB（adb tcpip 5555 → 读 wlan0 IP → adb connect）
      enableWifi: async ({ device }) => {
        const d = this.hub.device(device);
        if (!d || !d.adb) throw new Error('这台设备没有配置 adb');
        const usb = this.usbSerial[device];
        if (!usb) throw new Error('先用数据线把设备连上电脑（有线 ADB）');
        const curPort = (await this.adb(['-s', usb, 'shell', 'getprop service.adb.tcp.port'], { timeoutMs: 6000 })).out.trim();
        const msgs = [];
        if (curPort !== '5555') {
          const r = (await this.adb(['-s', usb, 'tcpip', '5555'], { timeoutMs: 10000 })).out.trim();
          msgs.push('开启 5555：' + (r || 'ok'));
          await new Promise(ok => setTimeout(ok, 1500));
        } else {
          msgs.push('设备 5555 端口已开启');
        }
        const ipOut = (await this.adb(['-s', usb, 'shell', 'ip -4 addr show wlan0 2>/dev/null'], { timeoutMs: 6000 })).out;
        const m = String(ipOut || '').match(/inet\s+([\d.]+)\//);
        if (m && m[1]) {
          this.hub.hint(device, m[1]);
          const target = m[1] + ':5555';
          const cr = (await this.adbConnect(target, 10000)).out.trim();
          msgs.push('同局域网无线 ADB ' + target + ' → ' + cr);
          if (/connected to|already connected/i.test(cr)) {
            this.wifiSerial[device] = target;
            this.wifiVia[device] = 'lan';
            if (!this.serial[device]) { this.serial[device] = target; this.via[device] = 'lan'; }
          }
        } else {
          msgs.push('手机没连 Wi-Fi（未读到 wlan0 IP）');
        }
        const tsIp = this.hub.get(device, 'tailscale', 'ip');
        if (tsIp && this.hub.get(device, 'tailscale', 'online')) {
          const target = tsIp + ':5555';
          const cr = (await this.adbConnect(target, 10000)).out.trim();
          msgs.push('Tailscale 无线 ADB ' + target + ' → ' + cr);
          if (!this.wifiSerial[device] && /connected to|already connected/i.test(cr)) {
            this.wifiSerial[device] = target;
            this.wifiVia[device] = 'tailscale';
            if (!this.serial[device]) { this.serial[device] = target; this.via[device] = 'tailscale'; }
          }
        }
        this.hub.poll().catch(() => {});
        return msgs.join('\n');
      },
      // 无线 ADB
      wadbPair: async ({ device, addr, code }) => this.w.pair(String(addr || '').trim(), String(code || '').trim(), device),
      wadbAdd: async (o) => this.w.addDevice(o),
      wadbQr: async () => this.w.qrStart(),
      wadbQrStop: async () => this.w.qrStop(),
      wadbSet: async (o) => this.w.setDevice(o),
      // 直接连接指定无线调试地址（支持完整 ip:port 或仅 5 位端口号自动补当前设备 IP）
      wadbConnect: async ({ device, addr }) => {
        const target = this.w.resolveAddr(device, addr);
        if (!/^[\d.]+:\d+$/.test(target)) throw new Error('请输入无线调试的 IP:端口（或先选设备后直接输入 5 位端口）');
        const r = (await this.adbConnect(target, 10000)).out.trim();
        this.w.L(`手动无线连接 ${target} → ${r}`);
        if (!/connected to|already connected/i.test(r)) throw new Error('连接失败：' + (r || '无响应'));
        const ip = target.replace(/:\d+$/, '');
        if (device) {
          const d = this.hub.device(device), sn = d && this.w.serialOf(d);
          if (sn && !isTsIp(ip)) { this.w.db.known[sn] = { ip, at: Date.now() }; this.w.save(); }
          if (!isTsIp(ip)) this.hub.hint(device, ip);
          this.wifiSerial[device] = target;
          this.wifiVia[device] = isTsIp(ip) ? 'tailscale' : 'lan';
          if (!this.serial[device]) { this.serial[device] = target; this.via[device] = this.wifiVia[device]; }
        }
        this.hub.poll().catch(() => {});
        return '无线 ADB 已连接 ' + target;
      },
      // 一键无线 ADB 连群星 Link：先确保无线 ADB 连通（支持传入端口/地址、有线开启 5555、已有通道直连或端口扫描），再经无线 ADB 隧道建立群星 Link
      wadbLink: async ({ device, addr }) => {
        const d = this.hub.device(device);
        if (!d || !d.adb) throw new Error('这台设备没有配置 adb');
        const sl = this.hub.adapter('starlink');
        if (!sl || !sl.connectVia) throw new Error('群星链接适配器未加载');
        const msgs = [];
        if (addr && String(addr).trim()) {
          msgs.push(await this.actions().wadbConnect({ device, addr }));
        } else if (!this.wifiSerial[device]) {
          if (this.usbSerial[device]) {
            msgs.push(await this.actions().enableWifi({ device }));
          } else {
            const mdns = await this.mdns();
            let linked = null;
            for (const ch of this.hub.routes(device).filter(c => c.via !== 'usb' && c.via !== 'wadb')) {
              const t = this.targets(d, ch, mdns).find(x => /^[\w.-]+:\d+$/.test(x));
              if (!t) continue;
              const r = (await this.adbConnect(t, 8000)).out.trim();
              if (/connected to|already connected/i.test(r)) {
                linked = t;
                this.wifiSerial[device] = t;
                this.wifiVia[device] = ch.via;
                if (!this.serial[device]) { this.serial[device] = t; this.via[device] = ch.via; }
                msgs.push('无线 ADB 已连接 ' + t);
                break;
              }
            }
            if (!linked) {
              const sn = this.w.serialOf(d);
              const ip = this.w.liveIp(d) || (sn && this.w.db.known[sn] && this.w.db.known[sn].ip);
              if (sn && ip) {
                const found = await this.w.scanFor(d, sn, ip);
                if (found) {
                  this.wifiSerial[device] = found;
                  this.wifiVia[device] = isTsIp(ip) ? 'tailscale' : 'lan';
                  if (!this.serial[device]) { this.serial[device] = found; this.via[device] = this.wifiVia[device]; }
                  msgs.push('已扫到并连上无线 ADB ' + found);
                }
              }
            }
          }
        }
        if (!this.wifiSerial[device]) {
          throw new Error('无线 ADB 尚未连上：请在手机「开发者选项 → 无线调试」打开开关，填入当前端口号再点「一键连星链」（首次需先配对）');
        }
        const slMsg = await sl.connectVia(device, 'wadb', { forceReplace: true });
        msgs.push(slMsg);
        this.hub.poll().catch(() => {});
        return msgs.join('；');
      },
      wadbScan: async ({ device }) => {
        const d = this.hub.device(device), sn = d && this.w.serialOf(d); if (!sn) throw new Error('这台设备没有序列号');
        const live = this.w.liveIp(d);
        if (live && (!this.w.db.known[sn] || this.w.db.known[sn].ip !== live)) {
          this.w.db.known[sn] = { ip: live, at: Date.now() };
          this.w.save();
        }
        const k = this.w.db.known[sn];
        const ip = live || (k && k.ip);
        if (!ip) throw new Error('还不知道这台设备的内网 IP（连一次星链或在同局域网开一次无线调试，群星就会记住）');
        const a = await this.w.scanFor(d, sn, ip); return a ? '扫到并连上了 ' + a : '没扫到，看日志';
      },
      appsRefresh: async () => { await this.apps.refresh(); return '已重新读取各设备的 App 和电脑上的 APK'; },
      appInstall: async ({ device, pkg }) => this.apps.install(device, pkg),
      appUpdateAll: async () => this.apps.updateAll(),
      wadbRefresh: async () => { await this.w.mdns(true); return '已重新扫描广播'; },
      wadbTakeover: async () => { this.w.db.takeover = true; this.w.save(); await this.w.takeover(); return '群星已接管无线 ADB'; },
      installKeeper: async ({ device }) => {
        const d = this.hub.device(device);
        const serial = this.need(device);
        const su = await this.adb(['-s', serial, 'shell', 'su -c id 2>&1'], { timeoutMs: 8000 });
        if (!/uid=0/.test(su.out)) throw new Error('需要 Root 权限（Magisk / KernelSU / APatch）才能安装开机自启守护：' + su.out.trim());
        const fs = require('fs');
        const modDir = path.join(this.hub.root, 'modules', 'adb_wifi_keeper');
        if (!fs.existsSync(modDir)) throw new Error('找不到模块目录：modules/adb_wifi_keeper');
        await this.adb(['-s', serial, 'shell', 'mkdir -p /data/local/tmp/adb_wifi_keeper'], { timeoutMs: 6000 });
        for (const f of ['module.prop', 'post-fs-data.sh', 'service.sh', 'uninstall.sh']) {
          const fp = path.join(modDir, f);
          if (fs.existsSync(fp)) await this.adb(['-s', serial, 'push', fp, '/data/local/tmp/adb_wifi_keeper/' + f], { timeoutMs: 10000 });
        }
        const installCmd = 'su -c "mkdir -p /data/adb/modules/adb_wifi_keeper && cp -f /data/local/tmp/adb_wifi_keeper/* /data/adb/modules/adb_wifi_keeper/ && chmod 755 /data/adb/modules/adb_wifi_keeper/*.sh && settings put global adb_allowed_connection_time 0 && settings put global adb_enabled 1 && settings put global adb_wifi_enabled 1 && nohup sh /data/adb/modules/adb_wifi_keeper/service.sh >/dev/null 2>&1 &"';
        const r = await this.adb(['-s', serial, 'shell', installCmd], { timeoutMs: 12000 });
        if (r.code && r.code !== 0) throw new Error((r.err || r.out || '安装失败').trim());
        return '已为 ' + ((d && d.name) || device) + ' 部署无线 ADB 开机自启守护并拉起';
      },
      // 非 Root 方案：免 Root 授予 WRITE_SECURE_SETTINGS + 配对永不过期 + 如装了 Shizuku 自动拉起
      enableNonRootKeeper: async ({ device }) => {
        const d = this.hub.device(device);
        const serial = this.need(device);
        const cmd =
          'pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS 2>/dev/null; ' +
          'settings put global adb_allowed_connection_time 0 2>/dev/null; ' +
          'settings put global adb_enabled 1 2>/dev/null; ' +
          'settings put global adb_wifi_enabled 1 2>/dev/null; ' +
          'SHZ=none; ' +
          'if pm path moe.shizuku.privileged.api >/dev/null 2>&1; then ' +
          '  if [ -f /sdcard/Android/data/moe.shizuku.privileged.api/start.sh ]; then ' +
          '    sh /sdcard/Android/data/moe.shizuku.privileged.api/start.sh >/dev/null 2>&1 && SHZ=started || SHZ=failed; ' +
          '  else ' +
          '    APK=$(pm path moe.shizuku.privileged.api | head -n1 | cut -d: -f2); ' +
          '    LIB=$(dirname "$APK")/lib/arm64/libshizuku.so; ' +
          '    if [ -x "$LIB" ]; then "$LIB" >/dev/null 2>&1 && SHZ=started || SHZ=failed; else SHZ=installed; fi; ' +
          '  fi; ' +
          'fi; ' +
          'echo "SHIZUKU=$SHZ"';
        const r = await this.adb(['-s', serial, 'shell', cmd], { timeoutMs: 15000 });
        const shz = ((r.out || '').match(/SHIZUKU=(\w+)/) || [])[1] || 'none';
        const shzMsg = shz === 'started' ? 'Shizuku 已拉起' : shz === 'installed' ? '检测到 Shizuku（请在手机点一次启动）' : shz === 'failed' ? 'Shizuku 启动脚本未成功（可在手机无线激活）' : '未安装 Shizuku（可按需安装）';
        return '已为 ' + ((d && d.name) || device) + ' 配置免 Root 无线保活（WRITE_SECURE_SETTINGS 已授、配对永不过期）· ' + shzMsg;
      },
      disconnect: async ({ device }) => {
        const s = this.wifiSerial[device] || this.need(device);
        if (isUsbSerial(s)) throw new Error('当前是有线 USB 连接，直接拔线即可断开');
        const r = (await this.adb(['disconnect', s], { timeoutMs: 8000 })).out.trim();
        this.lastConnect[s] = Date.now();
        return r;
      },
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
      // 打开 scrcpy 投屏窗口（保持常亮，不自动熄屏）
      mirror: async ({ device }) => {
        const s = this.need(device);
        if (!exists(this.scrcpy)) throw new Error('找不到 scrcpy.exe：' + this.scrcpy);
        const d = this.hub.device(device);
        const args = ['-s', s, '--window-title', '群星 · ' + (d ? d.name : device), '--stay-awake'];
        if (this.via[device] && this.via[device] !== 'lan' && this.via[device] !== 'usb') args.push('--video-bit-rate=4M', '--max-size=1600'); // 跨网络时降一点码率更稳
        const scEnv = this.exe ? Object.assign({}, process.env, { ADB: this.exe }) : undefined;
        const pid = launch(this.scrcpy, args, path.dirname(this.scrcpy), scEnv);
        if (MAC && mac && pid) mac.bringPidToFront(pid);
        else if (WIN && win && pid) win.bringPidToFront(pid);
        return '投屏窗口已打开';
      },
      // 单应用独立虚拟屏投屏（scrcpy --new-display --start-app=<pkg>，不抢占手机主屏幕）
      mirrorApp: async ({ device, pkg, size, name }) => {
        const s = this.need(device);
        if (!exists(this.scrcpy)) throw new Error('找不到 scrcpy：' + this.scrcpy);
        const cleanPkg = String(pkg || '').trim();
        if (!/^[a-zA-Z0-9._-]+$/.test(cleanPkg)) throw new Error('无效的应用包名：' + cleanPkg);
        const d = this.hub.device(device);
        const label = String(name || '').trim() || cleanPkg;

        // 启动前一次快速检查：确认目标包有可启动入口 + 手机亮屏状态 + 主屏是否已有同名运行任务
        let isAsleep = false;
        let existingTaskId = null;
        try {
          const chkCmd = `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${cleanPkg} 2>&1; echo @@WAKE@@; dumpsys power | grep -m1 mWakefulness= 2>/dev/null || true; echo @@TASK@@; dumpsys activity activities | grep -E "Task\\{.*${cleanPkg}" | head -n 4 2>/dev/null || true`;
          const chk = await this.adb(['-s', s, 'shell', chkCmd], { timeoutMs: 4000 });
          const raw = String(chk.out || '');
          const [resPart = '', rest1 = ''] = raw.split('@@WAKE@@');
          const [wakePart = '', taskPart = ''] = rest1.split('@@TASK@@');
          if (/No activity found/i.test(resPart)) {
            throw new Error(`「${label}」(${cleanPkg}) 不是可独立启动的应用，请切到目标 App 或点下方快捷图标`);
          }
          isAsleep = /mWakefulness=(Dozing|Asleep)/i.test(wakePart);
          const tm = taskPart.match(/Task\{[0-9a-f]+\s+#(\d+)\b/i);
          if (tm) existingTaskId = tm[1];
        } catch (e) {
          if (e && /不是可独立启动的应用/.test(e.message)) throw e;
        }

        const disp = /^\d+x\d+(?:\/\d+)?$/.test(String(size || '')) ? String(size) : '1080x1920/320';
        const args = ['-s', s, '--new-display=' + disp, '--start-app=' + cleanPkg, '--window-title', `群星单窗 · ${label} (${d ? d.name : device})`, '--stay-awake', '--no-vd-destroy-content', '--no-vd-system-decorations'];
        if (this.via[device] && this.via[device] !== 'lan' && this.via[device] !== 'usb') args.push('--video-bit-rate=4M');
        const scEnv = this.exe ? Object.assign({}, process.env, { ADB: this.exe }) : undefined;
        const pid = launch(this.scrcpy, args, path.dirname(this.scrcpy), scEnv);
        if (MAC && mac && pid) mac.bringPidToFront(pid);
        else if (WIN && win && pid) win.bringPidToFront(pid);

        // 若该 App 原本已在主屏运行（singleTask/singleTop 如微信/B站），部分系统不会在虚拟屏重复启动；
        // 延迟 1.6s 巡检一次：若新建的虚拟屏仍为空且原任务还在主屏，自动把现有任务无缝迁入虚拟屏（不杀进程、不丢进度）
        if (existingTaskId && !isAsleep) {
          setTimeout(() => {
            const rescueCmd = `VD=$(dumpsys display | grep -E "DisplayInfo\\{\"scrcpy\", displayId [0-9]+" | sed -n 's/.*displayId \\([0-9]*\\).*/\\1/p' | tail -n 1); if [ -n "$VD" ] && [ "$VD" != "0" ]; then HAS=$(dumpsys activity activities | awk -v d="Display #$VD " 'index($0,d)==1{f=1;next} /^Display #/{f=0} f && /ActivityRecord/{c++} END{print c+0}'); if [ "$HAS" = "0" ]; then am display move-stack ${existingTaskId} "$VD" 2>/dev/null || true; fi; fi`;
            this.adb(['-s', s, 'shell', rescueCmd], { timeoutMs: 4000 }).catch(() => {});
          }, 1600);
        }

        if (isAsleep) return `已为 ${label} 启动独立窗口（手机当前息屏，亮屏解锁后画面即刻显示）`;
        return `已为 ${label} 打开独立窗口（不占手机主屏）`;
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
