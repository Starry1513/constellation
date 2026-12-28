// 无线 ADB 通道（同局域网 mDNS / :5555，或经 Tailscale 穿透 :5555）
module.exports = {
  label: '无线 ADB',
  async probe(ch, dev, ctx) {
    const adb = ctx.hub && ctx.hub.adapter('adb');
    const wifi = adb && adb.wifiFor ? adb.wifiFor(dev.id) : null;
    if (!wifi || ctx.hub.get(dev.id, 'adb', 'state') === 'stale') return { ok: false, err: '无线 ADB 未连上' };
    const via = adb.wifiVia && adb.wifiVia[dev.id];
    const relay = via === 'tailscale' && ctx.hub.get(dev.id, 'tailscale', 'path') === 'relay';
    const label = via === 'tailscale' ? '无线 ADB（穿透）' : '无线 ADB（局域网）';
    return { ok: true, serial: wifi, host: wifi.replace(/:\d+$/, ''), relay, label };
  }
};
