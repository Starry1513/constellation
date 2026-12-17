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

const PROTOCOL_VERSION = +(process.env.STARLINK_V || 8), UDP_PORT = 1716, MIN_TCP = 1716, MAX_TCP = 1764, MIN_PAY = 1739, MAX_PAY = 1764;
const PRESENCE = 'starry.presence';
const validId = id => typeof id === 'string' && /^[A-Za-z0-9_]{32,38}$/.test(id);
const isLoopback = ip => !ip || ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
const isTailscaleIp = ip => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));
const VIA_LABEL = { usb: '有线 ADB', wadb: '无线 ADB', lan: '同局域网', tailscale: 'Tailscale 内网穿透' };
function classifyAddr(ip, meta) {
  if (meta && meta.via) return meta.via;
  if (isTailscaleIp(ip)) return 'tailscale';
  if (isLoopback(ip)) return 'usb';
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
  remember(id, addrs, tcpPort) {
    const e = this.get(id); if (!e) return;
    const cur = [];
    for (const a of [...addrs, ...(e.addrs || [])]) if (a && !isLoopback(a) && !cur.includes(a)) cur.push(a);
    e.addrs = cur.slice(0, 6);
    if (tcpPort > 0) e.tcpPort = tcpPort;
    fs.writeFileSync(this.file(id), JSON.stringify(e));
  }
  all() {
    return fs.readdirSync(this.dir).filter(f => f.endsWith('.json')).map(f => {
      const id = f.slice(0, -5); const e = this.get(id); return e ? Object.assign({ id }, e) : null;
    }).filter(Boolean);
  }
}

function localAddrs() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || [])
    if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  return out;
}
function broadcastAddrs() {
  const toInt = ip => ip.split('.').reduce((n, x) => ((n << 8) + (+x & 255)) >>> 0, 0);
  const toIp = n => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
  const out = new Set();
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
    if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
    if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address)) continue;   // tailnet 不广播
    out.add(toIp((toInt(a.address) | (~toInt(a.netmask) >>> 0)) >>> 0));
  }
  if (!out.size) out.add('255.255.255.255');
  return [...out];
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
  constructor({ identity, trustDir, incoming, outgoing }) {
    super();
    this.me = identity;
    this.trust = new TrustStore(trustDir);
    this.inCaps = incoming; this.outCaps = outgoing;
    this.devices = new Map();
    this.unicast = new Set();
    this.connecting = new Set();
    this.dialing = new Set();
    this.tcpPort = 0;
    for (const e of this.trust.all()) this.devices.set(e.id, this.newDev(e.id, { name: e.name, type: e.type, pair: 'paired' }));
  }

  log(m) { this.emit('log', m); }
  newDev(id, o) {
    return Object.assign({ id, name: id, type: 'phone', address: null, via: null, viaSerial: null, hubId: null, protocolVersion: 0, incoming: [], outgoing: [], pair: 'none',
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
    for (let p = MIN_TCP; p <= MAX_TCP && !this.server; p++) {
      if (p === 1760) continue;   // 群星中台"点名"用的端口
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
    this.announce(true);
    this.timer = setInterval(() => this.announce(false), 30000);
  }

  stop() {
    clearInterval(this.timer);
    try { this.server && this.server.close(); } catch (e) {}
    try { this.udp && this.udp.close(); } catch (e) {}
    for (const d of this.devices.values()) if (d.link) d.link.close();
  }

  // ---------- 发现 ----------
  announce(broadcast) {
    const data = ser(this.identityPacket());
    const targets = new Set(broadcast ? broadcastAddrs() : []);
    const connectedIps = new Set([...this.devices.values()].filter(d => this.connected(d)).map(d => d.address));
    const uni = new Set(this.unicast);
    for (const e of this.trust.all()) {
      const d = this.devices.get(e.id);
      if (this.connected(d)) continue;
      for (const a of e.addrs || []) uni.add(a);
      // 对方也是群星：只让 deviceId 小的一方主动连，地址一个一个试
      if (e.tcpPort > 0 && this.me.deviceId < e.id && !this.dialing.has(e.id)) {
        this.dialing.add(e.id);
        (async () => {
          try { for (const a of e.addrs || []) { if (this.connected(this.devices.get(e.id))) break; if (await this.connectTo(a, e.tcpPort, null)) break; } }
          finally { this.dialing.delete(e.id); }
        })();
      }
    }
    for (const h of uni) if (!connectedIps.has(h)) targets.add(h);
    // 热点发起方 / 同网段新 IP 往往收不到 UDP 广播：对 unicast 里的未连接地址也主动 TCP 拨 1716
    const hasOfflinePaired = this.trust.all().some(e => !this.connected(this.devices.get(e.id)));
    if (hasOfflinePaired) {
      for (const h of this.unicast) {
        if (connectedIps.has(h) || this.dialing.has('u:' + h)) continue;
        this.dialing.add('u:' + h);
        this.connectTo(h, UDP_PORT, null).catch(() => {}).finally(() => this.dialing.delete('u:' + h));
      }
    }
    const s = dgram.createSocket('udp4');
    s.bind(() => {
      s.setBroadcast(true);
      let n = targets.size;
      if (!n) return s.close();
      for (const t of targets) s.send(data, UDP_PORT, t, () => { if (--n === 0) s.close(); });
    });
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
    // 对方也是群星：只让 deviceId 小的一方去连；我们大，就单播回一个 identity，让它来连我们
    if ((p.body.incomingCapabilities || []).includes(PRESENCE) && this.me.deviceId > id) return this.replyUdp(rinfo.address);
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
        const s = net.connect({ host: ip, port, timeout: 5000 }, () => { s.setTimeout(0); res(s); });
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
    Object.assign(d, { name: b.deviceName || id, type: b.deviceType || 'phone', protocolVersion: +b.protocolVersion || 7,
      incoming: b.incomingCapabilities || [], outgoing: b.outgoingCapabilities || [], address: ip, via, viaSerial: serial, certDer });
    if (meta && meta.hubId) d.hubId = meta.hubId;
    d.pair = this.trust.has(id) ? 'paired' : (d.pair === 'paired' ? 'none' : d.pair);
    // 新链路顶替旧链路：总是关掉旧链路释放旧 socket/隧道，避免半开僵尸连接堆积
    const onClose = meta && meta.onClose;
    let cleaned = false;
    const cleanup = () => { if (cleaned) return; cleaned = true; if (onClose) try { onClose(); } catch (e) {} };
    const link = { sock: s, closed: false, via, serial, close() { if (this.closed) return; this.closed = true; cleanup(); try { s.destroy(); } catch (e) {} } };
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
    if (p.type === PRESENCE) return this.trust.remember(d.id, (p.body && p.body.addrs) || [], +(p.body && p.body.tcpPort) || 0);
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
    if (this.supports(d, PRESENCE)) this.send(d, packet(PRESENCE, { addrs: localAddrs(), tcpPort: this.tcpPort }));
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

  /** 收文件：连对方给的端口当 TLS 客户端，读 payloadSize 字节写进 out */
  async receivePayload(d, p, out, onProgress) {
    const port = p.payloadTransferInfo && +p.payloadTransferInfo.port;
    const total = +p.payloadSize;
    const adbSer = d.link && d.link.serial && (d.link.via === 'usb' || d.link.via === 'wadb') ? d.link.serial : null;
    let host = d.address, targetPort = port, fwdPort = 0;
    if (adbSer && this.adbTunnel) {
      fwdPort = await this.adbTunnel.forward(adbSer, port);
      host = '127.0.0.1'; targetPort = fwdPort;
    }
    try {
      const raw = await new Promise((res, rej) => { const s = net.connect({ host, port: targetPort }, () => res(s)); s.once('error', rej); });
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

module.exports = { StarLink, packet, localAddrs, PRESENCE, VIA_LABEL, classifyAddr, isTailscaleIp };
