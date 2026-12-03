// 群星链接（电脑端）· 身份：deviceId + 自签名证书（EC P-256，CN=deviceId，OU=KDE Connect，O=KDE）
// Node 只能解析证书不能生成，所以和安卓端一样手写 DER。
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function tlv(tag, buf) {
  const n = buf.length;
  let len;
  if (n < 0x80) len = Buffer.from([n]);
  else if (n < 0x100) len = Buffer.from([0x81, n]);
  else if (n < 0x10000) len = Buffer.from([0x82, n >> 8, n & 0xff]);
  else len = Buffer.from([0x83, n >> 16, (n >> 8) & 0xff, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, buf]);
}
const seq = (...p) => tlv(0x30, Buffer.concat(p));
const set = (...p) => tlv(0x31, Buffer.concat(p));
const utf8 = s => tlv(0x0c, Buffer.from(s, 'utf8'));
function oid(dotted) {
  const p = dotted.split('.').map(Number);
  const out = [p[0] * 40 + p[1]];
  for (let k = 2; k < p.length; k++) {
    let v = p[k];
    const tmp = [];
    do { tmp.unshift(v & 0x7f); v = Math.floor(v / 128); } while (v > 0);
    for (let j = 0; j < tmp.length; j++) out.push(tmp[j] | (j < tmp.length - 1 ? 0x80 : 0));
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(d) {
  const z = n => String(n).padStart(2, '0');
  const s = z(d.getUTCFullYear() % 100) + z(d.getUTCMonth() + 1) + z(d.getUTCDate()) + z(d.getUTCHours()) + z(d.getUTCMinutes()) + z(d.getUTCSeconds()) + 'Z';
  return tlv(0x17, Buffer.from(s, 'ascii'));
}

function selfSigned(cn, keyPair) {
  const sigAlg = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(set(seq(oid('2.5.4.10'), utf8('KDE'))), set(seq(oid('2.5.4.11'), utf8('KDE Connect'))), set(seq(oid('2.5.4.3'), utf8(cn))));
  const now = Date.now(), year = 365 * 24 * 3600 * 1000;
  const validity = seq(utcTime(new Date(now - year)), utcTime(new Date(now + 10 * year)));
  let serial = crypto.randomBytes(8); serial[0] &= 0x7f; if (serial[0] === 0) serial[0] = 1;
  const version = tlv(0xa0, tlv(0x02, Buffer.from([2])));
  const spki = keyPair.publicKey.export({ type: 'spki', format: 'der' });
  const tbs = seq(version, tlv(0x02, serial), sigAlg, name, validity, name, spki);
  const sig = crypto.sign('sha256', tbs, keyPair.privateKey);   // DER 编码的 ECDSA 签名
  return seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
}

const pem = (der, label) => `-----BEGIN ${label}-----\n${der.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;

/** 读或新建身份：{ deviceId, name, type, keyPem, certPem, certDer } */
function loadOrCreate(dir, defaultName, type) {
  fs.mkdirSync(dir, { recursive: true });
  const meta = path.join(dir, 'identity.json'), keyF = path.join(dir, 'key.pem'), certF = path.join(dir, 'cert.pem');
  if (fs.existsSync(meta) && fs.existsSync(keyF) && fs.existsSync(certF)) {
    const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const certPem = fs.readFileSync(certF, 'utf8');
    return { deviceId: m.deviceId, name: m.name || defaultName, type, keyPem: fs.readFileSync(keyF, 'utf8'), certPem,
      certDer: new crypto.X509Certificate(certPem).raw, dir };
  }
  const deviceId = crypto.randomUUID().replace(/-/g, '');
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = selfSigned(deviceId, kp);
  const keyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const certPem = pem(der, 'CERTIFICATE');
  fs.writeFileSync(keyF, keyPem);
  fs.writeFileSync(certF, certPem);
  fs.writeFileSync(meta, JSON.stringify({ deviceId, name: defaultName }));
  return { deviceId, name: defaultName, type, keyPem, certPem, certDer: der, dir };
}

function saveName(id) { fs.writeFileSync(path.join(id.dir, 'identity.json'), JSON.stringify({ deviceId: id.deviceId, name: id.name })); }

/** v8 验证码：两边公钥 DER 大的在前，SHA-256，再加配对时间戳（十进制字符串），取前 8 位十六进制大写 */
function verificationKey(myCertDer, theirCertDer, timestamp, protocolVersion) {
  try {
    let a = new crypto.X509Certificate(myCertDer).publicKey.export({ type: 'spki', format: 'der' });
    let b = new crypto.X509Certificate(theirCertDer).publicKey.export({ type: 'spki', format: 'der' });
    if (Buffer.compare(a, b) < 0) [a, b] = [b, a];
    const h = crypto.createHash('sha256').update(a).update(b);
    if (protocolVersion >= 8) h.update(String(timestamp));
    return h.digest('hex').slice(0, 8).toUpperCase();
  } catch (e) { return '????????'; }
}

module.exports = { loadOrCreate, saveName, verificationKey, pem };
