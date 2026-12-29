// 能力：tailnet（Tailscale 组网状态）。只管 Tailscale 自己；选路交给 adapters/reach.js。读本机 tailscale 的状态：谁在线、100.x 地址、直连还是走中继、延迟。
// 新设备一加入 tailnet 就会自动出现在群星里（"发现的设备"），不用改配置。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const http = require('http');
const os = require('os');

const MAC = process.platform === 'darwin';
const norm = (s) => String(s || '').toLowerCase().replace(/\.$/, '');
const isMacAppBinary = (exe) => MAC && /\.app\/Contents\/MacOS\//.test(String(exe || ''));
const isTsIp = (ip) => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));
function hasTailscaleIface() {
  try {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) {
        if ((a.family === 'IPv4' || a.family === 4) && isTsIp(a.address)) return true;
      }
    }
  } catch (e) {}
  return false;
}

class TailscaleAdapter extends Adapter {
  constructor() {
    super('tailscale', ['tailnet']);
    this.ping = {};
    this.lastPingAt = 0;
    this.pinging = false;
    this.lastProbeAt = 0;
    this.nextProbeAt = 0;
    this.failCount = 0;
    this.lastRes = null;
    this.lastHasTsIface = null;
  }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('tailscale');
    this.macAppBinary = isMacAppBinary(this.exe);
    this.minProbeMs = this.macAppBinary ? 15000 : 0;
    this.pingEveryMs = (hub.cfg.poll && hub.cfg.poll.pingEveryMs) || 30000;
  }

  invalidateCache() {
    this.lastProbeAt = 0;
    this.nextProbeAt = 0;
    this.failCount = 0;
  }

  /** 切换本机或远端设备的 Tailscale 后，打破缓存并在控制面同步窗口内补查（1.5s / 4s / 8s），状态对齐即停 */
  scheduleRefreshAfterToggle(devId, want) {
    this.invalidateCache();
    if (this.hub && this.hub.poll) this.hub.poll().catch(() => {});
    const delays = Array.isArray(this.toggleRefreshDelays) ? this.toggleRefreshDelays : [1500, 4000, 8000];
    for (const delay of delays) {
      const t = setTimeout(() => {
        if (!this.hub) return;
        const cur = !!(this.hub.get && this.hub.get(devId, 'tailscale', 'online'));
        if (cur === !!want) return;
        this.invalidateCache();
        if (this.hub.poll) this.hub.poll().catch(() => {});
      }, delay);
      if (t.unref) t.unref();
    }
  }

  runOpts(timeoutMs) {
    if (!this.macAppBinary) return { timeoutMs };
    // macOS Tailscale.app 通过 TERM / SHLVL 判断自己是 CLI 调用还是 Finder 启动 GUI；
    // 群星.app 作为菜单栏应用拉起 node 时没有这两个变量，必须补上，否则 Tailscale 会走 GUI 路径并报 CLIError error 3。
    return {
      timeoutMs,
      env: Object.assign({}, process.env, {
        TERM: process.env.TERM || 'xterm-256color',
        SHLVL: process.env.SHLVL || '1',
      }),
    };
  }

  async isMacAppRunning() {
    const r = await run('/usr/bin/pgrep', ['-x', 'Tailscale'], { timeoutMs: 2000 });
    if (!r.missing && r.code === 0 && Boolean(String(r.out || '').trim())) return true;
    const r2 = await run('/usr/bin/pgrep', ['-f', 'IPNExtension|Tailscale\\.app'], { timeoutMs: 2000 });
    return !r2.missing && r2.code === 0 && Boolean(String(r2.out || '').trim());
  }

  match(node) {
    // 本机节点直接对应 config 里 self: true 的那台（主机名常常和 Tailscale 里的设备名对不上）
    if (node._self) { const me = this.hub.devices.find(d => d.self); if (me) return me; }
    const host = norm(node.HostName), dns = norm(node.DNSName).split('.')[0];
    const ips = (node.TailscaleIPs || []).filter(Boolean);
    const epIp = node.CurAddr ? String(node.CurAddr).replace(/:\d+$/, '') : '';
    const namesOf = (d) => {
      const arr = [];
      if (d.ts) arr.push(...(Array.isArray(d.ts) ? d.ts : [d.ts]));
      for (const ch of (d.reach || [])) if (ch && ch.via === 'tailscale' && ch.name) arr.push(ch.name);
      return arr.map(norm).filter(Boolean);
    };
    const byConfiguredName = this.hub.devices.find(d => !d.self && !d.discovered && namesOf(d).some(n => n === host || n === dns));
    if (byConfiguredName) return byConfiguredName;
    // 兜底：若节点 IP 或直连 endpoint 的局域网 IP 与某台已配置设备的星链/reach 地址一致，直接归并到同一台设备
    if (ips.length || epIp) {
      const sl = this.hub.adapter && this.hub.adapter('starlink');
      const hubMap = (sl && sl.hubMap) || {};
      const bySl = this.hub.devices.find(d => {
        if (d.self || d.discovered) return false;
        const slAddr = this.hub.get(d.id, 'starlink', 'address');
        if (slAddr && (ips.includes(slAddr) || (epIp && slAddr === epIp))) return true;
        const reachHost = this.hub.get(d.id, 'reach', 'host');
        if (epIp && reachHost && reachHost === epIp) return true;
        const slDev = sl && sl.sl && sl.sl.devices && sl.sl.devices.get(hubMap[d.id]);
        return !!(slDev && slDev.address && (ips.includes(slDev.address) || (epIp && slDev.address === epIp)));
      });
      if (bySl) return bySl;
    }
    const byDiscovered = this.hub.devices.find(d => !d.self && d.discovered && namesOf(d).some(n => n === host || n === dns));
    if (byDiscovered) return byDiscovered;
    return null;
  }

  async probe() {
    const now = Date.now();
    // 零成本检测本机 100.64/10 网卡变化：Tailscale 刚打开或刚关闭时立即打破退避缓存，不再卡 1–5 分钟
    const ifaceUp = hasTailscaleIface();
    const cachedStopped = !!(this.lastRes && this.lastRes._note && this.lastRes._note.backend !== 'Running');
    if ((this.lastHasTsIface !== null && ifaceUp !== this.lastHasTsIface) || (ifaceUp && cachedStopped)) {
      this.invalidateCache();
    }
    this.lastHasTsIface = ifaceUp;

    if (this.lastRes && now < this.nextProbeAt) return this.lastRes;
    if (this.macAppBinary && this.lastRes && (now - this.lastProbeAt) < this.minProbeMs) return this.lastRes;

    // macOS 上直接执行 Tailscale.app/Contents/MacOS/Tailscale 会拉起 GUI 并反复注册/销毁状态栏图标。
    // 如果 100.64/10 隧道网卡未就绪且 Tailscale.app/IPNExtension 均未运行，才跳过冷启动；一旦隧道已在线，绝不误判为 Stopped。
    if (this.macAppBinary && !ifaceUp && !(await this.isMacAppRunning())) {
      this.failCount = Math.min(this.failCount + 1, 5);
      const backoff = Math.min(15000, 5000 * this.failCount);
      this.lastProbeAt = now;
      this.nextProbeAt = now + backoff;
      this.lastRes = { _note: { backend: 'Stopped', tailnet: null } };
      return this.lastRes;
    }

    const r = await run(this.exe, ['status', '--json'], this.runOpts(8000));
    this.lastProbeAt = Date.now();
    if (r.missing) {
      this.nextProbeAt = this.lastProbeAt + 300000;
      this.lastRes = { _error: '找不到 tailscale.exe：' + this.exe };
      return this.lastRes;
    }
    let st;
    try { st = JSON.parse(r.out.slice(r.out.indexOf('{'))); }
    catch (e) {
      this.failCount = Math.min(this.failCount + 1, 5);
      const backoff = Math.min(300000, 30000 * Math.pow(2, this.failCount - 1));
      this.nextProbeAt = this.lastProbeAt + backoff;
      this.lastRes = { _error: 'tailscale 没响应（服务卡住？）' + (r.timeout ? ' 超时' : '') };
      return this.lastRes;
    }

    this.failCount = 0;
    this.nextProbeAt = this.lastProbeAt + this.minProbeMs;
    const res = { _note: { backend: st.BackendState, tailnet: st.CurrentTailnet && st.CurrentTailnet.Name } };
    const nodes = [Object.assign({ _self: true }, st.Self), ...Object.values(st.Peer || {})];
    const targets = [];
    for (const n of nodes) {
      if (!n || !n.HostName) continue;
      if (!n._self && norm(n.HostName) === 'funnel-ingress-node') continue;
      let d = this.match(n);
      if (!d) d = this.hub.discover('ts:' + norm(n.HostName), { name: n.HostName, type: guessType(n.OS), ts: n.HostName });
      const ip = (n.TailscaleIPs || []).find(x => x.includes('.')) || (n.TailscaleIPs || [])[0];
      const online = n._self ? st.BackendState === 'Running' : !!n.Online;
      // 同一台设备可能存在旧的离线 Tailscale 注册项，绝不用离线项覆盖已在线项
      if (res[d.id] && res[d.id].online && !online) continue;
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
    // macOS GUI 二进制版不自动后台并发 pingAll，避免瞬间拉起多个 GUI 进程冲击状态栏
    if (!this.macAppBinary && !this.pinging && Date.now() - this.lastPingAt > this.pingEveryMs) this.pingAll(targets);
    this.lastRes = res;
    return res;
  }

  async pingAll(ips) {
    this.pinging = true; this.lastPingAt = Date.now();
    try {
      await Promise.all(ips.map(async ip => {
        const r = await run(this.exe, ['ping', '--c', '1', '--timeout', '4s', ip], this.runOpts(8000));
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
        const r = await run(this.exe, ['ping', '--c', '3', '--timeout', '4s', ip], this.runOpts(20000));
        return r.out.trim();
      },
      toggle: async ({ device, on }) => {
        const d = this.hub.device(device || '') || this.hub.devices.find(x => x.self);
        if (!d) throw new Error('找不到设备 ' + device);
        const curOn = !!this.hub.get(d.id, 'tailscale', 'online');
        const want = on != null ? !!on : !curOn;

        if (d.self) {
          if (this.macAppBinary && want && !(await this.isMacAppRunning())) {
            await run('/usr/bin/open', ['-gj', '-a', 'Tailscale'], { timeoutMs: 4000 }).catch(() => {});
            await new Promise(resolve => setTimeout(resolve, 1200));
          }
          const r = await run(this.exe, [want ? 'up' : 'down'], this.runOpts(15000));
          if (r.missing) throw new Error('找不到 tailscale：' + this.exe);
          if (r.code && r.code !== 0) throw new Error((r.err || r.out || '执行失败').trim());
          this.scheduleRefreshAfterToggle(d.id, want);
          return want ? '已开启本机 Tailscale' : '已关闭本机 Tailscale';
        }

        if (d.type === 'pc' || d.agent) {
          const host = this.hub.get(d.id, 'reach', 'host') || this.hub.get(d.id, 'starlink', 'address') || this.hub.get(d.id, 'tailscale', 'ip');
          if (!host) throw new Error(d.name + ' 当前离线，无法远程切换 Tailscale');
          const port = ((this.hub.cfg || {}).http || {}).port || 8787;
          const secret = ((this.hub.cfg || {}).beacon || {}).secret || '';
          const payload = JSON.stringify({ adapter: 'tailscale', action: 'toggle', args: { on: want } });
          const res = await new Promise((resolve, reject) => {
            const req = http.request({
              hostname: host, port, path: '/api/action', method: 'POST', timeout: 15000,
              headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Starry': '1' },
                secret ? { Authorization: 'Bearer ' + secret, Cookie: 'starry_key=' + encodeURIComponent(secret) } : {})
            }, r => {
              let body = ''; r.on('data', c => { body += c; });
              r.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('对端响应异常')); } });
            });
            req.on('error', reject);
            req.on('timeout', () => req.destroy(new Error('请求超时')));
            req.write(payload); req.end();
          });
          if (!res || !res.ok) throw new Error((res && res.error) || '远程切换失败');
          this.scheduleRefreshAfterToggle(d.id, want);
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
        this.scheduleRefreshAfterToggle(d.id, want);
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
