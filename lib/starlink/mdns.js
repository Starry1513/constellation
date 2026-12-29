// 零依赖轻量级 mDNS / DNS-SD（RFC 6762）发现模块：_starry._tcp.local
//
// 为什么在 UDP 1716 广播之外增加 mDNS（224.0.0.251:5353）：
//   1. Windows 防火墙在 Public（公用网络）下默认放行系统 mDNS (UDP-In 5353)，而普通端口 1716 常被拦截；
//   2. 许多企业/校园/家用路由器会隔离或丢弃传统 x.x.x.255 广播，却放行 224.0.0.251 链路本地组播（例如 adb mDNS）；
//   3. 标准 DNS-SD 记录（PTR + SRV + TXT + A）与 macOS Bonjour、Android NsdManager 天然兼容。
const dgram = require('dgram');
const EventEmitter = require('events');
const { lanNets, isIPv4 } = require('../probe');

const MDNS_ADDR = '224.0.0.251';
const MDNS_PORT = 5353;
const SERVICE = '_starry._tcp.local';

const TYPE_A = 1;
const TYPE_PTR = 12;
const TYPE_TXT = 16;
const TYPE_SRV = 33;
const CLASS_IN = 1;
const CLASS_FLUSH = 0x8001;

function encodeName(name) {
  const parts = String(name || '').replace(/\.$/, '').split('.').filter(Boolean);
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8');
    if (b.length > 63) throw new Error('DNS label too long: ' + p);
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

/** 解码 DNS 域名（支持 RFC 1035 指针压缩，防循环引用） */
function decodeName(buf, offset, depth = 0) {
  if (depth > 16 || offset < 0 || offset >= buf.length) return null;
  const labels = [];
  let pos = offset;
  let jumped = false;
  let nextPos = offset;
  while (pos < buf.length) {
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) nextPos = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) return null;
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) nextPos = pos + 2;
      const target = decodeName(buf, ptr, depth + 1);
      if (!target) return null;
      if (target.name) labels.push(target.name);
      jumped = true;
      break;
    }
    if (len > 63 || pos + 1 + len > buf.length) return null;
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString('utf8'));
    pos += 1 + len;
    if (!jumped) nextPos = pos;
  }
  return { name: labels.join('.'), nextOffset: nextPos };
}

function writeU16(n) { const b = Buffer.alloc(2); b.writeUInt16BE(n & 0xffff, 0); return b; }
function writeU32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }

function encodeRR(name, type, cls, ttl, rdata) {
  return Buffer.concat([encodeName(name), writeU16(type), writeU16(cls), writeU32(ttl), writeU16(rdata.length), rdata]);
}

function encodeTxt(kv) {
  const parts = [];
  for (const [k, v] of Object.entries(kv || {})) {
    const s = Buffer.from(`${k}=${v == null ? '' : String(v)}`, 'utf8');
    if (s.length > 255) continue;
    parts.push(Buffer.from([s.length]), s);
  }
  return parts.length ? Buffer.concat(parts) : Buffer.from([0]);
}

function decodeTxt(rdata) {
  const kv = {};
  let pos = 0;
  while (pos < rdata.length) {
    const len = rdata[pos++];
    if (len === 0 || pos + len > rdata.length) break;
    const s = rdata.subarray(pos, pos + len).toString('utf8');
    pos += len;
    const eq = s.indexOf('=');
    if (eq > 0) kv[s.slice(0, eq)] = s.slice(eq + 1);
  }
  return kv;
}

/** 构造 _starry._tcp.local PTR 查询包 */
function buildQueryPacket(service = SERVICE) {
  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(1, 4); // QDCOUNT = 1
  return Buffer.concat([hdr, encodeName(service), writeU16(TYPE_PTR), writeU16(CLASS_IN)]);
}

/** 构造 _starry._tcp.local 响应/宣告包（PTR + SRV + TXT + A） */
function buildAnnouncePacket({ id, name, port, ip, type = 'desktop', v = 8, ttl = 120, service = SERVICE }) {
  const cleanId = String(id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
  if (!cleanId || !port || !isIPv4(ip)) return null;
  const instance = `${cleanId}.${service}`;
  const host = `starry-${cleanId.slice(0, 12)}.local`;
  const ipBuf = Buffer.from(ip.split('.').map(x => Number(x) & 255));
  const srvRdata = Buffer.concat([writeU16(0), writeU16(0), writeU16(port), encodeName(host)]);
  const txtRdata = encodeTxt({ id: cleanId, name: String(name || cleanId).slice(0, 48), type, v, port });

  const hdr = Buffer.alloc(12);
  hdr.writeUInt16BE(0x8400, 2); // QR=1, AA=1
  hdr.writeUInt16BE(4, 6);      // ANCOUNT = 4

  return Buffer.concat([
    hdr,
    encodeRR(service, TYPE_PTR, CLASS_IN, ttl, encodeName(instance)),
    encodeRR(instance, TYPE_SRV, CLASS_FLUSH, ttl, srvRdata),
    encodeRR(instance, TYPE_TXT, CLASS_FLUSH, ttl, txtRdata),
    encodeRR(host, TYPE_A, CLASS_FLUSH, ttl, ipBuf)
  ]);
}

/** 解析收到的 mDNS 报文中与 _starry._tcp.local 相关的查询与对端宣告 */
function parseMdnsPacket(buf, service = SERVICE) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { isStarryQuery: false, peers: [] };
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let pos = 12;
  let isStarryQuery = false;
  const svcLower = service.toLowerCase();

  for (let i = 0; i < qd; i++) {
    const dec = decodeName(buf, pos);
    if (!dec || dec.nextOffset + 4 > buf.length) return { isStarryQuery, peers: [] };
    const qtype = buf.readUInt16BE(dec.nextOffset);
    pos = dec.nextOffset + 4;
    if (dec.name.toLowerCase() === svcLower && (qtype === TYPE_PTR || qtype === 255)) {
      isStarryQuery = true;
    }
  }

  const srvByInst = new Map();
  const txtByInst = new Map();
  const aByHost = new Map();
  const totalRR = an + ns + ar;

  for (let i = 0; i < totalRR && pos < buf.length; i++) {
    const dec = decodeName(buf, pos);
    if (!dec || dec.nextOffset + 10 > buf.length) break;
    const rrName = dec.name.toLowerCase();
    const type = buf.readUInt16BE(dec.nextOffset);
    const rdlen = buf.readUInt16BE(dec.nextOffset + 8);
    const rStart = dec.nextOffset + 10;
    const rEnd = rStart + rdlen;
    if (rEnd > buf.length) break;
    pos = rEnd;

    if (type === TYPE_SRV && rrName.endsWith('.' + svcLower) && rdlen >= 6) {
      const port = buf.readUInt16BE(rStart + 4);
      const target = decodeName(buf, rStart + 6);
      if (target && port > 0) srvByInst.set(rrName, { port, host: target.name.toLowerCase() });
    } else if (type === TYPE_TXT && rrName.endsWith('.' + svcLower)) {
      txtByInst.set(rrName, decodeTxt(buf.subarray(rStart, rEnd)));
    } else if (type === TYPE_A && rdlen === 4) {
      const ip = `${buf[rStart]}.${buf[rStart + 1]}.${buf[rStart + 2]}.${buf[rStart + 3]}`;
      aByHost.set(rrName, ip);
    }
  }

  const peers = [];
  const instKeys = new Set([...srvByInst.keys(), ...txtByInst.keys()]);
  for (const inst of instKeys) {
    const srv = srvByInst.get(inst);
    const txt = txtByInst.get(inst) || {};
    const id = txt.id || inst.slice(0, inst.length - svcLower.length - 1);
    const port = (srv && srv.port) || Number(txt.port) || 0;
    const ip = (srv && aByHost.get(srv.host)) || null;
    if (id && port > 0) {
      peers.push({ id, name: txt.name || id, type: txt.type || 'phone', v: Number(txt.v) || 8, port, ip });
    }
  }
  return { isStarryQuery, peers };
}

class MdnsDiscovery extends EventEmitter {
  constructor({ id, name, type = 'desktop', getPort, getNets = lanNets }) {
    super();
    this.id = id;
    this.name = name;
    this.type = type;
    this.getPort = getPort;
    this.getNets = getNets;
    this.sock = null;
    this.running = false;
    this.memberships = new Set();
    this.lastReplyAt = 0;
  }

  async start() {
    if (this.running) return true;
    try {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      await new Promise((res, rej) => {
        s.once('error', rej);
        s.bind(MDNS_PORT, () => { s.removeListener('error', rej); res(); });
      });
      s.on('error', e => this.emit('log', 'mDNS 出错：' + e.message));
      s.on('message', (msg, rinfo) => this.onMessage(msg, rinfo));
      try { s.setMulticastTTL(255); } catch (e) {}
      try { s.setMulticastLoopback(false); } catch (e) {}
      this.sock = s;
      this.running = true;
      this.syncMemberships();
      this.announce();
      this.query();
      this.emit('log', 'mDNS 5353（_starry._tcp.local）监听中');
      return true;
    } catch (e) {
      this.emit('log', 'mDNS 5353 启动跳过：' + e.message);
      return false;
    }
  }

  stop() {
    this.running = false;
    this.memberships.clear();
    try { this.sock && this.sock.close(); } catch (e) {}
    this.sock = null;
  }

  syncMemberships() {
    if (!this.sock) return [];
    const nets = this.getNets() || [];
    for (const n of nets) {
      if (this.memberships.has(n.address)) continue;
      try {
        this.sock.addMembership(MDNS_ADDR, n.address);
        this.memberships.add(n.address);
      } catch (e) {}
    }
    return nets;
  }

  sendOnNets(buildForNet) {
    if (!this.sock || !this.running) return;
    const nets = this.syncMemberships();
    for (const n of nets) {
      const pkt = buildForNet(n);
      if (!pkt) continue;
      try {
        this.sock.setMulticastInterface(n.address);
        this.sock.send(pkt, MDNS_PORT, MDNS_ADDR, () => {});
      } catch (e) {}
    }
  }

  announce() {
    const port = typeof this.getPort === 'function' ? this.getPort() : 1716;
    if (!port) return;
    this.sendOnNets(n => buildAnnouncePacket({ id: this.id, name: this.name, type: this.type, port, ip: n.address }));
  }

  query() {
    const q = buildQueryPacket();
    this.sendOnNets(() => q);
  }

  onMessage(msg, rinfo) {
    const parsed = parseMdnsPacket(msg);
    if (parsed.isStarryQuery && Date.now() - this.lastReplyAt > 1500) {
      this.lastReplyAt = Date.now();
      this.announce();
    }
    for (const peer of parsed.peers) {
      if (!peer.id || peer.id === this.id) continue;
      const ip = isIPv4(peer.ip) ? peer.ip : rinfo.address;
      if (!isIPv4(ip)) continue;
      this.emit('peer', Object.assign({}, peer, { ip }));
    }
  }
}

module.exports = {
  MDNS_ADDR,
  MDNS_PORT,
  SERVICE,
  encodeName,
  decodeName,
  buildQueryPacket,
  buildAnnouncePacket,
  parseMdnsPacket,
  MdnsDiscovery
};
