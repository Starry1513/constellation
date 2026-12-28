// 群星 · 无线 ADB（把 D:\android\adb\adb_auto_connect.ps1 那套整个搬进来）
//   · 发现：adb 的 mDNS 广播（开着「无线调试」的设备），按序列号认设备，IP 变了也认得；记住每台设备最近的内网 IP
//   · 广播被挡住时：扫这台设备上次的 IP 的端口（无线调试端口每次随机），找到后 adb connect 并核对序列号
//   · 连接卡在 offline 超过 12 秒：断开再连
//   · 配对：在群星里直接输配对码
//   · 内网穿透：每台设备单独开关（config.json 里 adb.tunnel）。开 = 让 adbd 在 5555 端口监听，经 Tailscale 连 100.x:5555；
//     关 = 群星只走内网，已有的穿透连接也断开
//   · 接管：写 D:\android\adb\starry_takeover.flag，停掉旧的重连监控和 ADB 托盘（托盘下次开机再起来也不会再拉旧监控）；文件桥接由群星看着
// 数据：data/wadb.json（每台设备最近的 IP、上次扫端口的时间）
const fs = require('fs');
const path = require('path');
const net = require('net');
const { run } = require('./run');

const OFFLINE_HEAL_MS = 12e3, SCAN_EVERY_MS = 10 * 60e3, MDNS_CACHE_MS = 8e3;
const serialOfName = n => ((String(n || '').match(/^adb-([0-9A-Za-z]+)-/) || [])[1] || null);

class Wadb {
  constructor(adb) {
    this.a = adb; this.hub = adb.hub;
    this.file = path.join(this.hub.root, 'data', 'wadb.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = null; }
    this.db = Object.assign({ known: {}, scanAt: {}, takeover: true }, this.db || {});
    this.logs = []; this.offSince = {}; this.services = []; this.svcAt = 0; this.scanning = {};
    this.adbDir = path.join(path.dirname(this.hub.root), 'adb');
    if (this.db.takeover) setTimeout(() => this.takeover().catch(e => this.L('接管失败：' + e.message)), 8000);
  }
  save() { clearTimeout(this.sT); this.sT = setTimeout(() => { try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.db, null, 1)); fs.renameSync(t, this.file); } catch (e) {} }, 500); }
  L(msg) { const d = new Date(); this.logs.push(String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0') + ' ' + msg); if (this.logs.length > 120) this.logs.splice(0, 40); }
  serialOf(d) { return (d.adb && (d.adb.serial || serialOfName(d.adb.lan))) || null; }

  // adb mdns services → [{ name, type:'connect'|'pairing', ip, port, serial }]
  async mdns(force) {
    if (!force && Date.now() - this.svcAt < MDNS_CACHE_MS) return this.services;
    const r = await this.a.adb(['mdns', 'services'], { timeoutMs: 8000 });
    const list = [];
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(\S+)\s+_adb-tls-(connect|pairing)\._tcp\.?\s+([\d.]+):(\d+)/);
      if (m && !list.some(x => x.name === m[1] && x.type === m[2])) list.push({ name: m[1], type: m[2], ip: m[3], port: +m[4], serial: serialOfName(m[1]) });
    }
    this.services = list; this.svcAt = Date.now();
    return list;
  }

  /** 从 reach / starlink 取这台设备当前最新的内网 IP（切到手机热点后 IP 变了也能立刻跟上） */
  liveIp(d) {
    const isLan = ip => ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
    const rh = this.hub.get(d.id, 'reach', 'host');
    if (isLan(rh)) return rh;
    const sl = this.hub.adapter('starlink');
    const slId = sl && sl.hubMap && sl.hubMap[d.id];
    const sd = slId && sl.sl && sl.sl.devices && sl.sl.devices.get(slId);
    if (sd && isLan(sd.address)) return sd.address;
    return null;
  }

  // 每轮 adb 探测后调一次：记 IP、修 offline、mDNS 找不到时扫端口
  async tick(states, usbList = []) {
    this.usbList = usbList;
    this.keepBridge();
    const svc = await this.mdns().catch(() => []);
    for (const s of svc) if (s.type === 'connect' && s.serial) {
      const k = this.db.known[s.serial];
      if (!k || k.ip !== s.ip) { this.db.known[s.serial] = { ip: s.ip, at: Date.now() }; this.save(); this.L(`记下 ${s.serial} 的内网地址 ${s.ip}`); }
      else if (Date.now() - k.at > 3600e3) { k.at = Date.now(); this.save(); }
    }
    // offline 超过 12 秒：断开再连（电脑重启后平板还拿着旧会话，就会一直卡在 offline）
    const now = Date.now();
    for (const [addr, st] of Object.entries(states)) {
      if (st !== 'offline') { delete this.offSince[addr]; continue; }
      if (!this.offSince[addr]) { this.offSince[addr] = now; continue; }
      if (now - this.offSince[addr] < OFFLINE_HEAL_MS) continue;
      delete this.offSince[addr];
      this.L(`${addr} 卡在 offline，断开重连`);
      await this.a.adb(['disconnect', addr], { timeoutMs: 6000 });
      if (/^[\d.]+:\d+$/.test(addr)) { const r = (await this.a.adb(['connect', addr], { timeoutMs: 10000 })).out.trim(); this.L(`  adb connect ${addr} → ${r}`); }
    }
    // 配置里要自动连、现在没连上、mDNS 里也找不到的设备：优先用最新内网 IP 扫端口（每台 10 分钟最多一次，后台跑）
    for (const d of this.hub.devices) {
      if (!d.adb || d.adb.auto === false || this.a.serial[d.id]) continue;
      const sn = this.serialOf(d); if (!sn || svc.some(s => s.serial === sn && s.type === 'connect')) continue;
      const live = this.liveIp(d);
      if (live && (!this.db.known[sn] || this.db.known[sn].ip !== live)) {
        this.db.known[sn] = { ip: live, at: now };
        delete this.db.scanAt[sn];
        this.save();
        this.L(`${d.name}：同步最新内网地址 ${live}`);
      }
      const k = this.db.known[sn]; if (!k || this.scanning[sn] || now - (this.db.scanAt[sn] || 0) < SCAN_EVERY_MS) continue;
      this.db.scanAt[sn] = now; this.save();
      this.scanFor(d, sn, k.ip).catch(e => this.L('扫端口出错：' + e.message));
    }
  }

  // 文件桥接（adb\bridge，给 Claude 用的）：原来 ADB 托盘负责看着它，现在群星看。超过 1 分钟没心跳就拉起来（每 5 分钟最多一次）
  keepBridge() {
    if (process.platform !== 'win32' || Date.now() - (this.bridgeAt || 0) < 60e3) return;
    this.bridgeAt = Date.now();
    let age = Infinity; try { age = Date.now() - fs.statSync(path.join(this.adbDir, 'bridge', 'alive.txt')).mtimeMs; } catch (e) {}
    if (age < 60e3 || Date.now() - (this.bridgeKick || 0) < 5 * 60e3) return;
    this.bridgeKick = Date.now();
    this.hub.action('system', 'bridgeStart', {}).then(() => this.L('文件桥接没在跑，已重新启动')).catch(e => this.L('启动文件桥接失败：' + e.message));
  }

  // 端口扫描兜底（mDNS 被路由器挡住时）：30000–60999 并发试连，开着的挨个 adb connect，核对序列号
  async scanFor(d, sn, ip) {
    this.scanning[sn] = true;
    try {
      this.L(`${d.name}：广播里找不到，扫 ${ip} 的端口…`);
      const p5555 = await scanPorts(ip, 5555, 5555, 1, 500);
      const open = p5555.length ? p5555 : await scanPorts(ip, 30000, 60999);
      if (!open.length) { this.L(`${d.name}：${ip} 上没有开着的端口（不在家 / 无线调试没开）`); return null; }
      for (const p of open) {
        const addr = ip + ':' + p, r = (await this.a.adb(['connect', addr], { timeoutMs: 8000 })).out.trim();
        if (!/connected to/.test(r)) continue;
        const real = (await this.a.adb(['-s', addr, 'shell', 'getprop ro.serialno'], { timeoutMs: 8000 })).out.trim();
        if (real && real.toLowerCase() === sn.toLowerCase()) { this.L(`${d.name}：扫到了 ${addr}，已连上`); return addr; }
        await this.a.adb(['disconnect', addr], { timeoutMs: 5000 });
        if (/authenticat|pair/i.test(r)) this.L(`${d.name}：${addr} 能连但没授权，需要重新配对`);
      }
      this.L(`${d.name}：扫到 ${open.length} 个端口，都不是这台`);
      return null;
    } finally { delete this.scanning[sn]; }
  }

  // ---------- 接管旧的无线 ADB 脚本 ----------
  async takeover() {
    if (process.platform !== 'win32') return;
    const flag = path.join(this.adbDir, 'starry_takeover.flag');
    if (!fs.existsSync(this.adbDir)) return;
    const had = fs.existsSync(flag);
    fs.writeFileSync(flag, '群星已接管无线 ADB（发现、自动重连、修 offline、配对、内网穿透）。删掉这个文件，旧的 adb_auto_connect 监控就会恢复。\r\n');
    // 第一次接管：停旧监控 + 重启 ADB 托盘（让它读到 flag）；之后只看旧监控有没有又被拉起来
    const ps = `$k=@(); Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='pwsh.exe'\" | Where-Object { $_.CommandLine -like '*adb_auto_connect.ps1*-Monitor*' -or (${had ? '$false' : '$true'} -and $_.CommandLine -like '*adb_tray.ps1*') } | ForEach-Object { $k += ($_.CommandLine -like '*adb_tray*'); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; ` +
      `Write-Output ($k.Count)`;
    const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 30000 });
    const n = (r.out.match(/\d+/g) || []).map(Number).pop() || 0;
    if (!had) this.L('已接管无线 ADB：旧的重连监控、ADB 托盘停掉了，发现 / 重连 / 修 offline / 配对 / 穿透都由群星来做');
    else if (n) this.L(`旧的重连监控又被拉起来了，已停掉（${n} 个）`);
  }

  // ---------- 给界面 ----------
  status() {
    const svc = this.services, tsPeers = this.hub.devices.filter(d => d.id.startsWith('ts:')).map(d => ({ name: d.ts || d.name, ip: this.hub.get(d.id, 'tailscale', 'ip') || null, os: this.hub.get(d.id, 'tailscale', 'os') || '' }));
    const devices = this.hub.devices.filter(d => d.adb).map(d => {
      const sn = this.serialOf(d), ts = (d.reach || []).find(r => r.via === 'tailscale');
      const live = this.liveIp(d);
      return { id: d.id, name: d.name, serial: sn, auto: d.adb.auto !== false, tunnel: d.adb.tunnel !== false && !!d.adb.tailscale && !!ts, tunnelCfg: d.adb.tunnel, tsName: ts ? ts.name : null,
        connected: this.a.serial[d.id] || null, via: this.a.via[d.id] || null,
        usb: this.a.usbSerial[d.id] || null, wifi: this.a.wifiSerial[d.id] || null, wifiVia: this.a.wifiVia[d.id] || null,
        ip: live || (sn && this.db.known[sn] ? this.db.known[sn].ip : null),
        liveIp: live || null,
        inMdns: !!(sn && svc.some(s => s.serial === sn && s.type === 'connect')), scanning: !!(sn && this.scanning[sn]) };
    });
    const knownSn = new Set(devices.map(d => d.serial).filter(Boolean));
    const freshMdns = svc.filter(s => s.type === 'connect' && s.serial && !knownSn.has(s.serial));
    const freshUsb = (this.usbList || []).filter(u => u.state === 'device' && u.serial && !knownSn.has(u.serial) && !freshMdns.some(x => x.serial === u.serial))
      .map(u => ({ serial: u.serial, usb: true, model: u.model || '' }));
    const fresh = [...freshUsb, ...freshMdns];
    const pairing = svc.filter(s => s.type === 'pairing');
    const qr = this.qr ? { name: this.qr.name, text: this.qr.text, state: this.qr.state, msg: this.qr.msg, left: Math.max(0, 180 - Math.round((Date.now() - this.qr.at) / 1000)) } : null;
    return { devices, fresh, pairing: pairing.filter(p => !this.qr || p.name !== this.qr.name), tsPeers, takeover: this.db.takeover, qr, log: this.logs.slice(-40) };
  }

  // ---------- 改配置（config.json，中台会自动重启生效） ----------
  editConfig(fn) {
    const f = path.join(this.hub.root, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(f, 'utf8'));
    const r = fn(cfg);
    fs.copyFileSync(f, f + '.bak_wadb');
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
    return r;
  }

  resolveAddr(device, raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    if (/^[\d.]+:\d+$/.test(s)) return s;
    if (/^\d{4,5}$/.test(s) && device) {
      const d = this.hub.device(device), sn = d && this.serialOf(d);
      const ip = (d && this.liveIp(d)) || (sn && this.db.known[sn] && this.db.known[sn].ip) || this.hub.get(device, 'tailscale', 'ip');
      if (ip) return ip + ':' + s;
    }
    return s;
  }

  async pair(addr, code, device) {
    addr = this.resolveAddr(device, addr);
    if (!/^[\d.]+:\d+$/.test(addr || '')) throw new Error('配对地址要像 192.168.0.25:37123（或只填 5 位端口号；来自「使用配对码配对设备」）');
    if (!/^\d{6}$/.test(code || '')) throw new Error('配对码是 6 位数字');
    const r = (await this.a.adb(['pair', addr, code], { timeoutMs: 20000 })).out.trim();
    this.L(`配对 ${addr} → ${r}`);
    if (!/Successfully paired/i.test(r)) throw new Error('配对失败：' + r);
    this.svcAt = 0;
    this.hub.poll().catch(() => {});
    return '配对成功，几秒后会自动连上';
  }

  // 扫码配对：面板显示二维码（WIFI:T:ADB;S:名字;P:密码;;），设备上「使用二维码配对设备」扫它后
  // 会广播一个以这个名字命名的配对服务 → 群星看到就自动 adb pair（不用再手抄 6 位码）
  qrStart() {
    const rnd = n => require('crypto').randomBytes(n).toString('hex');
    this.qrStop();
    const q = this.qr = { name: 'starry-' + rnd(3), pwd: rnd(5), at: Date.now(), state: 'waiting', msg: '等设备扫码…' };
    q.text = `WIFI:T:ADB;S:${q.name};P:${q.pwd};;`;
    const loop = async () => {
      if (this.qr !== q || q.state !== 'waiting') return;
      if (Date.now() - q.at > 180e3) { q.state = 'timeout'; q.msg = '3 分钟没扫，二维码过期了'; return; }
      try {
        const svc = await this.mdns(true);
        const s = svc.find(x => x.type === 'pairing' && x.name === q.name);
        if (s) {
          q.state = 'pairing'; q.msg = '扫到了，正在配对 ' + s.ip + ':' + s.port;
          const r = (await this.a.adb(['pair', s.ip + ':' + s.port, q.pwd], { timeoutMs: 20000 })).out.trim();
          this.L(`扫码配对 ${s.ip}:${s.port} → ${r}`);
          if (/Successfully paired/i.test(r)) { q.state = 'ok'; q.msg = '配对成功，几秒后会自动连上'; this.svcAt = 0; }
          else { q.state = 'failed'; q.msg = '配对失败：' + r; }
          this.hub.poll().catch(() => {});
          return;
        }
      } catch (e) { this.L('扫码配对出错：' + e.message); }
      q.timer = setTimeout(loop, 2000);
    };
    this.L('显示配对二维码 ' + q.name);
    loop();
    return { name: q.name, text: q.text };
  }
  qrStop() { if (this.qr) { clearTimeout(this.qr.timer); if (this.qr.state === 'waiting') this.qr.state = 'stopped'; } this.qr = null; return '已关闭二维码'; }

  addDevice({ serial, name, type }) {
    if (!/^[0-9A-Za-z]{4,40}$/.test(serial || '')) throw new Error('序列号不对');
    const svc = this.services.find(s => s.serial === serial && s.type === 'connect');
    name = String(name || '').trim() || serial;
    return this.editConfig(cfg => {
      if (cfg.devices.some(d => d.adb && (d.adb.serial === serial || serialOfName(d.adb.lan) === serial))) throw new Error('这台已经在群星里了');
      let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 12) || ('dev' + serial.slice(-4).toLowerCase());
      while (cfg.devices.some(d => d.id === id)) id += '2';
      cfg.devices.push({
        id, name, type: type === 'pad' ? 'pad' : 'phone',
        adb: { lan: svc ? svc.name + '._adb-tls-connect._tcp' : 'auto', serial, tailscale: ':5555' },
        reach: [{ via: 'usb' }, { via: 'lan', host: 'auto' }, { via: 'wadb' }]
      });
      this.L(`加入群星：${name}（${serial}）`);
      return `已把「${name}」加进群星（中台会自动重启一下）`;
    });
  }

  // 自动重连 / 内网穿透开关；tsName = 这台设备在 Tailscale 里的名字（配置里还没有时用）
  async setDevice({ device, auto, tunnel, tsName }) {
    const d = this.hub.device(device); if (!d || !d.adb) throw new Error('这台设备没有 adb 配置');
    const msgs = [];
    if (tunnel === true) {
      const ts = (d.reach || []).find(r => r.via === 'tailscale');
      if (!ts && !tsName) throw new Error('这台设备还没对上 Tailscale：在下拉框里选它在 Tailscale 里的名字');
      // 让 adbd 在 5555 端口监听（root 用 setprop 并在后台重启 adbd；没 root 用 adb tcpip 5555）
      const s = this.a.serial[device];
      if (s) {
        const port = (await this.a.adb(['-s', s, 'shell', 'getprop service.adb.tcp.port'], { timeoutMs: 8000 })).out.trim();
        if (port !== '5555') {
          const root = (await this.a.adb(['-s', s, 'shell', "su -c 'id -u' 2>/dev/null"], { timeoutMs: 10000 })).out.trim() === '0';
          if (root) {
            await this.a.adb(['-s', s, 'shell', "su -c 'setprop persist.adb.tcp.port 5555; setprop service.adb.tcp.port 5555; (sleep 1; stop adbd; start adbd) >/dev/null 2>&1 &'"], { timeoutMs: 10000 });
            msgs.push('已用 root 让 adbd 在 5555 端口监听（adbd 重启，连接会断几秒再自动连回）');
          } else {
            const r = (await this.a.adb(['-s', s, 'tcpip', '5555'], { timeoutMs: 10000 })).out.trim();
            msgs.push('没有 root，用 adb tcpip 5555：' + r + '（设备重启后要再开一次）');
          }
          this.L(`${d.name}：打开 5555 端口`);
        }
      } else msgs.push('设备现在没连上，等它连上后再开一次穿透（要让设备上的 adbd 在 5555 端口监听）');
    }
    const r = this.editConfig(cfg => {
      const c = cfg.devices.find(x => x.id === device); if (!c || !c.adb) throw new Error('config.json 里没有这台');
      if (auto != null) c.adb.auto = !!auto;
      if (tunnel != null) {
        c.adb.tunnel = !!tunnel;
        if (tunnel) {
          c.adb.tailscale = c.adb.tailscale || ':5555';
          c.reach = c.reach || [{ via: 'lan', host: 'auto' }];
          if (!c.reach.some(x => x.via === 'tailscale')) c.reach.push({ via: 'tailscale', name: tsName });
        }
      }
      return `${c.name}：自动重连${c.adb.auto === false ? '关' : '开'}，内网穿透${c.adb.tunnel === false ? '关' : (c.adb.tunnel ? '开' : '按默认')}`;
    });
    if (tunnel === false) {
      // 断掉已有的穿透连接（100.x 的地址）
      const st = await this.a.adb(['devices'], { timeoutMs: 8000 });
      for (const line of st.out.split('\n')) { const m = line.match(/^(100\.\d+\.\d+\.\d+:\d+)\s/); if (m && this.a.serial[device] === m[1]) { await this.a.adb(['disconnect', m[1]], { timeoutMs: 5000 }); msgs.push('已断开穿透连接 ' + m[1]); } }
    }
    this.L(r);
    return [r, ...msgs].join('\n');
  }
}

// 并发试连一段端口，返回开着的
function scanPorts(ip, from, to, batch = 800, waitMs = 500) {
  return new Promise(async done => {
    const open = [];
    for (let p = from; p <= to; p += batch) {
      const ps = [];
      for (let q = p; q < Math.min(p + batch, to + 1); q++) ps.push(new Promise(ok => {
        const s = net.connect({ host: ip, port: q }); let fin = false;
        const end = hit => { if (fin) return; fin = true; s.destroy(); if (hit) open.push(q); ok(); };
        s.setTimeout(waitMs, () => end(false)); s.on('connect', () => end(true)); s.on('error', () => end(false));
      }));
      await Promise.all(ps);
    }
    done(open.sort((a, b) => a - b));
  });
}

module.exports = { Wadb, serialOfName };
