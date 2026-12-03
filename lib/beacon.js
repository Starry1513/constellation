// 群星信标（Starry Beacon）的电脑端：在局域网里问一声"谁在？"，装了信标 App 的设备会带签名回答"我在这"。
// 协议见 D:\android\starry_beacon\...\Beacon.java。用的是"电脑先发、设备原路回"，
// Windows 防火墙默认放行这种回包，所以不用给 node 开任何入站规则。
const dgram = require('dgram');
const crypto = require('crypto');

const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest('hex');
const sameSig = (a, b) => { try { return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); } catch (e) { return false; } };

function verify(p, secret, nonce) {
  if (!p || p.t !== 'starry.here' || !p.id || !p.sig) return false;
  if ((p.nonce || '') !== (nonce || '')) return false;
  if (!nonce && Math.abs(Date.now() - (+p.ts || 0)) > 120000) return false; // 主动广播没有 nonce，就靠时间戳防重放
  return sameSig(p.sig, hmac(secret, `starry|${p.id}|${p.ts}|${p.nonce || ''}`));
}

function broadcasts(nets) {
  const toInt = ip => ip.split('.').reduce((n, x) => (n << 8) + (+x & 255), 0) >>> 0;
  const toIp = n => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
  return [...new Set(['255.255.255.255', ...nets.map(n => toIp((toInt(n.address) | (~toInt(n.mask) >>> 0)) >>> 0))])];
}

const pick = (p, ip) => ({ id: p.id, name: p.name, model: p.model, brand: p.brand, ip, battery: p.battery, charging: p.charging, at: Date.now() });

// 问一圈，返回 [{ id, name, model, ip, battery, charging }]
function scan(nets, { secret, port = 47820, waitMs = 1500 } = {}) {
  return new Promise(resolve => {
    if (!secret) return resolve([]);
    const nonce = crypto.randomBytes(12).toString('hex');
    const found = new Map();
    const s = dgram.createSocket('udp4');
    s.on('error', () => {});
    s.on('message', (m, r) => {
      let p; try { p = JSON.parse(m.toString('utf8')); } catch (e) { return; }
      if (verify(p, secret, nonce)) found.set(p.id, pick(p, r.address));
    });
    s.bind(0, () => {
      try { s.setBroadcast(true); } catch (e) {}
      const pkt = Buffer.from(JSON.stringify({ t: 'starry.who', v: 1, nonce }));
      for (const b of broadcasts(nets)) s.send(pkt, port, b, () => {});
      setTimeout(() => { try { s.close(); } catch (e) {} resolve([...found.values()]); }, waitMs);
    });
  });
}

// 常驻监听设备每 30 秒一次的主动广播（电脑防火墙放行 UDP 47820 入站时才收得到；收不到也没关系，scan 兜底）
function listen({ secret, port = 47820 }, onHere) {
  if (!secret) return null;
  const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  s.on('error', () => { try { s.close(); } catch (e) {} });
  s.on('message', (m, r) => {
    let p; try { p = JSON.parse(m.toString('utf8')); } catch (e) { return; }
    if (verify(p, secret, '')) onHere(pick(p, r.address));
  });
  s.bind(port);
  return s;
}

module.exports = { scan, listen, verify, hmac };
