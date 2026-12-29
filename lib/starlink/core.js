// 群星链接（电脑端）· KDE Connect 协议 v8 内核（兼容 v7），和安卓端 com.starry.link 的 LinkManager 一一对应
//   发现：UDP 1716 广播 / 单播 identity
//   建连：TCP 发起方先发明文 identity，然后 **TCP 发起方当 TLS 服务端，接受方当 TLS 客户端**
//   v8：TLS 后双方再各发一次完整 identity，核对 deviceId / 版本
//   配对：kdeconnect.pair {pair, timestamp}；配对 = 存下对方证书（钉住）
//   群星扩展：starry.presence（告诉对方我的所有地址 + TCP 端口）
const EventEmitter = require('events');
const net = require('net');
const tls = require('tls');
const dgram = require('dgram');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verificationKey } = require('./cert');
const { MdnsDiscovery } = require('./mdns');
const { arpTable, tcp: tcpProbe, lanNets, sameLan, samePrivateFamily, isPrivate, isIPv4, isVirtualIface, isTailscaleIp, isApipa, isFakeIp, broadcastOf, subnetHosts } = require('../probe');

const PROTOCOL_VERSION = +(process.env.STARLINK_V || 8), UDP_PORT = 1716, MIN_TCP = 1716, MAX_TCP = 1764, MIN_PAY = 1739, MAX_PAY = 1764;
const PRESENCE = 'starry.presence';
const PEERS = 'starry.peers';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_]{32,38}$/.test(id);
const isLoopback = ip => !ip || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
const VIA_LABEL = { usb: '有线 ADB', wadb: '无线 ADB', lan: '同局域网', tailscale: 'Tailscale 内网穿透', host: '常驻主机' };
const VIA_PRIORITY = { usb: 40, lan: 35, wadb: 30, tailscale: 20, host: 10 };
function classifyAddr(ip, meta) {
  if (meta && meta.via) return meta.via;
  if (isTailscaleIp(ip)) return 'tailscale';
  if (isLoopback(ip)) return 'usb';
  if (ip && !isPrivate(ip)) return 'host';
  return 'lan';
}

function packet(type, body) { return { id: Date.now(), type, body: body || {} }; }
const ser = p => Buffer.from(JSON.stringify(p) + '\n', 'utf8');

class TrustStore {
  constructor(dir) { this.dir = dir; fs.mkdirSync(dir, { recursive: true }); }
  file(id) { return path.join(this.dir, id.replace(/[^A-Za-z0-9_]/g, '_') + '.json'); }
  get(id) { try { return JSON.parse(fs.readFileSync(this.file(id), 'utf8')); } catch (e) { return null; } }
  has(id) { return fs.existsSync(this.file(id)); }
  certMatches(id, der) { const e = this.get(id); return !!e && Buffer.from(e.cert, 'base64').equals(der); }
  trust(id, name, type, der) {
    const old = this.get(id) || {};
    fs.writeFileSync(this.file(id), JSON.stringify(Object.assign(old, { name, type, cert: der.toString('base64'), pairedAt: Date.now() })));
  }
  untrust(id) { try { fs.unlinkSync(this.file(id)); } catch (e) {} }
  remember(id, addrs, tcpPort, meta = null) {
    const e = this.get(id); if (!e) return;
    const cur = [];
    for (const a of [...(addrs || []), ...(e.addrs || [])]) {
      if (!a || !isIPv4(a) || isLoopback(a) || isApipa(a) || isFakeIp(a)) continue;
      if (!isPrivate(a) && !isTailscaleIp(a)) continue;
      if (!cur.includes(a)) cur.push(a);
    }
    e.addrs = cur.slice(0, 6);
    if (tcpPort > 0) e.tcpPort = tcpPort;
    if (meta && typeof meta === 'object') {
      if (meta.role) e.role = String(meta.role);
      if (meta.fixedHost !== undefined) {
        const fh = String(meta.fixedHost || '').trim();
        if (fh) e.fixedHost = fh;
        else delete e.fixedHost;
      }
    }
    fs.writeFileSync(this.file(id), JSON.stringify(e));
  }
  all() {
    return fs.readdirSync(this.dir).filter(f => f.endsWith('.json')).map(f => {
      const id = f.slice(0, -5); const e = this.get(id); return e ? Object.assign({ id }, e) : null;
    }).filter(Boolean);
  }
}

/** 本机优先对外宣告的地址：先真实局域网 IPv4（排除虚拟/VPN/APIPA/Fake-IP），再附 Tailscale 100.x */
function localAddrs(ifaces = os.networkInterfaces()) {
  const lan = lanNets(ifaces).map(n => n.address).filter(ip => isPrivate(ip));
  const ts = [];
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
      if (isTailscaleIp(a.address) && !ts.includes(a.address)) ts.push(a.address);
    }
  }
  return [...new Set([...lan, ...ts])];
}

/** 每个真实局域网网卡对应的 { bindIp, bcastIp }：按网卡绑定发送，防止 Windows 把广播误路由到 Radmin VPN */
function broadcastTargets(ifaces = os.networkInterfaces()) {
  const targets = [];
  const seen = new Set();
  for (const n of lanNets(ifaces)) {
    const bcastIp = broadcastOf(n.address, n.mask);
    const key = n.address + '->' + bcastIp;
    if (!seen.has(key)) { seen.add(key); targets.push({ bindIp: n.address, bcastIp }); }
  }
  return targets;
}

/** 按 Happy Eyeballs 优先级排序候选拨号地址：同网段 LAN > 同私有家族 > Tailscale > 其他私有地址 > 显式固定主机地址 */
function rankDialAddrs(addrs, nets = lanNets(), opts = {}) {
  const items = [];
  const seen = new Set();
  for (const raw of addrs || []) {
    const ip = String(raw || '').trim();
    if (!ip || isLoopback(ip) || isApipa(ip) || isFakeIp(ip) || seen.has(ip)) continue;
    let tier;
    if (isIPv4(ip)) {
      if (sameLan(ip, nets)) tier = 0;
      else if (samePrivateFamily(ip, nets)) tier = 1;
      else if (isTailscaleIp(ip)) tier = 2;
      else if (isPrivate(ip)) tier = 3;
      else if (opts && opts.allowPublic) tier = 4;
      else continue;
    } else if (opts && opts.allowPublic && /^[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}$/.test(ip)) {
      tier = 4;
    } else {
      continue;
    }
    seen.add(ip);
    items.push({ ip, tier });
  }
  const fixedHost = opts && opts.fixedHost ? String(opts.fixedHost).trim() : '';
  if (fixedHost && !seen.has(fixedHost) && !isLoopback(fixedHost)) {
    seen.add(fixedHost);
    items.push({ ip: fixedHost, tier: 4, isHost: true });
  }
  items.sort((a, b) => a.tier - b.tier);
  return items;
}

/**
 * 双向同时建连碰撞与直连升级的确定性裁决（参考 Syncthing Direct Upgrade）：
 *  - forceReplace：始终接受新链路；
 *  - 新旧链路 via 不同：
 *    - 高优先级（如 LAN / USB）可随时无感升级顶替低优先级（Tailscale / Host）；
 *    - 反之（低优先级降级，如 Tailscale/Host 试图覆盖活跃 LAN）：
 *      * 绝不允许我方主动发起的低优先级拨号（newWeDialed=true）顶掉已有活跃高优先级链路（防 30s 定时 announce 在 LAN↔Tailscale 之间乒乓互踢）；
 *      * 若由对端主动发起（例如手机离开 Wi-Fi 切到 5G 经 Tailscale 反拨），在 15 秒冷却期后允许接管，15 秒内拒绝降级。
 *  - 同一 via 且旧链路已建立 >= 3 秒（可能半开失效后的重连）：始终接受新链路；
 *  - 若 3 秒内在同一 via 上发生双方同时互连：主机模式优先保留“非主机侧发起”，否则确定性保留「deviceId 较小方」发起的链路。
 */
function shouldKeepNewLink({ myId, peerId, prev, newVia, newWeDialed, forceReplace = false, now = Date.now(), myRole = 'standalone', peerRole = 'standalone' }) {
  if (!prev || prev.closed || forceReplace) return true;
  const age = now - (prev.establishedAt || 0);
  if (prev.via !== newVia) {
    const oldP = VIA_PRIORITY[prev.via] || 15;
    const newP = VIA_PRIORITY[newVia] || 15;
    if (newP < oldP) {
      if (newWeDialed) return false;
      if (age < 15000) return false;
    }
    return true;
  }
  if (age >= 3000) return true;
  if (peerRole === 'host' && myRole !== 'host') return !!newWeDialed;
  if (myRole === 'host' && peerRole !== 'host') return !newWeDialed;
  const preferWeDialed = String(myId) < String(peerId);
  return !!newWeDialed === preferWeDialed;
}

/** 读一行明文（identity）；多读到的字节塞回 socket，留给 TLS */
function readLineRaw(sock, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const t = setTimeout(() => done(new Error('等 identity 超时')), timeoutMs);
    let settled = false;
    const onData = d => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf(10);
      if (i >= 0) {
        const line = buf.slice(0, i).toString('utf8');
        const rest = buf.slice(i + 1);
        done(null, line, rest);
      } else if (buf.length > 65536) {
        done(new Error('identity 太长'));
      }
    };
    const onEnd = () => done(new Error('对方没发 identity 就断了'));
    function done(err, line, rest) {
      if (settled) return;
      settled = true;
      clearTimeout(t); sock.removeListener('data', onData); sock.removeListener('end', onEnd); sock.removeListener('error', onEnd);
      sock.pause();
      if (!err && rest && rest.length) sock.unshift(rest);
      err ? reject(err) : resolve(line);
    }
    sock.on('data', onData); sock.on('end', onEnd); sock.on('error', onEnd);
  });
}

class StarLink extends EventEmitter {
  constructor({ identity, trustDir, incoming, outgoing, disableMdns = false, enableLanScan = true, fixedPort = 0, nodeRole = 'standalone', fixedHost = '', hostTargets = [] }) {
    super();
    this.me = identity;
    this.trust = new TrustStore(trustDir);
    this.inCaps = incoming; this.outCaps = outgoing;
    this.devices = new Map();
    this.unicast = new Set();
    this.connecting = new Set();
    this.dialing = new Set();
    this.tcpPort = 0;
    this.fixedPort = Number(fixedPort) || 0;
    this.nodeRole = String(nodeRole || 'standalone');
    this.fixedHost = String(fixedHost || '').trim();
    this.hostTargets = Array.isArray(hostTargets) ? hostTargets.slice() : [];
    this.disableMdns = !!disableMdns;
    this.enableLanScan = enableLanScan !== false;
    this.announceCount = 0;
    this.startedAt = 0;
    this.mdns = null;
    this.lanScanStats = { scanning: false, lastArpAt: 0, lastFullAt: 0, arpHits: 0, subnetHits: 0 };
    for (const e of this.trust.all()) this.devices.set(e.id, this.newDev(e.id, { name: e.name, type: e.type, pair: 'paired', role: e.role || 'standalone', fixedHost: e.fixedHost || null }));
  }

  log(m) { this.emit('log', m); }
  newDev(id, o) {
    return Object.assign({ id, name: id, type: 'phone', role: 'standalone', fixedHost: null, address: null, via: null, viaSerial: null, hubId: null, protocolVersion: 0, incoming: [], outgoing: [], pair: 'none',
      pairTimestamp: 0, link: null, certDer: null }, o || {});
  }
  dev(id) { return this.devices.get(id); }
  connected(d) { return !!(d && d.link && !d.link.closed); }
  supports(d, type) { return !!(d && d.incoming.includes(type)); }

  identityPacket() {
    return packet('kdeconnect.identity', { deviceId: this.me.deviceId, deviceName: this.me.name, deviceType: this.me.type,
      protocolVersion: PROTOCOL_VERSION, incomingCapabilities: this.inCaps, outgoingCapabilities: this.outCaps, tcpPort: this.tcpPort });
  }
  tlsOpts() { return { key: this.me.keyPem, cert: this.me.certPem, rejectUnauthorized: false, minVersion: 'TLSv1.2' }; }

  // ---------- 启动 ----------
  async start() {
    const ports = [];
    if (this.fixedPort > 0 && this.fixedPort <= 65535) ports.push(this.fixedPort);
    for (let p = MIN_TCP; p <= MAX_TCP; p++) {
      if (p === 1760 || ports.includes(p)) continue;   // 1760 为群星中台点名端口
      ports.push(p);
    }
    for (const p of ports) {
      if (this.server) break;
      const srv = net.createServer(s => this.incoming(s).catch(e => { this.log('来自 ' + s.remoteAddress + ' 的连接失败：' + e.message); s.destroy(); }));
      const ok = await new Promise(r => { srv.once('error', () => r(false)); srv.listen(p, () => r(true)); });
      if (ok) { this.server = srv; this.tcpPort = p; }
    }
    if (!this.server) throw new Error('1716–1764 的 TCP 端口都被占了');
    this.log('TCP 监听 ' + this.tcpPort);
    try {
      const u = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      await new Promise((res, rej) => { u.once('error', rej); u.bind(UDP_PORT, () => { u.removeListener('error', rej); res(); }); });
      u.setBroadcast(true);
      u.on('message', (msg, rinfo) => this.onUdp(msg, rinfo));
      u.on('error', e => this.log('UDP 出错：' + e.message));
      this.udp = u;
      this.log('UDP 1716 监听中');
    } catch (e) { this.log('UDP 1716 被占，只靠主动广播被发现：' + e.message); }
    this.startedAt = Date.now();
    if (!this.disableMdns) {
      this.mdns = new MdnsDiscovery({
        id: this.me.deviceId,
        name: this.me.name,
        type: this.me.type,
        getPort: () => this.tcpPort
      });
      this.mdns.on('log', m => this.log(m));
      this.mdns.on('peer', p => this.onMdnsPeer(p));
      await this.mdns.start();
    }
    this.announce(true);
    this.timer = setInterval(() => this.announce(false), 30000);
  }

  stop() {
    clearInterval(this.timer);
    try { this.mdns && this.mdns.stop(); } catch (e) {}
    try { this.server && this.server.close(); } catch (e) {}
    try { this.udp && this.udp.close(); } catch (e) {}
    for (const d of this.devices.values()) if (d.link) d.link.close();
  }

  /** mDNS 发现同网段群星设备：小 ID 立刻直连，大 ID 稍等 800ms 若仍未连上则反向主动直连（避免单向防火墙死锁） */
  onMdnsPeer(peer) {
    if (!peer || !validId(peer.id) || peer.id === this.me.deviceId || !isIPv4(peer.ip)) return;
    if (this.connected(this.devices.get(peer.id))) return;
    const dial = () => {
      if (this.connected(this.devices.get(peer.id)) || this.dialing.has('m:' + peer.id)) return;
      this.dialing.add('m:' + peer.id);
      this.log(`mDNS 发现 ${peer.name}（${peer.ip}:${peer.port}），主动直连`);
      this.connectTo(peer.ip, peer.port || MIN_TCP, null, { via: 'lan' })
        .catch(() => {})
        .finally(() => this.dialing.delete('m:' + peer.id));
    };
    if (this.me.deviceId < peer.id) dial();
    else setTimeout(dial, 800);
  }

  hasOfflinePaired() {
    return this.trust.all().some(e => !this.connected(this.devices.get(e.id)));
  }

  /** 已在线设备的全部已知 IP（当前连接 IP + 信任库中该设备的全部 LAN/Tailscale IP），避免定时扫描/单播去重复拨打已在线设备的另一张网卡 */
  connectedPeerIps({ allowUpgradeFromHost = false } = {}) {
    const ips = new Set();
    for (const d of this.devices.values()) {
      if (!this.connected(d)) continue;
      if (d.address) ips.add(d.address);
      if (allowUpgradeFromHost && d.via === 'host') continue;
      const tr = this.trust.get(d.id);
      if (tr && Array.isArray(tr.addrs)) {
        for (const a of tr.addrs) if (a) ips.add(a);
      }
      if (tr && tr.fixedHost) ips.add(tr.fixedHost);
    }
    return ips;
  }

  /** Happy Eyeballs 并发竞速拨号：高优先级（同网段 LAN）先起跑，低优先级延迟 120ms 并发补位，任一成功立即止步 */
  async raceDialDevice(devId, addrs, port, meta = null, opts = {}) {
    const curDev = this.devices.get(devId);
    const upgradeOnly = !!(opts && opts.upgradeOnly);
    if (!devId || this.dialing.has(devId)) return false;
    if (this.connected(curDev) && !upgradeOnly) return false;
    const ranked = rankDialAddrs(addrs, lanNets(), opts);
    if (!ranked.length) return false;
    this.dialing.add(devId);
    const p = port > 0 ? port : UDP_PORT;
    try {
      const top = ranked.slice(0, 6);
      const topTier = top[0].tier;
      let won = false;
      const tasks = top.map((item) => (async () => {
        if (item.tier > topTier) {
          await new Promise(r => setTimeout(r, 120 * Math.min(item.tier - topTier, 3)));
        }
        const live = this.devices.get(devId);
        if (won) return false;
        if (!upgradeOnly && this.connected(live)) return false;
        if (upgradeOnly && this.connected(live) && live.via !== 'host') return false;
        const m = item.isHost ? Object.assign({}, meta || {}, { via: 'host' }) : meta;
        const ok = await this.connectTo(item.ip, p, null, m);
        if (ok) won = true;
        return ok;
      })());
      await Promise.all(tasks);
      return won || this.connected(this.devices.get(devId));
    } finally {
      this.dialing.delete(devId);
    }
  }

  /**
   * 防路由器禁广播兜底（借鉴 LocalSend 子网扫描）：
   *   阶段 1：先并发探活本机 ARP 邻接表里同网段主机的 1716 端口（< 300ms，极轻）；
   *   阶段 2：若仍有已配对设备离线且允许全网段快扫，对小型 /24 局域网做有界并发（48 路、600ms 超时）1716 快扫。
   */
  async scanLanFallback({ full = false, force = false } = {}) {
    if (!this.enableLanScan || this.lanScanStats.scanning || !this.hasOfflinePaired()) return [];
    const nets = lanNets();
    if (!nets.length) return [];
    const now = Date.now();
    if (!force && !full && now - this.lanScanStats.lastArpAt < 20000) return [];
    this.lanScanStats.scanning = true;
    const selfIps = new Set(nets.map(n => n.address));
    const connectedIps = this.connectedPeerIps({ allowUpgradeFromHost: true });
    const found = [];

    const probeBatch = async (ips, concurrency, timeoutMs) => {
      const open = [];
      let idx = 0;
      const worker = async () => {
        while (idx < ips.length) {
          if (!this.hasOfflinePaired()) return;
          const ip = ips[idx++];
          if (selfIps.has(ip) || connectedIps.has(ip)) continue;
          const r = await tcpProbe(ip, UDP_PORT, timeoutMs);
          if (r.ok) open.push(ip);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, ips.length) }, worker));
      return open;
    };

    try {
      // 阶段 1：ARP 邻接表快速探测
      this.lanScanStats.lastArpAt = now;
      const arp = await arpTable().catch(() => ({}));
      const arpIps = Object.keys(arp).filter(ip => sameLan(ip, nets) && !selfIps.has(ip) && !connectedIps.has(ip));
      const arpSet = new Set(arpIps);
      if (arpIps.length) {
        const openArp = await probeBatch(arpIps, 24, 550);
        this.lanScanStats.arpHits = openArp.length;
        for (const ip of openArp) {
          found.push(ip);
          this.unicast.add(ip);
          await this.connectTo(ip, UDP_PORT, null, { via: 'lan' }).catch(() => {});
          connectedIps.add(ip);
        }
      }

      // 阶段 2：若仍有离线已配对设备，且达到全网快扫条件，则对 /24 剩余主机并发快扫
      const canFull = full || (now - this.lanScanStats.lastFullAt >= 60000);
      if (this.hasOfflinePaired() && canFull) {
        this.lanScanStats.lastFullAt = Date.now();
        const rest = [];
        for (const n of nets) {
          for (const ip of subnetHosts(n, 254)) {
            if (!selfIps.has(ip) && !connectedIps.has(ip) && !arpSet.has(ip)) rest.push(ip);
          }
        }
        if (rest.length) {
          const openSub = await probeBatch(rest, 48, 600);
          this.lanScanStats.subnetHits = openSub.length;
          for (const ip of openSub) {
            found.push(ip);
            this.unicast.add(ip);
            await this.connectTo(ip, UDP_PORT, null, { via: 'lan' }).catch(() => {});
          }
        }
      }
      if (found.length) this.log(`局域网 1716 兜底快扫命中 ${found.length} 台：${found.join('、')}`);
      return found;
    } finally {
      this.lanScanStats.scanning = false;
    }
  }

  // ---------- 发现 ----------
  announce(broadcast) {
    const tick = this.announceCount++;
    const data = ser(this.identityPacket());
    const connectedIps = this.connectedPeerIps();
    const uni = new Set(this.unicast);
    // 允许大 ID 在短暂宽限期后主动反拨，避免“小 ID 撞大 ID 单向防火墙”死锁
    const allowReverseDial = tick >= 1 || (Date.now() - this.startedAt > 5000);

    for (const e of this.trust.all()) {
      const d = this.devices.get(e.id);
      const isHostPeer = e.role === 'host' || !!e.fixedHost;
      if (this.connected(d)) {
        // Syncthing 式直连升级：若当前走常驻主机连接，后台仍尝试局域网直连升级
        if (d.via === 'host' && (e.addrs || []).length && e.tcpPort > 0) {
          this.raceDialDevice(e.id, e.addrs, e.tcpPort, null, { upgradeOnly: true }).catch(() => {});
        }
        continue;
      }
      for (const a of e.addrs || []) uni.add(a);
      // 主机模式核心规则：对端是常驻主机时，无条件由客户端主动出站拨号（打破 deviceId 大小限制，穿透 NAT）
      const shouldDial = isHostPeer || (e.tcpPort > 0 && (this.me.deviceId < e.id || allowReverseDial));
      if (shouldDial && (e.tcpPort > 0 || e.fixedHost)) {
        this.raceDialDevice(e.id, e.addrs || [], e.tcpPort || UDP_PORT, null, { fixedHost: e.fixedHost || '' }).catch(() => {});
      }
    }

    // 显式配置的常驻主机固定端点（支持 IP 或域名 + 固定端口，首次尚未配对也能直连发现并完成配对）
    for (const ht of this.hostTargets || []) {
      if (!ht || !ht.host) continue;
      const hpPort = Number(ht.port) || UDP_PORT;
      const alreadyOnHost = [...this.devices.values()].some(d => this.connected(d) && (d.address === ht.host || d.fixedHost === ht.host || d.role === 'host'));
      const dKey = 'host:' + ht.host + ':' + hpPort;
      if (alreadyOnHost || this.dialing.has(dKey)) continue;
      this.dialing.add(dKey);
      this.connectTo(ht.host, hpPort, null, { via: 'host' }).catch(() => {}).finally(() => this.dialing.delete(dKey));
    }

    const unicastTargets = [...uni].filter(h => isIPv4(h) && !connectedIps.has(h));
    // 热点发起方 / 同网段新 IP 往往收不到 UDP 广播：对 unicast 里的未连接地址也主动 TCP 拨 1716
    const hasOffline = this.hasOfflinePaired();
    if (hasOffline) {
      for (const h of this.unicast) {
        if (!isIPv4(h) || connectedIps.has(h) || this.dialing.has('u:' + h)) continue;
        this.dialing.add('u:' + h);
        this.connectTo(h, UDP_PORT, null).catch(() => {}).finally(() => this.dialing.delete('u:' + h));
      }
    }

    // 1. 按真实物理网卡逐张绑定发 UDP 1716 定向广播（避免 Windows 错走 VPN 网卡）
    if (broadcast) {
      const bTargets = broadcastTargets();
      for (const { bindIp, bcastIp } of bTargets) {
        const s = dgram.createSocket('udp4');
        s.on('error', () => { try { s.close(); } catch (e) {} });
        s.bind(0, bindIp, () => {
          try { s.setBroadcast(true); } catch (e) {}
          s.send(data, UDP_PORT, bcastIp, () => { try { s.close(); } catch (e) {} });
        });
      }
      if (this.mdns && this.mdns.running) {
        this.mdns.announce();
        this.mdns.query();
      }
    }

    // 2. 单播 UDP 1716（历史地址 / Tailscale / 热点网关）
    if (unicastTargets.length) {
      const s = dgram.createSocket('udp4');
      s.on('error', () => { try { s.close(); } catch (e) {} });
      s.bind(() => {
        let n = unicastTargets.length;
        for (const t of unicastTargets) s.send(data, UDP_PORT, t, () => { if (--n === 0) try { s.close(); } catch (e) {} });
      });
    }

    // 3. 若仍有已配对设备离线：异步触发 ARP + /24 局域网 1716 兜底快扫（防路由器隔离广播）
    if (hasOffline && this.enableLanScan) {
      const delayMs = broadcast ? 1200 : 0;
      setTimeout(() => {
        if (this.hasOfflinePaired()) this.scanLanFallback({ full: !!broadcast }).catch(() => {});
      }, delayMs);
    }
  }

  replyUdp(ip) {
    this.replied = this.replied || new Map();
    if (Date.now() - (this.replied.get(ip) || 0) < 5000) return;
    this.replied.set(ip, Date.now());
    const s = dgram.createSocket('udp4');
    const data = ser(this.identityPacket());
    s.send(data, UDP_PORT, ip, () => s.close());
  }

  onUdp(msg, rinfo) {
    let p; try { p = JSON.parse(msg.toString('utf8')); } catch (e) { return; }
    if (!p || p.type !== 'kdeconnect.identity' || !p.body) return;
    const id = p.body.deviceId;
    if (!validId(id) || id === this.me.deviceId || id.startsWith('starryhub')) return;
    if (this.connected(this.devices.get(id))) return;
    // 对方也是群星：先回单播让小 ID 连我们；若 1.5 秒内小 ID 仍未连进来（例如我方防火墙拦入站），主动反拨破死锁
    if ((p.body.incomingCapabilities || []).includes(PRESENCE) && this.me.deviceId > id) {
      this.replyUdp(rinfo.address);
      const port = p.body.tcpPort || MIN_TCP;
      setTimeout(() => {
        if (this.connected(this.devices.get(id)) || this.dialing.has(id)) return;
        this.dialing.add(id);
        this.connectTo(rinfo.address, port, p).finally(() => this.dialing.delete(id));
      }, 1500);
      return;
    }
    if (this.dialing.has(id)) return;
    this.dialing.add(id);
    this.connectTo(rinfo.address, p.body.tcpPort || MIN_TCP, p).finally(() => this.dialing.delete(id));
  }

  // ---------- 建连 ----------
  /** 我方主动连 → 发明文 identity → TLS 服务端；meta 可带 { via, serial, hubId, forceReplace, onClose } */
  async connectTo(ip, port, udpIdentity, meta) {
    const key = ip + ':' + port;
    if (this.connecting.has(key)) return false;
    this.connecting.add(key);
    let raw;
    try {
      raw = await new Promise((res, rej) => {
        const s = net.connect({ host: ip, port, timeout: 3500 }, () => { s.setTimeout(0); res(s); });
        s.once('error', rej); s.once('timeout', () => { s.destroy(); rej(new Error('连接超时')); });
      });
      raw.setNoDelay(true); raw.setKeepAlive(true, 30000);
      raw.write(ser(this.identityPacket()));
      const s = new tls.TLSSocket(raw, Object.assign({ isServer: true, requestCert: true }, this.tlsOpts()));
      await new Promise((res, rej) => { s.once('secure', res); s.once('error', rej); setTimeout(() => rej(new Error('TLS 握手超时')), 15000); });
      await this.established(s, udpIdentity, ip, true, meta);
      return true;
    } catch (e) {
      this.log('连接 ' + key + (meta && meta.via ? '（' + (VIA_LABEL[meta.via] || meta.via) + '）' : '') + ' 失败：' + e.message);
      try { raw && raw.destroy(); } catch (x) {}
      return false;
    } finally { this.connecting.delete(key); }
  }

  /** 对方连过来 → 读明文 identity → 我方当 TLS 客户端 */
  async incoming(raw) {
    const ip = String(raw.remoteAddress || '').replace(/^::ffff:/, '');
    raw.setNoDelay(true); raw.setKeepAlive(true, 30000);
    const line = await readLineRaw(raw, 10000);
    const idp = JSON.parse(line);
    if (idp.type !== 'kdeconnect.identity') throw new Error('第一个包不是 identity');
    const id = idp.body && idp.body.deviceId;
    if (!validId(id) || id === this.me.deviceId) throw new Error('deviceId 不合法');
    const s = tls.connect(Object.assign({ socket: raw }, this.tlsOpts()));
    await new Promise((res, rej) => { s.once('secureConnect', res); s.once('error', rej); setTimeout(() => rej(new Error('TLS 握手超时')), 15000); });
    raw.resume();
    await this.established(s, idp, ip, false, null);
  }

  async established(s, plain, ip, weDialed, meta) {
    const peer = s.getPeerCertificate(true);
    if (!peer || !peer.raw) throw new Error('对方没给证书');
    const certDer = peer.raw;
    const reader = this.lineReader(s);
    let idp = plain;
    const peerVersion = plain ? (+plain.body.protocolVersion || 7) : PROTOCOL_VERSION;
    if (Math.min(peerVersion, PROTOCOL_VERSION) >= 8) {
      s.write(ser(this.identityPacket()));
      const line = await reader.next(15000);
      const sec = JSON.parse(line);
      if (sec.type !== 'kdeconnect.identity') throw new Error('TLS 后第一个包不是 identity');
      if (plain && (plain.body.deviceId !== sec.body.deviceId || +plain.body.protocolVersion !== +sec.body.protocolVersion))
        throw new Error('握手中途 deviceId / 版本变了');
      idp = sec;
    } else if (!plain) throw new Error('对方是旧协议（v7），主动连时拿不到它的 identity');
    const b = idp.body, id = b.deviceId;
    if (this.trust.has(id) && !this.trust.certMatches(id, certDer)) { s.destroy(); throw new Error((b.deviceName || id) + ' 的证书和配对时不一样，拒绝（要重新配对）'); }
    let d = this.devices.get(id);
    if (!d) { d = this.newDev(id); this.devices.set(id, d); }
    const via = classifyAddr(ip, meta);
    const serial = (meta && meta.serial) || null;
    const prev = d.link;
    const onClose = meta && meta.onClose;
    const tr = this.trust.get(id);
    const peerRole = (tr && tr.role) || d.role || 'standalone';
    // 双向并发建连碰撞裁决：避免两台设备同时互连时互相把对方的获胜链路关掉，并保护高优先级局域网不被低优先级降级
    if (!shouldKeepNewLink({ myId: this.me.deviceId, peerId: id, prev, newVia: via, newWeDialed: weDialed, forceReplace: !!(meta && meta.forceReplace), myRole: this.nodeRole, peerRole })) {
      try { s.destroy(); } catch (e) {}
      if (onClose) try { onClose(); } catch (e) {}
      return;
    }
    Object.assign(d, { name: b.deviceName || id, type: b.deviceType || 'phone', protocolVersion: +b.protocolVersion || 7,
      incoming: b.incomingCapabilities || [], outgoing: b.outgoingCapabilities || [], address: ip, via, viaSerial: serial, certDer });
    if (meta && meta.hubId) d.hubId = meta.hubId;
    d.pair = this.trust.has(id) ? 'paired' : (d.pair === 'paired' ? 'none' : d.pair);
    // 新链路顶替旧链路：总是关掉旧链路释放旧 socket/隧道，避免半开僵尸连接堆积
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; if (onClose) try { onClose(); } catch (e) {} };
    const link = { sock: s, closed: false, via, serial, weDialed: !!weDialed, establishedAt: Date.now(), close() { if (this.closed) return; this.closed = true; cleanup(); try { s.destroy(); } catch (e) {} } };
    d.link = link;
    if (prev && prev !== link) prev.close();
    const viaTxt = VIA_LABEL[via] || via;
    this.log('已连上 ' + d.name + '（' + viaTxt + ' · ' + (serial || ip) + '，v' + d.protocolVersion + '，' + (weDialed ? '我方发起' : '对方发起') + '，' + (d.pair === 'paired' ? '已配对' : '未配对') + '）');
    this.emit('changed');
    if (d.pair === 'paired') this.afterPaired(d);
    reader.onLine = line => {
      if (!line.trim()) return;
      let p; try { p = JSON.parse(line); } catch (e) { return this.log('坏包：' + e.message); }
      this.handle(d, p);
    };
    reader.onClose = () => {
      link.closed = true;
      cleanup();
      if (d.link === link) { d.link = null; d.via = null; d.viaSerial = null; this.log(d.name + ' 链路关闭'); this.emit('changed'); }
    };
    reader.flush();
  }

  /** 把 TLS 流切成一行一行：next() 取一行（握手阶段用），之后 onLine 回调 */
  lineReader(s) {
    let buf = '', waiters = [], closed = false;
    const r = {
      onLine: null, onClose: null, pending: [],
      next(ms) { return new Promise((res, rej) => { if (r.pending.length) return res(r.pending.shift()); if (closed) return rej(new Error('断开了')); const t = setTimeout(() => rej(new Error('等 identity 超时')), ms); waiters.push(l => { clearTimeout(t); res(l); }); }); },
      flush() { while (r.pending.length && r.onLine) r.onLine(r.pending.shift()); },
    };
    s.setEncoding('utf8');
    s.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (waiters.length) waiters.shift()(line);
        else if (r.onLine) r.onLine(line);
        else r.pending.push(line);
      }
    });
    const end = () => { if (closed) return; closed = true; if (r.onClose) r.onClose(); };
    s.on('close', end); s.on('error', end);
    return r;
  }

  send(d, p) {
    if (!this.connected(d)) return false;
    try { d.link.sock.write(ser(p)); return true; } catch (e) { this.log('发送失败：' + e.message); d.link.close(); return false; }
  }

  // ---------- 配对 + 分发 ----------
  handle(d, p) {
    if (p.type === 'kdeconnect.pair') return this.handlePair(d, p);
    if (p.type === 'kdeconnect.identity') return;
    if (d.pair !== 'paired') return this.log('未配对的 ' + d.name + ' 发来 ' + p.type + '，忽略');
    if (p.type === PRESENCE) {
      const b = p.body || {};
      if (b.role) d.role = String(b.role);
      if (b.fixedHost) d.fixedHost = String(b.fixedHost).trim();
      return this.trust.remember(d.id, b.addrs || [], +b.tcpPort || 0, { role: b.role, fixedHost: b.fixedHost });
    }
    if (p.type === PEERS) {
      const peers = Array.isArray(p.body && p.body.peers) ? p.body.peers : [];
      for (const pe of peers) {
        if (!pe || !pe.id || pe.id === this.me.deviceId) continue;
        if (this.trust.has(pe.id) && Array.isArray(pe.addrs) && pe.addrs.length) {
          this.trust.remember(pe.id, pe.addrs, +pe.tcpPort || 0, { role: pe.role, fixedHost: pe.fixedHost });
          for (const a of pe.addrs) if (isIPv4(a) && isPrivate(a)) this.unicast.add(a);
          const pd = this.devices.get(pe.id);
          if (!this.connected(pd) || pd.via === 'host') {
            this.raceDialDevice(pe.id, pe.addrs, +pe.tcpPort || UDP_PORT, null, { upgradeOnly: this.connected(pd) }).catch(() => {});
          }
        }
      }
      this.emit('peers', d, peers);
      return;
    }
    this.emit('packet', d, p);
  }

  handlePair(d, p) {
    const want = !!(p.body && (p.body.pair === true || p.body.pair === 'true'));
    if (want) {
      if (d.pair === 'us') return this.finishPair(d);
      if (d.pair === 'paired') return this.send(d, packet('kdeconnect.pair', { pair: true }));
      d.pairTimestamp = +(p.body.timestamp) || Math.floor(Date.now() / 1000);
      if (d.protocolVersion >= 8 && p.body.timestamp && Math.abs(Date.now() / 1000 - d.pairTimestamp) > 1800) {
        this.log(d.name + ' 的配对请求时间差太大，拒绝');
        return this.send(d, packet('kdeconnect.pair', { pair: false }));
      }
      d.pair = 'peer';
      this.emit('changed');
      this.emit('pairRequest', d, this.verifyKey(d), p.body);
    } else {
      if (d.pair === 'paired') this.log(d.name + ' 解除了配对'); else if (d.pair === 'us') this.log(d.name + ' 拒绝了配对');
      this.trust.untrust(d.id); d.pair = 'none'; this.emit('changed');
    }
  }

  verifyKey(d) { return d.certDer ? verificationKey(this.me.certDer, d.certDer, d.pairTimestamp, Math.min(d.protocolVersion, PROTOCOL_VERSION)) : ''; }

  requestPair(id, extra) {
    const d = this.devices.get(id);
    if (!this.connected(d)) throw new Error('设备不在线');
    d.pairTimestamp = Math.floor(Date.now() / 1000);
    d.pair = 'us';
    this.send(d, packet('kdeconnect.pair', Object.assign({ pair: true, timestamp: d.pairTimestamp }, extra || {})));
    this.log('已向 ' + d.name + ' 发配对请求，验证码 ' + this.verifyKey(d));
    this.emit('changed');
    setTimeout(() => { if (d.pair === 'us') { d.pair = 'none'; this.log('配对超时'); this.emit('changed'); } }, 30000);
    return this.verifyKey(d);
  }
  acceptPair(id) { const d = this.devices.get(id); if (!d || d.pair !== 'peer') throw new Error('没有待确认的配对请求'); this.send(d, packet('kdeconnect.pair', { pair: true })); this.finishPair(d); }
  unpair(id) { const d = this.devices.get(id); if (!d) return; this.send(d, packet('kdeconnect.pair', { pair: false })); this.trust.untrust(id); d.pair = 'none'; this.emit('changed'); }
  finishPair(d) {
    this.trust.trust(d.id, d.name, d.type, d.certDer);
    d.pair = 'paired';
    this.log('已和 ' + d.name + ' 配对');
    this.emit('changed');
    this.afterPaired(d);
  }
  afterPaired(d) {
    this.trust.remember(d.id, d.address ? [d.address] : [], 0);
    if (this.supports(d, PRESENCE)) {
      const body = { addrs: localAddrs(), tcpPort: this.tcpPort, role: this.nodeRole };
      if (this.fixedHost) body.fixedHost = this.fixedHost;
      this.send(d, packet(PRESENCE, body));
    }
    this.emit('paired', d);
  }

  // ---------- 文件（payload） ----------
  /** 发文件：在 1739–1764 开临时 TLS 服务端，包里写端口，等对方来拉 */
  async sendPayload(d, p, stream, size, onProgress) {
    let srv = null;
    for (let port = MIN_PAY; port <= MAX_PAY && !srv; port++) {
      if (port === this.tcpPort || port === 1760) continue;
      const s = net.createServer();
      if (await new Promise(r => { s.once('error', () => r(false)); s.listen(port, () => r(true)); })) srv = s;
    }
    if (!srv) throw new Error('1739–1764 端口都被占了');
    p.payloadSize = size;
    const srvPort = srv.address().port;
    p.payloadTransferInfo = { port: srvPort };
    const adbSer = d.link && d.link.serial && (d.link.via === 'usb' || d.link.via === 'wadb') ? d.link.serial : null;
    if (adbSer && this.adbTunnel) await this.adbTunnel.reverse(adbSer, srvPort).catch(() => {});
    try {
      const raw = await new Promise((res, rej) => {
        const t = setTimeout(() => rej(new Error('60 秒内对方没来拉文件')), 60000);
        srv.once('connection', c => { clearTimeout(t); res(c); });
        if (!this.send(d, p)) { clearTimeout(t); rej(new Error('包没发出去')); }
      });
      const s = new tls.TLSSocket(raw, Object.assign({ isServer: true, requestCert: true }, this.tlsOpts()));
      await new Promise((res, rej) => { s.once('secure', res); s.once('error', rej); });
      const pc = s.getPeerCertificate(true);
      if (!pc || !pc.raw || !d.certDer || !pc.raw.equals(d.certDer)) { s.destroy(); throw new Error('传文件时对方证书不对'); }
      let done = 0;
      await new Promise((res, rej) => {
        stream.on('data', c => { done += c.length; if (onProgress) onProgress(done, size); });
        stream.on('error', rej);
        stream.pipe(s);
        s.on('finish', res); s.on('error', rej);
      });
      s.end();
      return done;
    } finally {
      srv.close();
      if (adbSer && this.adbTunnel) this.adbTunnel.removeReverse(adbSer, srvPort).catch(() => {});
    }
  }

  /** 收文件：连对方给的端口当 TLS 客户端，读 payloadSize 字节写进 out；支持多候选地址（优先同局域网，自动回退 Tailscale / 控制连接 IP） */
  async receivePayload(d, p, out, onProgress, opts) {
    opts = opts || {};
    const port = p.payloadTransferInfo && +p.payloadTransferInfo.port;
    const total = +p.payloadSize;
    const adbSer = d.link && d.link.serial && (d.link.via === 'usb' || d.link.via === 'wadb') ? d.link.serial : null;
    let fwdPort = 0;
    const targets = [];
    if (adbSer && this.adbTunnel) {
      fwdPort = await this.adbTunnel.forward(adbSer, port);
      targets.push({ host: '127.0.0.1', port: fwdPort, timeoutMs: 6000 });
    } else {
      const seen = new Set();
      const extra = Array.isArray(opts.extraHosts) ? opts.extraHosts : [];
      const lanFirst = [];
      const rest = [];
      const addHost = (h, allowLoopback) => {
        const ip = String(h || '').trim().replace(/^::ffff:/, '');
        if (!ip || (!allowLoopback && (ip === '127.0.0.1' || ip === '::1')) || seen.has(ip)) return;
        seen.add(ip);
        if (!isTailscaleIp(ip) && /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) lanFirst.push(ip);
        else rest.push(ip);
      };
      addHost(d.address, true);
      for (const h of extra) addHost(h, false);
      for (const ip of lanFirst) targets.push({ host: ip, port, timeoutMs: opts.lanTimeoutMs || 2500 });
      for (const ip of rest) targets.push({ host: ip, port, timeoutMs: opts.connectTimeoutMs || 6000 });
    }
    const dialOne = (host, targetPort, ms) => new Promise((res, rej) => {
      let settled = false;
      const s = net.connect({ host, port: targetPort });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        s.destroy();
        rej(new Error(`连接 ${host}:${targetPort} 超时(${ms}ms)`));
      }, ms);
      s.once('connect', () => { if (settled) return; settled = true; clearTimeout(timer); res(s); });
      s.once('error', e => { if (settled) return; settled = true; clearTimeout(timer); rej(e); });
    });
    try {
      let raw = null, lastErr = null;
      for (const t of targets) {
        try { raw = await dialOne(t.host, t.port, t.timeoutMs); break; }
        catch (e) { lastErr = e; }
      }
      if (!raw) {
        try { if (out && typeof out.destroy === 'function') out.destroy(); } catch (e) {}
        throw lastErr || new Error('连不上对方传文件端口');
      }
      const s = tls.connect(Object.assign({ socket: raw }, this.tlsOpts()));
      await new Promise((res, rej) => { s.once('secureConnect', res); s.once('error', rej); });
      const pc = s.getPeerCertificate(true);
      if (!pc || !pc.raw || !d.certDer || !pc.raw.equals(d.certDer)) { s.destroy(); throw new Error('传文件时对方证书不对'); }
      let done = 0;
      await new Promise((res, rej) => {
        s.on('data', c => {
          if (total >= 0 && done + c.length > total) c = c.slice(0, total - done);
          done += c.length; out.write(c);
          if (onProgress) onProgress(done, total);
          if (total >= 0 && done >= total) { s.destroy(); res(); }
        });
        s.on('end', res); s.on('close', res); s.on('error', rej);
      });
      await new Promise(r => out.end(r));
      if (total >= 0 && done !== total) throw new Error('只收到 ' + done + '/' + total + ' 字节');
      return done;
    } finally {
      if (adbSer && fwdPort && this.adbTunnel) this.adbTunnel.removeForward(adbSer, fwdPort).catch(() => {});
    }
  }
}

module.exports = { StarLink, packet, localAddrs, broadcastTargets, rankDialAddrs, shouldKeepNewLink, PRESENCE, PEERS, VIA_LABEL, VIA_PRIORITY, classifyAddr, isTailscaleIp };
