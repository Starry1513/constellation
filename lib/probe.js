// 通用探测：ICMP ping、TCP 端口、本机所在的局域网网段。所有"通道"共用。
const net = require('net');
const os = require('os');
const { run } = require('./run');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';

// ping 一次。中文系统的 ping 输出是 GBK，这里只认 ASCII 部分：TTL= 和 =5ms / <1ms
async function icmp(host, timeoutMs = 1000) {
  // macOS 的 ping -W 单位是毫秒，Linux 是秒
  const args = WIN ? ['-n', '1', '-w', String(timeoutMs), host] : ['-c', '1', '-W', String(MAC ? timeoutMs : Math.ceil(timeoutMs / 1000)), host];
  const t0 = Date.now();
  const r = await run(WIN ? 'ping.exe' : 'ping', args, { timeoutMs: timeoutMs + 3000 });
  if (!/TTL=/i.test(r.out)) return { ok: false };
  const m = r.out.match(/[=<]\s*([\d.]+)\s*ms/i);
  return { ok: true, ms: m ? Math.max(1, Math.round(+m[1])) : Date.now() - t0 };
}

// 连一下 TCP 端口，连上就算通（不发任何数据）
function tcp(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const t0 = Date.now();
    const s = net.connect({ host, port: +port });
    const done = ok => { s.destroy(); resolve(ok ? { ok: true, ms: Math.max(1, Date.now() - t0) } : { ok: false }); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

// 先 ping，不回就挨个试端口（有的设备/路由不回 ping）
async function reachable(host, ports = []) {
  const p = await icmp(host);
  if (p.ok) return Object.assign(p, { by: 'ping' });
  for (const port of ports) {
    const t = await tcp(host, port);
    if (t.ok) return Object.assign(t, { by: 'tcp:' + port });
  }
  return { ok: false };
}

// 本机真正的局域网网段（排除 Tailscale 的 100.64/10、回环、虚拟网卡 169.254）
function lanNets() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address) || a.address.startsWith('169.254.')) continue;
      if (/tailscale|zerotier|easytier|wintun|vethernet|virtualbox|vmware/i.test(name)) continue;
      out.push({ name, address: a.address, mask: a.netmask });
    }
  }
  return out;
}
const toInt = ip => ip.split('.').reduce((n, x) => (n << 8) + (+x & 255), 0) >>> 0;
const isIPv4 = s => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(s || ''));
const isPrivate = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
// 这个地址是不是和本机在同一个局域网
function sameLan(ip, nets = lanNets()) {
  if (!isIPv4(ip)) return false;
  const v = toInt(ip);
  return nets.some(n => ((toInt(n.address) & toInt(n.mask)) >>> 0) === ((v & toInt(n.mask)) >>> 0));
}
// 同属一个私有地址段（如校园网/企业网多个 10.x.x.x/21 子网之间可直连，仅用于实时线索而非陈旧缓存）
const privFamily = ip => !isIPv4(ip) ? null : ip.startsWith('10.') ? '10' : ip.startsWith('192.168.') ? '192' : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? '172' : null;
function samePrivateFamily(ip, nets = lanNets()) {
  const f = privFamily(ip);
  return !!f && nets.some(n => privFamily(n.address) === f);
}

// 本机 ARP 表：{ ip: mac }（Windows `arp -a`，mac 统一成 aa:bb:cc:dd:ee:ff）
async function arpTable() {
  const r = await run(WIN ? 'arp.exe' : MAC ? '/usr/sbin/arp' : 'ip', WIN || MAC ? (MAC ? ['-an'] : ['-a']) : ['neigh'], { timeoutMs: 5000 });
  const t = {};
  // macOS：? (192.168.1.1) at a:b:c:d:e:f on en0 —— 每段可能只有一位，补齐
  if (MAC) for (const m of r.out.matchAll(/\((\d{1,3}(?:\.\d{1,3}){3})\) at ([0-9a-f]{1,2}(?::[0-9a-f]{1,2}){5})/gi)) {
    const mac = m[2].toLowerCase().split(':').map(x => x.padStart(2, '0')).join(':');
    if (mac !== 'ff:ff:ff:ff:ff:ff' && !mac.startsWith('01:00:5e')) t[m[1]] = mac;
  }
  for (const m of r.out.matchAll(/(\d{1,3}(?:\.\d{1,3}){3})\s+(?:dev \S+ lladdr )?([0-9a-f]{2}(?:[-:][0-9a-f]{2}){5})/gi)) {
    const mac = m[2].toLowerCase().replace(/-/g, ':');
    if (mac !== 'ff:ff:ff:ff:ff:ff' && !mac.startsWith('01:00:5e')) t[m[1]] = mac;
  }
  return t;
}

module.exports = { arpTable, icmp, tcp, reachable, lanNets, sameLan, samePrivateFamily, isPrivate, isIPv4 };
