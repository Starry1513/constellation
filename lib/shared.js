// 群星「共享主机」与「卫星 → 常驻主机」转发层（零第三方依赖）
// 兼容两种配置来源：
//   1. 新版主机模式（data/host.json → role: "satellite"）：支持显式双地址（internalUrl 局域网优先 → publicUrl 常驻主机兜底）、HTTPS 与独立设备 Token
//   2. 旧版 config.json → shared（或 music.master / music.masterToken）：master = "local" | "auto" | "http(s)://host:port"
//
// 转发出去的请求带 x-starry-proxied: 1，收到这种请求的中台一定在本机处理，不会再转，两边都设成 auto 也不会绕圈。
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const hostMode = require('./host-mode');

const PROBE_TTL = 60e3, DEAD_TTL = 20e3;

// 默认共享路由（兼容历史测试与未配置 shareScopes 的情况）
const SHARED_RE = /^\/(?:api\/)?(?:music|notebook|vocab|marks|voice)(?:[\/?]|$)/;

function scopeRegexOf(scopes) {
  if (!Array.isArray(scopes) || !scopes.length) return SHARED_RE;
  const safe = scopes.map(s => String(s || '').replace(/[^a-z0-9_-]/gi, '')).filter(Boolean);
  if (!safe.length) return SHARED_RE;
  return new RegExp('^\\/(?:api\\/)?(?:' + safe.join('|') + ')(?:[\\/?]|$)');
}

function isSelfSignedTarget(u) {
  if (!u || u.protocol !== 'https:') return false;
  const h = u.hostname || '';
  if (u.port === '8788') return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) || h === 'localhost' || h === '::1') return true;
  return false;
}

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

  hostCfg() {
    if (!this.hub || !this.hub.root) return null;
    try { return hostMode.readRawCfg(this.hub.root, this.hub.cfg); } catch (e) { return null; }
  }

  reset() {
    this.cur = null;
    this.checkedAt = 0;
    this.deadUntil = 0;
  }

  get cfg() {
    const c = (this.hub && this.hub.cfg) || {}, sh = c.shared || {}, m = c.music || {};
    const hm = this.hostCfg();
    if (hm && hm.role === 'satellite') {
      const urls = hostMode.resolveHubUrls(hm);
      const token = hm.token || sh.token || m.masterToken || String((c.beacon || {}).secret || '');
      return {
        master: urls[0] || sh.master || m.master || 'auto',
        urls,
        token,
        scopes: hm.shareScopes,
        viaHostMode: true,
      };
    }
    return {
      master: sh.master || m.master || 'local',
      urls: [],
      token: sh.token || m.masterToken || '',
      scopes: null,
      viaHostMode: false,
    };
  }

  get mode() { return String(this.cfg.master || 'local').trim(); }

  handles(url) {
    const s = String(url || '');
    const sc = this.cfg.scopes;
    if (sc && sc.length) return scopeRegexOf(sc).test(s);
    return SHARED_RE.test(s);
  }

  enabled() { return this.mode !== 'local' && this.mode !== ''; }

  candidates() {
    const conf = this.cfg;
    const out = [];
    // 1. 主机模式（satellite）显式双地址：内网直连优先，常驻外网地址兜底
    if (conf.viaHostMode && conf.urls && conf.urls.length) {
      for (const u of conf.urls) out.push(u.replace(/\/+$/, ''));
      return [...new Set(out)];
    }
    if (/^https?:\/\//i.test(this.mode)) return [this.mode.replace(/\/+$/, '')];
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
    if (t) {
      h['x-starry-token'] = t;
      if (!h.authorization && !h.Authorization) h.authorization = 'Bearer ' + t;
      h.cookie = [h.cookie, 'starry_key=' + encodeURIComponent(t)].filter(Boolean).join('; ');
    }
    return h;
  }

  getJson(url) {
    return new Promise(resolve => {
      let u;
      try { u = new URL(url); } catch (e) { return resolve(null); }
      const mod = u.protocol === 'https:' ? https : http;
      const opts = { headers: this.headers(), timeout: 3000 };
      if (isSelfSignedTarget(u)) opts.rejectUnauthorized = false;
      const r = mod.get(u, opts, res => {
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
    // 对端明确声明是 host 模式且健康可达，直接采信
    if (me && me.ok && me.hostRole === 'host') return true;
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
      if (found !== this.cur) this.log(found ? `共享主机 → ${found}` : '共享主机 → 没找到，先用本机');
      this.cur = found; this.last = found || this.last; this.checkedAt = Date.now();
      if (!found) this.deadUntil = Date.now() + DEAD_TTL;
      return found;
    })().finally(() => { this.finding = null; });
    return this.finding;
  }

  // 把整个请求（方法、头、正文、流式上传下载）原样转过去（支持 http 与 https）
  forward(req, res, base) {
    let targetUrl;
    try { targetUrl = new URL(req.url, base.endsWith('/') ? base : base + '/'); }
    catch (e) {
      if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '共享主机地址不合法：' + base })); }
      return;
    }
    const mod = targetUrl.protocol === 'https:' ? https : http;
    const h = Object.assign({}, req.headers);
    delete h.host; delete h.connection; delete h['x-starry-proxied'];
    const opts = { method: req.method, headers: this.headers(h) };
    if (isSelfSignedTarget(targetUrl)) opts.rejectUnauthorized = false;
    const up = mod.request(targetUrl, opts, r => {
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

  view() {
    const hm = this.hostCfg();
    return {
      instance: this.instance,
      mode: this.mode,
      host: this.cur,
      hostRole: hm ? hm.role : 'standalone',
      hostName: hm ? hm.name : null,
      headless: hm ? !!hm.headless : false,
      candidates: this.enabled() ? this.candidates() : [],
    };
  }
}

module.exports = { SharedRemote, SHARED_RE, scopeRegexOf };
