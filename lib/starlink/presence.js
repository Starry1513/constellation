// 端到端加密 WebDAV 设备地址簿（类 Syncthing discosrv / O+ 云端信令，零自建服务器）
//
// 设计原理：
//   - 每台设备仅在启动或局域网/Tailscale IP 变化时，向 WebDAV 写入一个约 200B 的加密文件：
//     群星/节点/<deviceId>.json.enc
//   - 加密方式：AES-256-GCM（前缀 "SP1" + 12B IV + 密文 + 16B AuthTag），密钥由 beacon.secret 派生；
//     云端只看到密文，绝不泄露明文 IP 或设备名。
//   - 拉取策略：仅当存在离线已配对设备时，按 peerId 精确 GET（无需 PROPFIND，兼容全部 WebDAV 服务），
//     忽略超过 TTL（默认 24 小时）的过期记录，拿到最新 LAN/Tailscale IP 后直接并发单播直连。
const crypto = require('crypto');
const { isIPv4, isApipa, isFakeIp } = require('../probe');

const MAGIC = Buffer.from('SP1', 'ascii');
const DEFAULT_TTL_MS = 24 * 3600 * 1000;
const PRESENCE_DIR = '群星/节点';

function deriveKey(secret) {
  const s = String(secret || '').trim();
  if (!s) throw new Error('缺少 beacon.secret，无法派生地址簿加密密钥');
  return crypto.scryptSync(s, 'starry-presence-v1', 32);
}

function encryptRecord(record, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(record), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, enc, cipher.getAuthTag()]);
}

function decryptRecord(buf, key) {
  if (!Buffer.isBuffer(buf) || buf.length < 3 + 12 + 16) throw new Error('密文长度不足');
  if (!buf.subarray(0, 3).equals(MAGIC)) throw new Error('地址簿格式头不匹配');
  const iv = buf.subarray(3, 15);
  const tag = buf.subarray(buf.length - 16);
  const enc = buf.subarray(15, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

function sanitizeAddrs(addrs) {
  const out = [];
  for (const a of Array.isArray(addrs) ? addrs : []) {
    const ip = String(a || '').trim();
    if (!isIPv4(ip) || ip.startsWith('127.') || isApipa(ip) || isFakeIp(ip)) continue;
    if (!out.includes(ip)) out.push(ip);
  }
  return out.slice(0, 8);
}

function recordPath(deviceId) {
  const safe = String(deviceId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe) throw new Error('无效 deviceId');
  return `${PRESENCE_DIR}/${safe}.json.enc`;
}

class PresenceBook {
  constructor({ webdav, root, getSecret, ttlMs = DEFAULT_TTL_MS, minPublishMs = 5 * 60 * 1000, minPullMs = 90 * 1000 }) {
    this.webdav = webdav;
    this.root = root;
    this.getSecret = getSecret;
    this.ttlMs = ttlMs;
    this.minPublishMs = minPublishMs;
    this.minPullMs = minPullMs;
    this.keyCache = null;
    this.keySecret = null;
    this.lastSig = '';
    this.lastPublishAt = 0;
    this.lastPullAt = 0;
    this.dirReady = false;
    this.status = { ok: null, msg: '未同步', publishedAt: 0, pulledAt: 0, found: 0 };
  }

  key() {
    const s = String(typeof this.getSecret === 'function' ? this.getSecret() : '').trim();
    if (!s) return null;
    if (this.keySecret !== s) {
      this.keyCache = deriveKey(s);
      this.keySecret = s;
    }
    return this.keyCache;
  }

  configured() {
    return !!(this.webdav && this.webdav.readCfg && this.webdav.readCfg(this.root) && this.key());
  }

  /** 发布本机最新局域网 + Tailscale 地址到加密 WebDAV（地址未变且在冷却期内自动跳过） */
  async publish({ id, name, type = 'desktop', tcpPort = 1716, addrs = [], force = false }) {
    if (!this.configured()) return { ok: false, skipped: true, reason: '未配置 WebDAV 或口令' };
    const cleanAddrs = sanitizeAddrs(addrs);
    if (!cleanAddrs.length) return { ok: false, skipped: true, reason: '无可用本机地址' };
    const sig = `${tcpPort}|${cleanAddrs.join(',')}`;
    const now = Date.now();
    if (!force && sig === this.lastSig && now - this.lastPublishAt < this.minPublishMs) {
      return { ok: true, skipped: true, addrs: cleanAddrs };
    }
    const key = this.key();
    if (!this.dirReady) {
      await this.webdav.ensureDirs(this.root, ['群星', PRESENCE_DIR]);
      this.dirReady = true;
    }
    const rec = { v: 1, id, name, type, tcpPort: Number(tcpPort) || 1716, addrs: cleanAddrs, ts: now };
    const body = encryptRecord(rec, key);
    const r = await this.webdav.dav(this.root, 'PUT', recordPath(id), body);
    if (r.status >= 300) throw new Error('WebDAV PUT ' + r.status);
    this.lastSig = sig;
    this.lastPublishAt = now;
    this.status = Object.assign({}, this.status, { ok: true, msg: '已发布本机地址', publishedAt: now });
    return { ok: true, addrs: cleanAddrs, ts: now };
  }

  /** 仅按离线已配对设备的 deviceId 精确拉取它们最新的加密地址记录 */
  async pullPeers(peerIds, { force = false, now = Date.now() } = {}) {
    if (!this.configured()) return [];
    const ids = [...new Set((peerIds || []).filter(Boolean))];
    if (!ids.length) return [];
    if (!force && now - this.lastPullAt < this.minPullMs) return [];
    this.lastPullAt = now;
    const key = this.key();
    const hits = [];
    await Promise.all(ids.map(async id => {
      try {
        const r = await this.webdav.dav(this.root, 'GET', recordPath(id));
        if (r.status !== 200 || !Buffer.isBuffer(r.body)) return;
        const rec = decryptRecord(r.body, key);
        if (!rec || rec.id !== id) return;
        if (!rec.ts || now - Number(rec.ts) > this.ttlMs) return;
        const addrs = sanitizeAddrs(rec.addrs);
        if (!addrs.length) return;
        hits.push({ id, name: rec.name || id, tcpPort: Number(rec.tcpPort) || 1716, addrs, ts: Number(rec.ts) });
      } catch (e) {}
    }));
    this.status = Object.assign({}, this.status, {
      ok: true,
      pulledAt: now,
      found: hits.length,
      msg: hits.length ? `从云端地址簿拉到 ${hits.length} 台设备最新 IP` : '云端地址簿已检查'
    });
    return hits;
  }
}

module.exports = {
  MAGIC,
  PRESENCE_DIR,
  deriveKey,
  encryptRecord,
  decryptRecord,
  sanitizeAddrs,
  recordPath,
  PresenceBook
};
