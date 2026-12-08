// 群星音乐「转发端」：一台中台当音乐主机（一般是 Windows），其它中台（Mac）把 /music 和 /api/music/* 原样转过去。
// 这样所有设备用的是同一份队列、歌单、曲库和文件管理——谁都能切歌、加歌、删歌，和只有一台中台时一样。
//
// config.json → music.master：
//   "local"（默认）        自己就是音乐主机
//   "auto"                 在已知的电脑里找开着音乐的中台（先 Tailscale，再局域网），找不到就用本机
//   "http://host:8787"     固定转给这台
// music.masterToken：走局域网时要带的口令（主机那边 data/marks_token.txt 的内容）；走 Tailscale 不需要。
//
// 转发出去的请求带 x-starry-proxied: 1，收到这种请求的中台一定在本机处理，不会再转，两边都设成 auto 也不会绕圈。
const http = require('http');
const crypto = require('crypto');

const PROBE_TTL = 60e3, DEAD_TTL = 20e3;

class MusicRemote {
  constructor(hub, port, log) {
    this.hub = hub;
    this.log = log || (() => {});
    this.port = port;
    this.cur = null;        // 当前转发到的地址
    this.checkedAt = 0;
    this.finding = null;
    this.deadUntil = 0;
    this.instance = crypto.randomBytes(8).toString('hex');   // 探测时认出「这是我自己」
  }
  get cfg() { return (this.hub.cfg && this.hub.cfg.music) || {}; }
  get mode() { return String(this.cfg.master || 'local').trim(); }
  enabled() { return this.mode !== 'local' && this.mode !== ''; }

  candidates() {
    if (/^https?:\/\//.test(this.mode)) return [this.mode.replace(/\/+$/, '')];
    const out = [];
    const self = this.hub.devices.find(d => d.self);
    const myIps = new Set([self && this.hub.get(self.id, 'tailscale', 'ip'), ...require('./probe').lanNets().map(n => n.address)].filter(Boolean));
    for (const d of this.hub.devices) {
      if (d.self || d.type !== 'pc') continue;
      const ts = this.hub.get(d.id, 'tailscale', 'ip'), tsOn = this.hub.get(d.id, 'tailscale', 'online');
      const lan = this.hub.get(d.id, 'reach', 'host');
      if (ts && tsOn && !myIps.has(ts)) out.push(`http://${ts}:${this.port}`);
      if (lan && !/^100\./.test(lan) && !myIps.has(lan)) out.push(`http://${lan}:${this.port}`);
    }
    // 上次成功的排最前
    if (this.last && out.includes(this.last)) out.unshift(...out.splice(out.indexOf(this.last), 1));
    return [...new Set(out)];
  }

  headers(extra) {
    const h = Object.assign({ 'x-starry-proxied': '1', 'x-starry': '1' }, extra || {});
    const t = this.cfg.masterToken;
    if (t) { h['x-starry-token'] = t; h.cookie = [h.cookie, 'starry_key=' + encodeURIComponent(t)].filter(Boolean).join('; '); }
    return h;
  }

  getJson(url) {
    return new Promise(resolve => {
      const r = http.get(url, { headers: this.headers(), timeout: 2500 }, res => {
        let b = '';
        res.on('data', c => { b += c; if (b.length > 2e5) r.destroy(); });
        res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(b) : null); } catch (e) { resolve(null); } });
      });
      r.on('timeout', () => r.destroy());
      r.on('error', () => resolve(null));
    });
  }

  async probe(base) {
    const me = await this.getJson(base + '/api/music/_host');
    if (me && me.instance === this.instance) return false;   // 绕回到自己了
    const st = await this.getJson(base + '/api/music/status');
    return !!st && st.ok !== false;
  }

  // 现在该转给谁（null = 本机处理）。结果缓存一分钟，连不上的话 20 秒内直接用本机
  async target() {
    if (!this.enabled()) return null;
    if (Date.now() < this.deadUntil) return null;
    if (this.cur && Date.now() - this.checkedAt < PROBE_TTL) return this.cur;
    if (!this.finding) this.finding = (async () => {
      let found = null;
      for (const base of this.candidates()) if (await this.probe(base)) { found = base; break; }
      if (found !== this.cur) this.log(found ? `群星音乐 → 转给 ${found}（和那台共用队列、歌单、曲库）` : '群星音乐 → 没找到音乐主机，先用本机');
      this.cur = found; this.last = found || this.last; this.checkedAt = Date.now();
      if (!found) this.deadUntil = Date.now() + DEAD_TTL;
      return found;
    })().finally(() => { this.finding = null; });
    return this.finding;
  }

  // 把整个请求（方法、头、正文、流式上传下载）原样转过去
  forward(req, res, base) {
    const h = Object.assign({}, req.headers);
    delete h.host; delete h.connection; delete h['x-starry-proxied'];
    const up = http.request(base + req.url, { method: req.method, headers: this.headers(h) }, r => {
      const out = Object.assign({}, r.headers, { 'x-starry-music-host': base });
      delete out.connection;
      res.writeHead(r.statusCode, out);
      r.pipe(res);
    });
    up.setTimeout(10 * 60e3, () => up.destroy(new Error('超时')));
    up.on('error', e => {
      this.cur = null; this.deadUntil = Date.now() + DEAD_TTL;
      this.log('群星音乐主机连不上：' + e.message);
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '音乐主机（' + base + '）连不上，再点一次会先用本机' })); }
      else try { res.destroy(); } catch (x) {}
    });
    req.pipe(up);
  }

  view() { return { instance: this.instance, mode: this.mode, host: this.cur, candidates: this.enabled() ? this.candidates() : [] }; }
}

module.exports = { MusicRemote };
