// 内网直连。host 写死 IP / 主机名，或者 "auto"：
// 从 Tailscale 看到的对端地址、adb 无线调试的 mDNS 广播里自动学，学到能通的记进 data/learned.json（Tailscale 关了也记得）。
const { reachable, sameLan, samePrivateFamily, isIPv4 } = require('../lib/probe');

module.exports = {
  label: '同局域网',
  async probe(ch, dev, ctx) {
    if (!ctx.lanNets.length) return { ok: false, err: '电脑现在没连局域网' };
    const auto = !ch.host || ch.host === 'auto';
    let hosts = auto ? ctx.lanCandidates(dev.id) : [ch.host];
    // 自动学到的地址优先限定同子网；来自实时线索（Tailscale 直连端点 / 星链实时地址 / 蓝牙）的同私有段地址（如校园网多 /21 子网）也允许尝试直连
    const live = auto && ctx.liveLanCandidates ? new Set(ctx.liveLanCandidates(dev.id)) : new Set();
    if (auto) hosts = hosts.filter(h => sameLan(h, ctx.lanNets) || (live.has(h) && samePrivateFamily(h, ctx.lanNets)));
    if (!hosts.length) return { ok: false, err: auto ? '不在同一个局域网' : '没写地址' };
    for (const h of hosts) {
      const r = await reachable(h, ch.ports || [1716]); // 1716 = KDE Connect，设备不回 ping 时用它判断
      if (r.ok) { if (isIPv4(h)) ctx.learn(dev.id, h); return { ok: true, host: h, ms: r.ms, by: r.by }; }
      // 不回 ping、端口也没开，但刚才 KDE 点名时它从这个地址报到过 → 也算通
      if (ctx.seen && ctx.seen(dev.id, h)) { ctx.learn(dev.id, h); return { ok: true, host: h, ms: null, by: 'kde' }; }
    }
    return { ok: false, host: hosts[0], err: '内网不通' };
  }
};
