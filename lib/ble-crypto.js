// 群星闪耀 BLE v2 加密广播协议（PSK + Encrypt-then-MAC，零第三方依赖，Node / Python / Android / Swift 字节级互通）
//
// 为什么不用 SSH / RSA / X25519：
//   - BLE 广播是单向无连接“发传单”，跑不动多轮握手；
//   - 标准 BLE 广播包总上限 31 字节（Flags 3B + Manufacturer Data 头 4B = 7B 开销），净空间仅 24 字节。
//
// 24 字节负载格式（Company ID = 0xFFFF）：
//   [0..1]   header     (2B: "S2" = 0x53, 0x32，同时作为 MAC 的关联认证头)
//   [2..9]   nonce      (8B: 每次轮换的随机 Nonce，防止被被动 BLE 嗅探器当作固定 MAC 追踪)
//   [10..17] ciphertext (8B: plaintext XOR HMAC-SHA256(encKey, nonce)[0..8])
//   [18..23] tag        (6B: HMAC-SHA256(macKey, header || nonce || ciphertext)[0..6])
//
// 8 字节明文格式：
//   [0..3]   IPv4 (4B 无符号大端，如 192.168.1.25)
//   [4..5]   TCP Port (2B uint16 大端，如 1716)
//   [6..7]   设备短标识 (2B，hex 4 字符，用于过滤自身广播与去重)
const crypto = require('crypto');
const os = require('os');

const COMPANY_ID = 0xFFFF;
const MAGIC_V2 = Buffer.from([0x53, 0x32]); // "S2"
const PACKET_LEN = 24;
const NONCE_LEN = 8;
const PLAIN_LEN = 8;
const TAG_LEN = 6;

function deriveKeys(secret) {
  const s = String(secret || '');
  if (!s) return null;
  const psk = crypto.createHash('sha256').update('starry-ble-v2:' + s, 'utf8').digest();
  const encKey = crypto.createHmac('sha256', psk).update('enc', 'utf8').digest();
  const macKey = crypto.createHmac('sha256', psk).update('mac', 'utf8').digest();
  return { psk, encKey, macKey };
}

function makeShortId(seed) {
  return crypto.createHash('sha256').update('starry:' + String(seed || ''), 'utf8').digest().subarray(0, 2);
}

function parseIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  const out = Buffer.alloc(4);
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n < 0 || n > 255) return null;
    out[i] = n;
  }
  if (out[0] === 0 && out[1] === 0 && out[2] === 0 && out[3] === 0) return null;
  return out;
}

function encodeV2(secret, { ip, port, id, nonce } = {}) {
  const keys = deriveKeys(secret);
  if (!keys) throw new Error('BLE v2 缺少共享密钥 secret');
  const ipBuf = parseIpv4(ip);
  if (!ipBuf) throw new Error('无效 IPv4：' + ip);
  const p = Number(port) | 0;
  if (p <= 0 || p > 65535) throw new Error('无效端口：' + port);

  let idBuf;
  if (Buffer.isBuffer(id)) {
    if (id.length < 2) throw new Error('设备短标识不足 2 字节');
    idBuf = id.subarray(0, 2);
  } else if (typeof id === 'string' && /^[0-9a-fA-F]{4,}$/.test(id)) {
    idBuf = Buffer.from(id.slice(0, 4), 'hex');
  } else {
    idBuf = makeShortId(id || 'default');
  }

  const nBuf = nonce ? Buffer.from(nonce) : crypto.randomBytes(NONCE_LEN);
  if (nBuf.length !== NONCE_LEN) throw new Error('Nonce 必须为 8 字节');

  const plain = Buffer.alloc(PLAIN_LEN);
  ipBuf.copy(plain, 0);
  plain.writeUInt16BE(p, 4);
  idBuf.copy(plain, 6);

  const keystream = crypto.createHmac('sha256', keys.encKey).update(nBuf).digest().subarray(0, PLAIN_LEN);
  const ct = Buffer.alloc(PLAIN_LEN);
  for (let i = 0; i < PLAIN_LEN; i++) ct[i] = plain[i] ^ keystream[i];

  const body = Buffer.concat([MAGIC_V2, nBuf, ct]);
  const tag = crypto.createHmac('sha256', keys.macKey).update(body).digest().subarray(0, TAG_LEN);
  return Buffer.concat([body, tag]);
}

function decodeV2(secret, data) {
  const keys = deriveKeys(secret);
  if (!keys || !data) return null;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length !== PACKET_LEN) return null;
  if (buf[0] !== MAGIC_V2[0] || buf[1] !== MAGIC_V2[1]) return null;

  const body = buf.subarray(0, 2 + NONCE_LEN + PLAIN_LEN);
  const tag = buf.subarray(2 + NONCE_LEN + PLAIN_LEN, PACKET_LEN);
  const expected = crypto.createHmac('sha256', keys.macKey).update(body).digest().subarray(0, TAG_LEN);
  if (!crypto.timingSafeEqual(tag, expected)) return null;

  const nonce = buf.subarray(2, 2 + NONCE_LEN);
  const ct = buf.subarray(2 + NONCE_LEN, 2 + NONCE_LEN + PLAIN_LEN);
  const keystream = crypto.createHmac('sha256', keys.encKey).update(nonce).digest().subarray(0, PLAIN_LEN);
  const plain = Buffer.alloc(PLAIN_LEN);
  for (let i = 0; i < PLAIN_LEN; i++) plain[i] = ct[i] ^ keystream[i];

  const ip = `${plain[0]}.${plain[1]}.${plain[2]}.${plain[3]}`;
  const port = plain.readUInt16BE(4);
  const id = plain.subarray(6, 8).toString('hex');
  if (port === 0 || ip === '0.0.0.0') return null;
  return { version: 2, ip, port, id };
}

function pickLanIp(addrs) {
  const list = addrs || (() => {
    const out = [];
    for (const ifs of Object.values(os.networkInterfaces())) {
      for (const a of ifs || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
    return out;
  })();
  // 优先私有局域网 IPv4（192.168 / 10 / 172.16-31），跳过 Tailscale 100.64-127 与链路本地 169.254
  const isPrivate = ip => /^192\.168\./.test(ip) || /^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
  const isSkip = ip => /^127\./.test(ip) || /^169\.254\./.test(ip) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
  return list.find(isPrivate) || list.find(ip => !isSkip(ip)) || list[0] || null;
}

module.exports = {
  COMPANY_ID,
  MAGIC_V2,
  PACKET_LEN,
  deriveKeys,
  makeShortId,
  encodeV2,
  decodeV2,
  pickLanIp,
};
