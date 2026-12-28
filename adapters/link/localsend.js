// 能力：兼容 LocalSend（v2 协议）—— 手机 / 别人电脑上的 LocalSend 能直接把文件、文字发给群星，群星也能发过去
// 发现：组播 224.0.0.167:53317；传输：HTTPS 53317（证书用星链那张）。陌生设备第一次发，要在面板上点「接收」
const Adapter = require('../../lib/adapter');
const https = require('https'), dgram = require('dgram'), crypto = require('crypto');
const fs = require('fs'), path = require('path'), os = require('os');
const { loadOrCreate } = require('../../lib/starlink/cert');

const PORT = 53317, GROUP = '224.0.0.167', API = '/api/localsend/v2';
const WAIT_MS = 60e3;   // 陌生设备发东西：等你在面板上点「接收」最多这么久

class LocalSendAdapter extends Adapter {
  constructor() { super('localsend', ['localsend']); }

  async init(hub) {
    await super.init(hub);
    this.dir = path.join(hub.root, 'data');
    this.dbFile = path.join(this.dir, 'localsend.json');
    try { this.db = JSON.parse(fs.readFileSync(this.dbFile, 'utf8')); } catch (e) { this.db = {}; }
    this.db.trusted = this.db.trusted || {};   // fingerprint → 名字：以后发来直接收
    this.db.recent = this.db.recent || [];
    this.peers = {}; this.pending = {}; this.session = null; this.logs = []; this.err = null;
    const id = loadOrCreate(path.join(this.dir, 'starlink', 'id'), os.hostname(), 'laptop');
    this.fp = crypto.createHash('sha256').update(id.certDer).digest('hex');
    const nm = (hub.cfg.starlink || {}).name || os.hostname(); this.alias = /^群星/.test(nm) ? nm : '群星 · ' + nm;
    this.saveDir = path.join(os.homedir(), 'Downloads', '群星');
    this.startHttps(id);
    this.startUdp();
  }

  info() { return { alias: this.alias, version: '2.1', deviceModel: 'Windows', deviceType: 'desktop', fingerprint: this.fp, port: PORT, protocol: 'https', download: false }; }
  L(m) { const d = new Date(); this.logs.push(d.toTimeString().slice(0, 8) + ' ' + m); if (this.logs.length > 80) this.logs.splice(0, 30); }
  save() { try { fs.writeFileSync(this.dbFile + '.tmp', JSON.stringify(this.db, null, 1)); fs.renameSync(this.dbFile + '.tmp', this.dbFile); } catch (e) {} }
  toast(t, b, u, opts) { const s = this.hub.adapter('starlink'); if (s && s.toast) try { s.toast(t, b, u, opts); } catch (e) {} }
  push() { setTimeout(() => this.hub.poll().catch(() => {}), 50); }

  addPeer(o, ip) {
    if (!o || !o.fingerprint || o.fingerprint === this.fp) return null;
    const p = this.peers[o.fingerprint] = Object.assign(this.peers[o.fingerprint] || {}, {
      fp: o.fingerprint, alias: String(o.alias || '?').slice(0, 60), model: o.deviceModel || '', type: o.deviceType || '',
      ip, port: +o.port || PORT, protocol: o.protocol === 'http' ? 'http' : 'https', at: Date.now() });
    return p;
  }

  // ---------- 发现 ----------
  startUdp() {
    const s = this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('error', e => { this.err = '组播：' + e.message; this.L(this.err); });
    s.on('message', (buf, r) => {
      let o; try { o = JSON.parse(buf.toString('utf8')); } catch (e) { return; }
      const p = this.addPeer(o, r.address); if (!p) return;
      if (o.announce || o.announcement) this.register(p).catch(() => this.sendUdp(false));   // 它在找人 → 告诉它我们在
    });
    s.bind(PORT, () => {
      for (const n of Object.values(os.networkInterfaces()).flat()) if (n && n.family === 'IPv4' && !n.internal) { try { s.addMembership(GROUP, n.address); } catch (e) {} }
      try { s.setMulticastTTL(4); } catch (e) {}
      this.announce();
      this.annT = setInterval(() => this.announce(), 5 * 60e3);
    });
  }
  sendUdp(announce) {
    const msg = Buffer.from(JSON.stringify(Object.assign(this.info(), { announce, announcement: announce })));
    for (const n of Object.values(os.networkInterfaces()).flat()) if (n && n.family === 'IPv4' && !n.internal) {
      try { this.udp.setMulticastInterface(n.address); this.udp.send(msg, PORT, GROUP); } catch (e) {}
    }
  }
  announce() { this.sendUdp(true); for (const k of Object.keys(this.peers)) if (Date.now() - this.peers[k].at > 30 * 60e3) delete this.peers[k]; }

  req(p, method, pathQ, body, headers) {
    return new Promise((ok, no) => {
      const lib = p.protocol === 'http' ? require('http') : https;
      const r = lib.request({ host: p.ip, port: p.port, method, path: pathQ, rejectUnauthorized: false, timeout: 15000,
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, res => {
        // HTTPS：对方证书的指纹要和它报的一致，防止冒充
        if (p.protocol === 'https') { const c = res.socket.getPeerCertificate && res.socket.getPeerCertificate(); if (c && c.raw && crypto.createHash('sha256').update(c.raw).digest('hex').toLowerCase() !== String(p.fp).toLowerCase()) { res.destroy(); return no(new Error('对方证书和指纹对不上')); } }
        let d = ''; res.on('data', c => d += c); res.on('end', () => ok({ status: res.statusCode, body: d }));
      });
      r.on('timeout', () => r.destroy(new Error('超时'))); r.on('error', no);
      if (body && typeof body.pipe === 'function') body.pipe(r); else r.end(body ? (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined);
    });
  }
  async register(p) { const r = await this.req(p, 'POST', API + '/register', this.info()); try { this.addPeer(JSON.parse(r.body), p.ip); } catch (e) {} return r; }

  // ---------- 接收（HTTPS 服务） ----------
  startHttps(id) {
    const srv = this.srv = https.createServer({ key: id.keyPem, cert: id.certPem }, (req, res) => this.route(req, res).catch(e => { try { res.writeHead(500); res.end(e.message); } catch (x) {} }));
    srv.on('error', e => { this.err = 'HTTPS ' + PORT + '：' + e.message + (e.code === 'EADDRINUSE' ? '（电脑上的 LocalSend 开着？先关掉它）' : ''); this.L(this.err); });
    srv.listen(PORT, '0.0.0.0', () => this.L('LocalSend 接收已开启（端口 ' + PORT + '）'));
  }

  async route(req, res) {
    const u = new URL(req.url, 'https://x'), ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const J = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(o == null ? '' : JSON.stringify(o)); };
    const body = () => new Promise((ok, no) => { let d = ''; req.on('data', c => { d += c; if (d.length > 2e6) req.destroy(); }); req.on('end', () => { try { ok(JSON.parse(d || '{}')); } catch (e) { no(e); } }); });
    const ep = u.pathname.replace(/^\/api\/localsend\/v[12]/, '');
    if (ep === '/info') return J(200, this.info());
    if (ep === '/register' && req.method === 'POST') { this.addPeer(await body(), ip); return J(200, this.info()); }
    if (ep === '/prepare-upload' && req.method === 'POST') return this.prepare(await body(), ip, J);
    if (ep === '/upload' && req.method === 'POST') return this.upload(u, req, J);
    if (ep === '/cancel' && req.method === 'POST') { if (this.session && this.session.id === u.searchParams.get('sessionId')) { this.L('对方取消了发送'); this.session = null; this.push(); } return J(200); }
    J(404, { message: 'not found' });
  }

  async prepare(b, ip, J) {
    const from = b.info || {}, files = Object.values(b.files || {});
    if (!files.length) return J(400, { message: 'no files' });
    if (this.session && Date.now() - this.session.at < 10 * 60e3) return J(409, { message: '群星正在收别的文件' });
    this.addPeer(from, ip);
    const name = String(from.alias || ip).slice(0, 60), fp = from.fingerprint || ip;
    const list = files.map(f => ({ id: String(f.id), name: String(f.fileName || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 200), size: +f.size || 0, type: f.fileType || '', preview: f.preview }));
    // 陌生设备：等你在面板上点「接收」
    if (!this.db.trusted[fp]) {
      const pid = crypto.randomBytes(6).toString('hex');
      const what = list.length === 1 ? list[0].name : list.length + ' 个文件';
      const ans = await new Promise(ok => {
        this.pending[pid] = { id: pid, alias: name, fp, ip, files: list.map(f => ({ name: f.name, size: f.size })), text: isText(list) ? list[0].preview : null, at: Date.now(), ok };
        const port = (this.hub && this.hub.cfg && this.hub.cfg.port) || 8787;
        this.toast('LocalSend · ' + name, '想发来 ' + what, `http://127.0.0.1:${port}/#starlink`, {
          category: 'starry.localsend',
          actions: {
            once: { adapter: 'localsend', action: 'answer', args: { id: pid, ans: 'once' } },
            no: { adapter: 'localsend', action: 'answer', args: { id: pid, ans: 'no' } }
          }
        });
        this.push();
        setTimeout(() => ok('timeout'), WAIT_MS);
      });
      delete this.pending[pid]; this.push();
      if (ans === 'always') { this.db.trusted[fp] = name; this.save(); }
      if (ans !== 'once' && ans !== 'always') { this.L((ans === 'timeout' ? '没人点，拒收了 ' : '拒收了 ') + name + ' 的 ' + what); return J(403, { message: 'rejected' }); }
    }
    if (isText(list)) {   // 文字：不用传文件，preview 里就是内容
      const t = String(list[0].preview);
      this.copy(t); this.recent({ from: name, text: t.slice(0, 2000) });
      this.toast('LocalSend · ' + name + ' 发来文字（已复制）', t);
      return J(204);
    }
    const s = this.session = { id: crypto.randomBytes(8).toString('hex'), from: name, at: Date.now(), files: {}, done: 0 };
    const tokens = {};
    for (const f of list) { const tk = crypto.randomBytes(12).toString('hex'); s.files[f.id] = Object.assign({ token: tk, got: 0 }, f); tokens[f.id] = tk; }
    this.L(name + ' 开始发 ' + list.length + ' 个文件');
    this.push();
    J(200, { sessionId: s.id, files: tokens });
  }

  upload(u, req, J) {
    const s = this.session, f = s && s.id === u.searchParams.get('sessionId') && s.files[u.searchParams.get('fileId')];
    if (!f || f.token !== u.searchParams.get('token')) return J(403, { message: 'bad token' });
    fs.mkdirSync(this.saveDir, { recursive: true });
    let out = path.join(this.saveDir, f.name);
    for (let k = 1; fs.existsSync(out); k++) out = path.join(this.saveDir, f.name.replace(/(\.[^.]*)?$/, ` (${k})$1`));
    const w = fs.createWriteStream(out);
    req.on('data', c => { f.got += c.length; s.at = Date.now(); });
    req.pipe(w);
    w.on('finish', () => {
      s.done++; this.recent({ from: s.from, name: path.basename(out), size: f.got });
      this.L('收到 ' + path.basename(out) + ' ← ' + s.from);
      if (s.done >= Object.keys(s.files).length) {
        const n = s.done; this.session = null;
        this.toast('LocalSend · 收到 ' + (n === 1 ? path.basename(out) : n + ' 个文件'), '来自 ' + s.from + ' · 在 下载' + path.sep + '群星', 'file:///' + (n === 1 ? out : this.saveDir).replace(/\\/g, '/'));
      }
      this.push(); J(200);
    });
    req.on('aborted', () => { w.destroy(); try { fs.unlinkSync(out); } catch (e) {} this.L(f.name + ' 传到一半断了'); });
  }

  recent(o) { this.db.recent.unshift(Object.assign({ at: Date.now() }, o)); this.db.recent.length = Math.min(this.db.recent.length, 30); this.save(); }
  copy(t) { if (process.platform === 'darwin') { require('../../lib/mac').writeClip(t); return; } if (process.platform !== 'win32') return; try { const c = require('child_process').spawn('powershell.exe', ['-NoProfile', '-Command', '$input | Set-Clipboard'], { windowsHide: true }); c.stdin.end(t); c.on('error', () => {}); } catch (e) {} }

  // ---------- 发送 ----------
  async send(fp, items) {   // items: [{ file }] 或 [{ text }]
    const p = this.peers[fp]; if (!p) throw new Error('找不到这台 LocalSend 设备（让它打开 LocalSend 的接收页）');
    const files = {}, src = {};
    items.forEach((it, i) => {
      const id = 'f' + i;
      if (it.text != null) { const t = String(it.text); files[id] = { id, fileName: 'text.txt', size: Buffer.byteLength(t), fileType: 'text/plain', preview: t }; }
      else { const st = fs.statSync(it.file); files[id] = { id, fileName: path.basename(it.file), size: st.size, fileType: mime(it.file) }; src[id] = it.file; }
    });
    const r = await this.req(p, 'POST', API + '/prepare-upload', { info: this.info(), files });
    if (r.status === 204) return '对方已收到';
    if (r.status === 403) throw new Error('对方拒收了');
    if (r.status === 401) throw new Error('对方设了 PIN 码，群星还不支持');
    if (r.status !== 200) throw new Error('对方返回 ' + r.status + ' ' + r.body.slice(0, 80));
    const { sessionId, files: tk } = JSON.parse(r.body);
    let n = 0;
    for (const [id, token] of Object.entries(tk || {})) {
      if (!src[id]) continue;
      const q = `${API}/upload?sessionId=${encodeURIComponent(sessionId)}&fileId=${encodeURIComponent(id)}&token=${encodeURIComponent(token)}`;
      const up = await this.req(p, 'POST', q, fs.createReadStream(src[id]), { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(src[id]).size });
      if (up.status !== 200) throw new Error(path.basename(src[id]) + ' 发送失败：' + up.status);
      n++;
    }
    this.L('发给 ' + p.alias + ' ' + n + ' 个文件');
    return '已发给 ' + p.alias + (n ? '（' + n + ' 个文件）' : '');
  }

  async probe() {
    const s = this.session;
    return { _note: {
      alias: this.alias, fp: this.fp.slice(0, 12), port: PORT, err: this.err,
      peers: Object.values(this.peers).sort((a, b) => b.at - a.at).map(p => ({ fp: p.fp, alias: p.alias, model: p.model, type: p.type, ip: p.ip, trusted: !!this.db.trusted[p.fp] })),
      pending: Object.values(this.pending).map(({ ok, ...x }) => x),
      receiving: s ? { from: s.from, files: Object.values(s.files).map(f => ({ name: f.name, size: f.size, got: f.got })) } : null,
      trusted: Object.entries(this.db.trusted).map(([fp, alias]) => ({ fp, alias })),
      recent: this.db.recent.slice(0, 12), log: this.logs.slice(-20)
    } };
  }

  actions() {
    return {
      answer: async ({ id, ans }) => { const p = this.pending[id]; if (!p) throw new Error('这个请求已经过期了'); p.ok(['once', 'always'].includes(ans) ? ans : 'no'); return ans === 'no' ? '已拒收' : '开始接收'; },
      untrust: async ({ fp }) => { delete this.db.trusted[fp]; this.save(); return '以后它发来要先确认'; },
      sendFile: async ({ fp, file }) => this.send(fp, [{ file }]),
      sendText: async ({ fp, text }) => this.send(fp, [{ text }]),
      scan: async () => { this.announce(); return '已在局域网里喊了一声，开着 LocalSend 的设备几秒内会出现'; },
    };
  }
}

const isText = list => list.length === 1 && /^text\//.test(list[0].type) && list[0].preview != null;
function mime(f) { const e = path.extname(f).toLowerCase(); return { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.mp4': 'video/mp4', '.pdf': 'application/pdf', '.apk': 'application/vnd.android.package-archive', '.txt': 'text/plain', '.mp3': 'audio/mpeg' }[e] || 'application/octet-stream'; }

module.exports = LocalSendAdapter;
