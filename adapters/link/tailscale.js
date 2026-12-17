// 能力：tailnet（Tailscale 组网状态）。只管 Tailscale 自己；选路交给 adapters/reach.js。读本机 tailscale 的状态：谁在线、100.x 地址、直连还是走中继、延迟。
// 新设备一加入 tailnet 就会自动出现在群星里（"发现的设备"），不用改配置。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const http = require('http');

const norm = (s) => String(s || '').toLowerCase().replace(/\.$/, '');

class TailscaleAdapter extends Adapter {
  constructor() { super('tailscale', ['tailnet']); this.ping = {}; this.lastPingAt = 0; this.pinging = false; }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('tailscale');
    this.pingEveryMs = (hub.cfg.poll && hub.cfg.poll.pingEveryMs) || 30000;
  }

  match(node) {
    // 本机节点直接对应 config 里 self: true 的那台（主机名常常和 Tailscale 里的设备名对不上）
    if (node._self) { const me = this.hub.devices.find(d => d.self); if (me) return me; }
    const host = norm(node.HostName), dns = norm(node.DNSName).split('.')[0];
    return this.hub.devices.find(d => d.ts && [host, dns].includes(norm(d.ts)));
  }

  async probe() {
    const r = await run(this.exe, ['status', '--json'], { timeoutMs: 8000 });
    if (r.missing) return { _error: '找不到 tailscale.exe：' + this.exe };
    let st;
    try { st = JSON.parse(r.out.slice(r.out.indexOf('{'))); }
    catch (e) { return { _error: 'tailscale 没响应（服务卡住？）' + (r.timeout ? ' 超时' : '') }; }

    const res = { _note: { backend: st.BackendState, tailnet: st.CurrentTailnet && st.CurrentTailnet.Name } };
    const nodes = [Object.assign({ _self: true }, st.Self), ...Object.values(st.Peer || {})];
    const targets = [];
    for (const n of nodes) {
      if (!n || !n.HostName) continue;
      let d = this.match(n);
      if (!d) d = this.hub.discover('ts:' + norm(n.HostName), { name: n.HostName, type: guessType(n.OS), ts: n.HostName });
      const ip = (n.TailscaleIPs || []).find(x => x.includes('.')) || (n.TailscaleIPs || [])[0];
      const online = n._self ? st.BackendState === 'Running' : !!n.Online;
      const p = this.ping[ip];
      res[d.id] = {
        online, ip, os: n.OS, self: !!n._self,
        path: n._self ? 'self' : (n.CurAddr ? 'direct' : (n.Relay ? 'relay' : null)),
        relay: n.Relay || null,
        endpoint: n.CurAddr || null,
        lastSeen: online ? null : (n.LastSeen && !n.LastSeen.startsWith('0001') ? n.LastSeen : null),
        rx: n.RxBytes || 0, tx: n.TxBytes || 0,
        latencyMs: p ? p.ms : null, pingPath: p ? p.via : null, pingAt: p ? p.at : null
      };
      if (!n._self && online && ip) targets.push(ip);
    }
    // 延迟单独在后台测，不拖慢每轮探测
    if (!this.pinging && Date.now() - this.lastPingAt > this.pingEveryMs) this.pingAll(targets);
    return res;
  }

  async pingAll(ips) {
    this.pinging = true; this.lastPingAt = Date.now();
    try {
      await Promise.all(ips.map(async ip => {
        const r = await run(this.exe, ['ping', '--c', '1', '--timeout', '4s', ip], { timeoutMs: 8000 });
        const m = r.out.match(/via (\S+) in ([\d.]+)ms/);
        this.ping[ip] = m
          ? { ms: Math.round(+m[2]), via: m[1].startsWith('DERP') ? 'relay ' + m[1].replace(/^DERP\(|\)$/g, '') : 'direct', at: Date.now() }
          : { ms: null, via: 'timeout', at: Date.now() };
      }));
    } finally { this.pinging = false; }
  }

  actions() {
    return {
      ping: async ({ device }) => {
        const ip = this.hub.get(device, 'tailscale', 'ip');
        if (!ip) throw new Error('这台设备没有 Tailscale 地址');
        const r = await run(this.exe, ['ping', '--c', '3', '--timeout', '4s', ip], { timeoutMs: 20000 });
        return r.out.trim();
      },
      toggle: async ({ device, on }) => {
        const d = this.hub.device(device || '') || this.hub.devices.find(x => x.self);
        if (!d) throw new Error('找不到设备 ' + device);
        const curOn = !!this.hub.get(d.id, 'tailscale', 'online');
        const want = on != null ? !!on : !curOn;

        if (d.self) {
          const r = await run(this.exe, [want ? 'up' : 'down'], { timeoutMs: 15000 });
          if (r.missing) throw new Error('找不到 tailscale：' + this.exe);
          if (r.code && r.code !== 0) throw new Error((r.err || r.out || '执行失败').trim());
          if (this.hub.poll) this.hub.poll().catch(() => {});
          return want ? '已开启本机 Tailscale' : '已关闭本机 Tailscale';
        }

        if (d.type === 'pc' || d.agent) {
          const host = this.hub.get(d.id, 'reach', 'host') || this.hub.get(d.id, 'tailscale', 'ip');
          if (!host) throw new Error(d.name + ' 当前离线，无法远程切换 Tailscale');
          const port = ((this.hub.cfg || {}).http || {}).port || 8787;
          const secret = ((this.hub.cfg || {}).beacon || {}).secret || '';
          const payload = JSON.stringify({ adapter: 'tailscale', action: 'toggle', args: { on: want } });
          const res = await new Promise((resolve, reject) => {
            const req = http.request({
              hostname: host, port, path: '/api/action', method: 'POST', timeout: 15000,
              headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Starry': '1' },
                secret ? { Authorization: 'Bearer ' + secret } : {})
            }, r => {
              let body = ''; r.on('data', c => { body += c; });
              r.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('对端响应异常')); } });
            });
            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('请求超时')));
            req.write(payload); req.end();
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '远程切换失败');
          if (this.hub.poll) this.hub.poll().catch(() => {});
          return want ? '已让 ' + d.name + ' 开启 Tailscale' : '已让 ' + d.name + ' 关闭 Tailscale';
        }

        const adb = this.hub.adapter('adb');
        const serial = adb && adb.serialFor && adb.serialFor(d.id);
        if (!serial) throw new Error(d.name + ' 的 ADB 未连接，无法控制 Tailscale');
        const cmd = want
          ? 'B=$(command -v tailscale || ls /data/adb/tailscale/tailscale /data/adb/bin/tailscale 2>/dev/null | head -n1); ' +
            'if [ -n "$B" ]; then su -c "$B up" 2>&1; else am broadcast -a com.tailscale.ipn.CONNECT_VPN -p com.tailscale.ipn 2>&1; fi'
          : 'B=$(command -v tailscale || ls /data/adb/tailscale/tailscale /data/adb/bin/tailscale 2>/dev/null | head -n1); ' +
            'if [ -n "$B" ]; then su -c "$B down" 2>&1; else am broadcast -a com.tailscale.ipn.DISCONNECT_VPN -p com.tailscale.ipn 2>&1; fi';
        const r = await adb.adb(['-s', serial, 'shell', cmd], { timeoutMs: 15000 });
        if (r.code && r.code !== 0) throw new Error((r.err || r.out || '执行失败').trim());
        if (this.hub.poll) this.hub.poll().catch(() => {});
        return want ? '已让 ' + d.name + ' 开启 Tailscale' : '已让 ' + d.name + ' 关闭 Tailscale';
      }
    };
  }
}

function guessType(os) {
  os = String(os || '').toLowerCase();
  if (os === 'android') return 'phone';
  if (os === 'ios') return 'phone';
  if (os === 'windows' || os === 'macos' || os === 'linux') return 'pc';
  return 'other';
}

module.exports = TailscaleAdapter;
