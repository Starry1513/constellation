// Tailscale。状态由 adapters/tailscale.js 读 `tailscale status` 得到，这里只是拿来用，不重复探测。
module.exports = {
  label: 'Tailscale',
  async probe(ch, dev, ctx) {
    const g = k => ctx.hub.get(dev.id, 'tailscale', k);
    const ip = g('ip');
    if (!ip) return { ok: false, err: '不在 tailnet 里' };
    if (!g('online')) return { ok: false, host: ip, err: 'Tailscale 离线' };
    const relay = g('path') === 'relay' || String(g('pingPath') || '').startsWith('relay');
    return { ok: true, host: ip, ms: g('latencyMs'), relay, label: relay ? 'Tailscale 中继' : 'Tailscale 直连' };
  }
};
