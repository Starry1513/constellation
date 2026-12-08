// 群星「共享主机」转发：一台中台当主机（一般是 Windows），其它中台（Mac）把这些功能整个转过去——
//   群星音乐（/music、/api/music/*）、英语笔记本（/notebook、/api/notebook/*）、单词复习（/vocab、/api/vocab/*）、
//   英语标记（/marks/*、/api/marks*）
// 这样所有设备用同一份队列 / 歌单 / 曲库、同一个英语笔记本和生词本；转写之类的重活也在主机（有显卡）上跑。
//
// config.json → shared（老写法 music.master / music.masterToken 也认）：
//   master: "local"（默认）   自己就是主机
//           "auto"            在已知的电脑里找开着这些功能的中台（先 Tailscale，再局域网），找不到就用本机
//           "http://host:8787" 固定转给这台
//   token:  走局域网时要带的口令（主机那边 data/marks_token.txt 的内容）；走 Tailscale 不需要。
//
// 转发出去的请求带 x-starry-proxied: 1，收到这种请求的中台一定在本机处理，不会再转，两边都设成 auto 也不会绕圈。
const http = require('http');
const crypto = require('crypto');

const PROBE_TTL = 60e3, DEAD_TTL = 20e3;

// 哪些请求要转
const SHARED_RE = /^\/(?:api\/)?(?:music|notebook|vocab|marks)(?:[\/?]|$)/;

class SharedRemote {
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
  get cfg() {
    const c = this.hub.cfg || {}, sh = c.shared || {}, m = c.music || {};
    return { master: sh.master || m.master || 'local', token: sh.token || m.masterToken || '' };
  }
  get mode() { return String(this.cfg.master || 'local').trim(); }
  handles(url) { return SHARED_RE.test(String(url || '')); }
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
    const t = this.cfg.token;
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
    const me = await this.getJson(base + '/api/shared/_host');
    if (me && me.instance === this.instance) return false;   // 绕回到自己了
    // 主机上开着英语笔记本或音乐就算（老版本中台没有 _host，直接看功能接口）
    for (const p of ['/api/notebook/scenes', '/api/vocab/next?n=1', '/api/music/status']) {
      const st = await this.getJson(base + p);
      if (st && st.ok !== false) return true;
    }
    return false;
  }

  // 现在该转给谁（null = 本机处理）。结果缓存一分钟，连不上的话 20 秒内直接用本机
  async target() {
    if (!this.enabled()) return null;
    if (Date.now() < this.deadUntil) return null;
    if (this.cur && Date.now() - this.checkedAt < PROBE_TTL) return this.cur;
    if (!this.finding) this.finding = (async () => {
      let found = null;
      for (const base of this.candidates()) if (await this.probe(base)) { found = base; break; }
      if (found !== this.cur) this.log(found ? `共享主机 → ${found}（音乐、英语笔记本、单词复习、英语标记都用那台的）` : '共享主机 → 没找到，先用本机');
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
      const out = Object.assign({}, r.headers, { 'x-starry-shared-host': base });
      delete out.connection;
      res.writeHead(r.statusCode, out);
      r.pipe(res);
    });
    up.setTimeout(10 * 60e3, () => up.destroy(new Error('超时')));
    up.on('error', e => {
      this.cur = null; this.deadUntil = Date.now() + DEAD_TTL;
      this.log('共享主机连不上：' + e.message);
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '共享主机（' + base + '）连不上，再点一次会先用本机' })); }
      else try { res.destroy(); } catch (x) {}
    });
    req.pipe(up);
  }

  view() { return { instance: this.instance, mode: this.mode, host: this.cur, candidates: this.enabled() ? this.candidates() : [] }; }
}

module.exports = { SharedRemote, SHARED_RE };
