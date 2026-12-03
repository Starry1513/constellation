// 通用通道：任何"给个地址就能连"的组网 / 穿透软件都走这里 —— ZeroTier、EasyTier、frp、DDNS、公网 IP……
// 只需要 host；给了 port（或 ports）就探测端口，没给就 ping。
const { reachable, tcp } = require('../lib/probe');

const NAMES = { zerotier: 'ZeroTier', easytier: 'EasyTier', frp: 'frp 穿透', ddns: 'DDNS', wireguard: 'WireGuard', host: '自定义' };

module.exports = {
  label: '自定义',
  labelFor: ch => ch.label || NAMES[ch.via] || ch.via,
  async probe(ch) {
    if (!ch.host) return { ok: false, err: '没写 host' };
    const r = ch.port ? await tcp(ch.host, ch.port, 3000) : await reachable(ch.host, ch.ports || []);
    return r.ok ? { ok: true, host: ch.host, port: ch.port, ms: r.ms } : { ok: false, host: ch.host, err: '不通' };
  }
};
