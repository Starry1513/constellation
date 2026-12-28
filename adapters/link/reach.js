// 能力：reach（可达性 / 选路）。每台设备在 config.json 里有自己的 reach 通道列表，按顺序 = 优先级：
// 一般先内网，内网不通再走 Tailscale / ZeroTier / frp……哪个先通用哪个。离开家、换网络会自动切到下一条。
// 别的适配器（adb、投屏…）不再写死地址，而是问 hub.routes(设备) 拿"现在能用的路"。
const Adapter = require('../../lib/adapter');
const { lanNets, arpTable } = require('../../lib/probe');
const { scan: kdeScan } = require('../../lib/kdescan');
const beacon = require('../../lib/beacon');
const fs = require('fs');
const path = require('path');

const providers = {};
function provider(via) {
  if (!(via in providers)) {
    const f = path.join(__dirname, '..', '..', 'channels', via + '.js');
    providers[via] = fs.existsSync(f) && /^[\w-]+$/.test(via) ? require(f) : require('../../channels/host');
  }
  return providers[via];
}
const labelOf = (ch, p) => (p.labelFor ? p.labelFor(ch) : null) || ch.label || p.label || ch.via;

class ReachAdapter extends Adapter {
  constructor() { super('reach', ['reach']); this.res = {}; this.hints = {}; this.at = 0; this.busy = null; this.scanAt = 0; this.seen = {}; }

  async init(hub) {
    this.hub = hub;
    this.every = (hub.cfg.poll && hub.cfg.poll.reachEveryMs) || 15000;
    this.file = path.join(hub.root, 'data', 'learned.json');
    try { this.learned = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.learned = {}; }
    // 群星信标：设备主动广播"我在这"时直接收下（收不到也没关系，lanScan 每轮会主动问）
    this.beaconCfg = hub.cfg.beacon || {};
    this.beacons = {};
    try { beacon.listen(this.beaconCfg, x => this.onBeacon(x)); } catch (e) {}
  }

  // 信标里的 id 就是 config.json 里的设备 id（也可以在设备上写 "beacon": "别名"）
  onBeacon(x) {
    let d = this.hub.devices.find(d => d.id === x.id || d.beacon === x.id);
    if (!d) d = this.hub.discover('beacon:' + x.id, { name: x.name || x.id, type: 'phone', beacon: x.id, reach: [{ via: 'lan', host: 'auto' }] });
    if (d.self) return;
    this.hint(d.id, x.ip);
    this.seen[d.id + '@' + x.ip] = Date.now();
    this.beacons[d.id] = x;
  }

  // 别的适配器提供的线索：比如 adb 在 mDNS 里看到平板在 192.168.0.93
  hint(devId, ip) { if (ip) (this.hints[devId] = this.hints[devId] || new Set()).add(ip); }

  // 记住内网地址 + MAC。手机换了 IP（DHCP 重新分配）时，靠 MAC 在 ARP 表里重新找到它
  learn(devId, ip) {
    const l = this.learned[devId] = this.learned[devId] || {};
    const mac = this.arp && this.arp[ip];
    if (l.lan === ip && (!mac || l.mac === mac)) return;
    l.lan = ip; if (mac) l.mac = mac; l.at = new Date().toISOString();
    try { fs.writeFileSync(this.file, JSON.stringify(this.learned, null, 1)); } catch (e) {}
  }

  macs(d) { return [d.mac, this.learned[d.id] && this.learned[d.id].mac].filter(Boolean).map(m => String(m).toLowerCase().replace(/-/g, ':')); }

  liveLanCandidates(devId) {
    const c = [];
    const ep = this.hub.get(devId, 'tailscale', 'endpoint'); // Tailscale 直连时看到的对端真实地址
    if (ep) c.push(String(ep).replace(/:\d+$/, ''));
    const slAddr = this.hub.get(devId, 'starlink', 'address');
    if (slAddr && !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(slAddr) && slAddr !== '127.0.0.1') c.push(slAddr);
    for (const h of this.hints[devId] || []) c.push(h);
    return [...new Set(c)];
  }

  lanCandidates(devId) {
    const c = [...this.liveLanCandidates(devId)];
    const d = this.hub.device(devId), macs = d ? this.macs(d) : [];
    for (const [ip, mac] of Object.entries(this.arp || {})) if (macs.includes(mac)) c.push(ip);
    if (this.learned[devId] && this.learned[devId].lan) c.push(this.learned[devId].lan);
    return [...new Set(c)];
  }

  // 局域网点名（KDE Connect 协议）：谁开着 KDE Connect 就会报上名字和 IP。每分钟一次，有设备内网不通时 20 秒一次
  async lanScan(nets) {
    const missing = this.hub.devices.some(d => !d.self && (d.reach || []).some(c => c.via === 'lan') && !(this.res[d.id] && this.res[d.id].via === 'lan'));
    if (!nets.length || Date.now() - this.scanAt < (missing ? 20000 : 60000)) return;
    this.scanAt = Date.now();
    let list = [], bl = [];
    [list, bl] = await Promise.all([
      kdeScan(nets).catch(() => []),
      beacon.scan(nets, this.beaconCfg).catch(() => [])
    ]);
    for (const x of bl) this.onBeacon(x);
    for (const x of list) {
      const clean = String(x.name || '').toLowerCase().replace(/^群星[·\s]*/, '').trim();
      const base = this.hub.devices.filter(d => !d.discovered);
      let d = this.hub.devices.find(d => (this.learned[d.id] || {}).kdeId === x.id)
        || base.find(d => [].concat(d.kde || []).some(k => String(x.name).toLowerCase().includes(String(k).toLowerCase())))
        || base.find(d => { const dn = String(d.name || '').toLowerCase().trim(); return clean && dn && (dn === clean || dn.includes(clean) || clean.includes(dn)); })
        || base.find(d => (this.res[d.id] && this.res[d.id].host === x.ip) || (this.learned[d.id] && this.learned[d.id].lan === x.ip));
      if (d && d.self) continue;
      if (!d) d = this.hub.discover('kde:' + x.id, { name: x.name, type: x.type === 'tablet' ? 'pad' : x.type === 'desktop' || x.type === 'laptop' ? 'pc' : 'phone', kde: [x.name], reach: [{ via: 'lan', host: 'auto' }] });
      this.hint(d.id, x.ip);
      this.seen[d.id + '@' + x.ip] = Date.now();
      const l = this.learned[d.id] = this.learned[d.id] || {};
      if (l.kdeId !== x.id) { l.kdeId = x.id; try { fs.writeFileSync(this.file, JSON.stringify(this.learned, null, 1)); } catch (e) {} }
    }
    this.lastScan = [...list, ...bl.map(x => Object.assign({ via: 'beacon' }, x))];
  }

  async refreshAll() {
    try { this.arp = await arpTable(); } catch (e) { this.arp = {}; }
    await this.lanScan(lanNets());
    const ctx = { hub: this.hub, lanNets: lanNets(), lanCandidates: id => this.lanCandidates(id), liveLanCandidates: id => this.liveLanCandidates(id), learn: (id, ip) => this.learn(id, ip), seen: (id, ip) => Date.now() - (this.seen[id + '@' + ip] || 0) < 90000 };
    await Promise.all(this.hub.devices.filter(d => !d.self && (d.reach || []).length).map(async d => {
      const chans = await Promise.all(d.reach.map(async ch => {
        const p = provider(ch.via);
        let r;
        try { r = await p.probe(ch, d, ctx); } catch (e) { r = { ok: false, err: e.message }; }
        return Object.assign({ via: ch.via, label: labelOf(ch, p) }, r, r.label ? { label: r.label } : {});
      }));
      const best = chans.find(c => c.ok);
      const bestIp = chans.find(c => c.ok && c.host && c.via !== 'usb' && c.via !== 'wadb') || chans.find(c => c.ok && c.host);
      this.res[d.id] = Object.assign(
        { online: !!best, via: best ? best.via : null, label: best ? best.label : '都不通', host: bestIp ? bestIp.host : null, ms: best ? best.ms : null, relay: !!(best && best.relay) },
        { channels: chans, at: Date.now() },
        this.beacons[d.id] ? { beacon: { battery: this.beacons[d.id].battery, charging: this.beacons[d.id].charging, model: this.beacons[d.id].model, at: this.beacons[d.id].at } } : {});
    }));
    this.at = Date.now();
  }

  async probe() {
    // 第一轮等它跑完；之后在后台按间隔刷新，不拖慢整体轮询
    if (!this.at) await this.refreshAll();
    else if (!this.busy && Date.now() - this.at > this.every) this.busy = this.refreshAll().finally(() => { this.busy = null; });
    return Object.assign({ _note: { scanAt: this.scanAt || null, scan: (this.lastScan || []).map(x => (x.via === 'beacon' ? '信标 ' : 'KDE ') + x.name + ' @ ' + x.ip) } }, this.res);
  }

  // 这台设备现在能用的通道（按优先级）
  routes(devId) { const r = this.res[devId]; return r ? r.channels.filter(c => c.ok) : []; }

  actions() {
    return {
      refresh: async () => { await this.refreshAll(); return '已重新选路'; },
      test: async ({ device }) => {
        await this.refreshAll();
        const r = this.res[device];
        if (!r) throw new Error('这台设备没有配置通道');
        return r.channels.map(c => `${c.ok ? '✓' : '✗'} ${c.label}${c.host ? ' ' + c.host : ''}${c.ms != null ? ' ' + c.ms + 'ms' : ''}${c.err ? ' · ' + c.err : ''}`).join('\n');
      }
    };
  }
}
module.exports = ReachAdapter;
