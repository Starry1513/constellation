// 群星 Constellation — 中台核心（Hub）v0.4
// 职责：加载适配器 → 定时探测各设备各能力 → 汇成一份 state → 用 HTTP/SSE 开放给 Starry Hub 界面。
// 零第三方依赖，`node hub.js` 直接跑。只接受本机和 tailnet（100.x）里的访问。
const http = require('http');
const fs = require('fs');
const path = require('path');
const LAYERS = ['link', 'service', 'plugin'];
const os = require('os');
const webdav = require('./lib/koofr');
const hostMode = require('./lib/host-mode');

const ROOT = __dirname;
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const VERSION = '0.4';
const DATA = path.join(ROOT, 'data');
fs.mkdirSync(DATA, { recursive: true });

// 界面和托盘共用的设置（托盘读 data/settings.json 来决定窗口透明度、大小、是否自动隐藏）
const DEFAULT_SETTINGS = {
  opacity: 70,          // 面板浓度 %：越低越透（透出桌面模式下能看到后面的窗口）
  bg: 'acrylic',        // acrylic = 系统磨砂透出桌面（仅桌面端）/ desktop = 桌面壁纸 / custom = 自定义图片 / stars = 纯星空
  blur: 22,             // 背景模糊 px
  tint: 62,             // 星空暗层浓度 %
  stars: 140,           // 星星数量
  meteors: true,        // 流星
  accent: '#c9a7ff',    // 强调色
  theme: 'nebula',      // 主题：nebula 星云紫 / aurora 极光 / gold 星辉金 / crimson 绯红 / ice 冰蓝 / deep 深空
  nebula: 60,           // 星云浓度 %
  size: 'normal',       // mini / normal / large
  autoHide: true,       // 失去焦点自动收起
  topmost: true,        // 面板置顶
  island: true          // 桌面顶栏悬浮灵动岛小窗
};
const settingsFile = path.join(DATA, 'settings.json');
function loadSettings() { try { return Object.assign({}, DEFAULT_SETTINGS, JSON.parse(fs.readFileSync(settingsFile, 'utf8'))); } catch (e) { return Object.assign({}, DEFAULT_SETTINGS); } }
function saveSettings(patch) {
  const cur = loadSettings();
  for (const [k, v] of Object.entries(patch || {})) if (k in DEFAULT_SETTINGS && typeof v === typeof DEFAULT_SETTINGS[k]) cur[k] = v;
  cur.opacity = Math.min(100, Math.max(20, cur.opacity));
  if (!['acrylic', 'desktop', 'custom', 'stars'].includes(cur.bg)) cur.bg = 'acrylic';
  fs.writeFileSync(settingsFile, JSON.stringify(cur, null, 1));
  return cur;
}
const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
// 某个连接（FTP 数据连接、浏览器中途断开…）出错时只记一笔，不让整个中台退出
process.on('uncaughtException', e => { log('[hub] 拦下一个未处理的错误:', (e && e.stack) || e); try { fs.appendFileSync(path.join(DATA, 'crash.log'), new Date().toISOString() + ' ' + ((e && e.stack) || e) + '\n'); } catch (x) {} });

const MAC = process.platform === 'darwin';
const mac = MAC ? require('./lib/mac') : null;
const DEFAULT_TOOLS = MAC ? { tailscale: 'tailscale', adb: 'adb', scrcpy: 'scrcpy', kdeconnect: '' } : {
  tailscale: 'C:\\Program Files\\Tailscale\\tailscale.exe',
  adb: 'D:\\coding\\platform-tools\\adb.exe',
  scrcpy: '..\\..\\scrcpy.exe',
  kdeconnect: ''
};

// 每台设备的通道（reach）列表：按顺序 = 优先级。没写的话默认"先内网、再 Tailscale"。
// 兼容旧写法：ts 字段 → tailscale 通道；adb.tailnet → adb.tailscale
function normDevice(d) {
  d = JSON.parse(JSON.stringify(d));
  if (d.self) return d;
  if (!Array.isArray(d.reach)) d.reach = d.ts ? [{ via: 'lan', host: 'auto' }, { via: 'tailscale', name: d.ts }] : [];
  for (const ch of d.reach) if (ch.via === 'tailscale' && ch.name && !d.ts) d.ts = ch.name;
  if (d.adb && d.adb.tailnet && !d.adb.tailscale) d.adb.tailscale = d.adb.tailnet;
  // 带 adb 的安卓设备自动补齐四条路：有线 ADB + 同局域网 + 无线 ADB + Tailscale（如有）
  if (d.adb) {
    if (!d.reach.some(c => c.via === 'usb')) d.reach.unshift({ via: 'usb' });
    if (!d.reach.some(c => c.via === 'lan')) {
      const i = d.reach.findIndex(c => c.via === 'usb');
      d.reach.splice(i + 1, 0, { via: 'lan', host: 'auto' });
    }
    if (!d.reach.some(c => c.via === 'wadb')) {
      const i = d.reach.findIndex(c => c.via === 'lan');
      d.reach.splice(i >= 0 ? i + 1 : d.reach.length, 0, { via: 'wadb' });
    }
  }
  return d;
}

class Hub {
  constructor(cfg) {
    this.cfg = cfg;
    this.root = ROOT;
    this.devices = cfg.devices.map(normDevice);
    this.polling = null; this.again = false;
    this.adapters = [];
    this.state = { ts: 0, devices: {}, adapters: {} };
    this.next = null;
    this.sse = new Set();
  }

  tool(name) {
    const v = (this.cfg.tools || {})[name] || DEFAULT_TOOLS[name] || '';
    if (!v) return '';
    // Mac：只写了名字（adb / tailscale / scrcpy）→ 去 Homebrew、Android SDK、PATH 里找
    if (MAC && !/[\\/]/.test(v)) return mac.which(v) || v;
    return /^[a-zA-Z]:[\\/]/.test(v) || v.startsWith('/') ? v : path.resolve(ROOT, v.replace(/\\/g, path.sep));
  }
  device(id) { return this.devices.find(d => d.id === id); }
  adapter(id) { return this.adapters.find(a => a.id === id); }
  hostCfg() { return hostMode.readRawCfg(this.root, this.cfg); }
  isHeadless() { return !!this.hostCfg().headless; }

  // 适配器发现了配置里没有的设备（比如新加入 tailnet 的电脑）→ 自动加进来
  discover(id, info) {
    let d = this.device(id);
    if (!d) { d = normDevice(Object.assign({ id, discovered: true }, info)); this.devices.push(d); log('[hub] 发现新设备:', d.name); }
    return d;
  }

  // 读某台设备在某个适配器下的状态（本轮已探测到的优先）
  get(devId, adapterId, key) {
    for (const s of [this.next, this.state]) {
      const v = s && s.devices[devId] && s.devices[devId][adapterId];
      if (v && v[key] !== undefined) return v[key];
    }
    return undefined;
  }

  // 选路：这台设备现在能用的通道（按优先级）。没有 reach 适配器时返回空，调用方自己兜底
  routes(devId) { const r = this.adapter('reach'); return r ? r.routes(devId) : []; }
  route(devId) { return this.routes(devId)[0] || null; }
  hint(devId, ip) { const r = this.adapter('reach'); if (r) r.hint(devId, ip); }

  async loadAdapters() {
    for (const [name, on] of Object.entries(this.cfg.adapters || {})) {
      if (!on) continue;
      try {
        // 三层：link 连接 / service 服务 / plugin 小功能（见 adapters/README.md）
        const layer = LAYERS.find(l => fs.existsSync(path.join(ROOT, 'adapters', l, name + '.js')));
        if (!layer) throw new Error('adapters/{' + LAYERS.join(',') + '}/' + name + '.js 都没有');
        const A = require('./adapters/' + layer + '/' + name);
        const a = new A();
        a.layer = layer;
        await a.init(this);
        this.adapters.push(a);
        log('[hub] 适配器已加载:', layer + '/' + a.id, '→', a.capabilities.join(','));
      } catch (e) { log('[hub] 适配器加载失败:', name, e.message); }
    }
  }

  // 同一时间只跑一轮；轮询中途又被要求刷新（比如动作之后），跑完再补一轮
  poll() {
    if (this.polling) { this.again = true; return this.polling; }
    this.polling = this._poll().finally(() => {
      this.polling = null;
      if (this.again) { this.again = false; this.poll().catch(() => {}); }
    });
    return this.polling;
  }

  async _poll() {
    const meta = d => ({ id: d.id, name: d.name, type: d.type, discovered: !!d.discovered, self: !!d.self });
    this.next = { ts: Date.now(), version: VERSION, host: hostMode.readPublicCfg(this.root, this.cfg), devices: {}, adapters: {} };
    for (const d of this.devices) this.next.devices[d.id] = meta(d);
    for (const a of this.adapters) {
      const t0 = Date.now();
      try {
        const r = await a.probe();
        const info = { ok: true, layer: a.layer, capabilities: a.capabilities, ms: Date.now() - t0 };
        for (const [devId, st] of Object.entries(r)) {
          if (devId.startsWith('_')) { if (devId === '_error') { info.ok = false; info.error = st; } else info.note = st; continue; }
          const d = this.device(devId);
          if (!this.next.devices[devId]) this.next.devices[devId] = meta(d || { id: devId, name: devId });
          this.next.devices[devId][a.id] = st;
        }
        this.next.adapters[a.id] = info;
      } catch (e) {
        this.next.adapters[a.id] = { ok: false, layer: a.layer, capabilities: a.capabilities, error: String(e.message).slice(0, 120) };
      }
    }
    this.state = this.next; this.next = null;
    this.broadcast();
    try { // 状态快照落盘：调试、别的程序（托盘等）也能直接读
      fs.writeFileSync(path.join(ROOT, 'state.json.tmp'), JSON.stringify(this.state, null, 1));
      fs.renameSync(path.join(ROOT, 'state.json.tmp'), path.join(ROOT, 'state.json'));
    } catch (e) {}
  }

  broadcast() {
    try { require('./lib/api-v1').onState(this.state); } catch (e) {}
    for (const res of this.sse) {
      try {
        const payload = res._clientId ? Object.assign({}, this.state, { clientId: res._clientId }) : this.state;
        res.write('data: ' + JSON.stringify(payload) + '\n\n');
      } catch (e) {}
    }
  }

  webdavStatus() {
    const st = this.adapter('study');
    const sl = this.adapter('starlink');
    const nb = this.adapter('notebook');
    return {
      study: (st && st.sync && st.sync.status) || null,
      starlink: (sl && sl.koofr) || null,
      notebook: (nb && nb.koofr) || null
    };
  }

  async pullKoofrAll({ force = false, trigger = 'manual' } = {}) {
    const rawCfg = webdav.readRawCfg(ROOT);
    if (!force && /_bg:/.test(String(trigger || '')) && rawCfg && rawCfg.autoPullOnBg === false) {
      return { ok: true, skipped: true, reason: 'autoPullOnBg_off', msg: '已关闭切后台自动拉取', trigger, at: Date.now(), results: {} };
    }
    if (!webdav.readCfg(ROOT)) {
      return { ok: false, skipped: true, reason: 'not_configured', msg: '未启用或未配置 WebDAV 同步', trigger, at: Date.now(), results: {} };
    }
    const now = Date.now();
    if (!force && this._koofrPullAt && now - this._koofrPullAt < 15000) {
      return { ok: true, throttled: true, trigger, at: this._koofrPullAt, results: this._koofrLast || {} };
    }
    if (this._koofrPulling) return this._koofrPulling;
    this._koofrPulling = (async () => {
      this._koofrPullAt = Date.now();
      const results = {};
      const tasks = [];
      const st = this.adapter('study');
      if (st && st.sync && typeof st.sync.pullAll === 'function') {
        tasks.push(st.sync.pullAll(!!force).then(r => {
          results.study = r;
          if (r && r.changed && typeof st.pushState === 'function') st.pushState();
        }).catch(e => { results.study = { ok: false, error: e.message }; }));
      }
      const sl = this.adapter('starlink');
      if (sl && typeof sl.koofrPull === 'function') {
        tasks.push(sl.koofrPull(!!force).then(r => { results.starlink = r; }).catch(e => { results.starlink = { ok: false, error: e.message }; }));
      }
      await Promise.all(tasks);
      this._koofrLast = results;
      log('[webdav-pull]', trigger, JSON.stringify({
        study: results.study && results.study.status && results.study.status.msg,
        starlink: results.starlink && results.starlink.msg
      }));
      return { ok: true, throttled: false, trigger, at: this._koofrPullAt, results };
    })().finally(() => { this._koofrPulling = null; });
    return this._koofrPulling;
  }

  async syncWebdavAll() {
    if (!webdav.readCfg(ROOT)) {
      return { ok: false, msg: '未启用或未配置 WebDAV 同步', results: {} };
    }
    const results = {};
    const tasks = [];
    const st = this.adapter('study');
    if (st && st.sync && typeof st.sync.syncAll === 'function') {
      tasks.push(st.sync.syncAll().then(r => {
        results.study = { ok: !!(r && r.ok), msg: (r && r.msg) || '已同步' };
        if (typeof st.pushState === 'function') st.pushState();
      }).catch(e => { results.study = { ok: false, error: e.message }; }));
    }
    const sl = this.adapter('starlink');
    if (sl && typeof sl.koofrSync === 'function') {
      tasks.push(sl.koofrSync().then(() => {
        results.starlink = sl.koofr || { ok: true, msg: '已同步' };
      }).catch(e => { results.starlink = { ok: false, error: e.message }; }));
    }
    const nb = this.adapter('notebook');
    if (nb && typeof nb.koofrFlush === 'function') {
      tasks.push((async () => {
        nb.dirty = new Set((nb.items || []).map(x => x.id));
        await nb.koofrFlush();
        results.notebook = nb.koofr || { ok: true, msg: '已同步' };
      })().catch(e => { results.notebook = { ok: false, error: e.message }; }));
    }
    await Promise.all(tasks);
    return { ok: true, at: Date.now(), results, status: this.webdavStatus() };
  }

  async action(adapterId, name, args) {
    const a = this.adapter(adapterId);
    if (!a) throw new Error('没有适配器 ' + adapterId);
    const acts = a.actions();
    if (!acts[name]) throw new Error(adapterId + ' 没有动作 ' + name);
    log('[action]', adapterId + '.' + name, JSON.stringify(args || {}).slice(0, 120));
    const r = await acts[name](args || {});
    setTimeout(() => this.poll().catch(() => {}), 500); // 动作之后马上刷新一次状态
    return r;
  }
}

const hub = new Hub(cfg);
// 共享主机：shared.master 不是 local 时，音乐 / 英语笔记本 / 单词复习 / 英语标记整个转给主机那台中台（见 lib/shared.js）
const shared = new (require('./lib/shared').SharedRemote)(hub, (cfg.http && cfg.http.port) || 8787, (...a) => log('[shared]', ...a));
const marks = require('./lib/marks');
marks.init(ROOT, hub);

const loginLimiter = hostMode.createRateLimiter();

function keyOk(k, requiredScope = null) {
  const key = String((cfg.beacon || {}).secret || '');
  k = String(k || '');
  if (key && k.length === key.length && require('crypto').timingSafeEqual(Buffer.from(k), Buffer.from(key))) return true;
  return !!hostMode.verifyDeviceToken(ROOT, k, requiredScope);
}
function cookie(req, name) {
  const m = String(req.headers.cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
  return m ? decodeURIComponent(m[1]) : '';
}
function bearerOf(req) {
  return String((req && req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '').trim();
}
function reqIp(req) {
  return hostMode.clientIpOf(req, hub.hostCfg().trustProxy);
}
function reqAllowed(req) {
  const hm = hub.hostCfg();
  const ip = hostMode.clientIpOf(req, hm.trustProxy);
  if (hm.strictAuth) return ip === '::1' || ip.startsWith('127.');
  return allowed(ip);
}
function subRouteAuth(req, u0) {
  const ip = reqIp(req);
  const tok = marks.token();
  const hdrTok = String(req.headers['x-starry-token'] || '');
  const okTok = (tok && (hdrTok === tok || u0.searchParams.get('k') === tok))
    || keyOk(hdrTok, 'device') || keyOk(cookie(req, 'starry_key'), 'device') || keyOk(bearerOf(req), 'device');
  const lan = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
  return { ip, okTok, lan, ok: okTok || reqAllowed(req) };
}

// ---------- 群星代理（Mac）：共享剪贴板 + 传文件 ----------
// 认证：请求头 Authorization: Bearer <beacon.secret>
//   GET  /api/agent/ping
//   GET  /api/agent/stream?id=mac        SSE：data: clip <base64> / data: file <token> <base64 文件名>
//   POST /api/agent/clip?id=mac          body = 剪贴板文字
//   POST /api/agent/upload?id=mac&name=…&device=…   body = 文件；device 不填 = 存到电脑的收件夹
//   GET  /api/agent/file/<token>         代理来取发给它的文件
const fileTokens = new Map();
function inboxDir() {
  const d = (cfg.inbox) || path.join(os.homedir(), 'Downloads', '群星');
  fs.mkdirSync(d, { recursive: true });
  return d;
}
function safeName(n) { return path.basename(String(n || 'file')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'file'; }
function uniquePath(dir, name) {
  let f = path.join(dir, name), i = 1;
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  while (fs.existsSync(f)) f = path.join(dir, `${base} (${i++})${ext}`);
  return f;
}
// 把电脑上的一个文件交给某台设备：代理在线就让代理来取，否则 群星链接 → KDE → adb
async function deliverFile(device, file) {
  const clip = hub.adapter('clip');
  if (clip && clip.online(device)) {
    const token = require('crypto').randomBytes(16).toString('hex');
    fileTokens.set(token, { file, at: Date.now() });
    clip.send(device, 'file ' + token + ' ' + Buffer.from(path.basename(file), 'utf8').toString('base64'));
    return { via: 'agent', result: '已通知 ' + device + ' 来取' };
  }
  let lastErr = '';
  for (const [a, act] of [['starlink', 'shareFile'], ['kde', 'shareFile'], ['adb', 'push']]) {
    if (!hub.adapter(a)) continue;
    try { return { via: a, result: await hub.action(a, act, { device, file }) }; } catch (e) { lastErr = e.message; }
  }
  throw new Error(lastErr || '没有能用的传输方式');
}

function agentRoute(req, res) {
  const u = new URL(req.url, 'http://x');
  const got = bearerOf(req);
  if (!keyOk(got, 'satellite')) { res.writeHead(401); return res.end('need key'); }
  const clip = hub.adapter('clip');
  const id = String(u.searchParams.get('id') || 'mac').replace(/[^\w-]/g, '');
  const ip = reqIp(req);
  if (ip && !ip.startsWith('100.') && !ip.startsWith('127.')) hub.hint(id, ip);

  if (u.pathname === '/api/agent/ping') return json(res, 200, { ok: true, hub: os.hostname(), device: !!hub.device(id) });

  if (u.pathname === '/api/agent/stream') {
    if (!clip) { res.writeHead(503); return res.end('clip adapter off'); }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
    res.write('data: hello\n\n');
    clip.attach(id, res, ip);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => clearInterval(ka));
    return;
  }

  if (u.pathname === '/api/agent/clip' && req.method === 'POST') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => { body += c; if (body.length > 1024 * 1024) req.destroy(); });
    req.on('end', () => { const changed = clip ? clip.set(body, id) : false; json(res, 200, { ok: true, changed }); });
    return;
  }

  if (u.pathname === '/api/agent/upload' && req.method === 'POST') {
    const n64 = u.searchParams.get('name64');
    const name = safeName(n64 ? Buffer.from(n64.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8') : u.searchParams.get('name'));
    const device = u.searchParams.get('device') || '';
    const toPc = !device || device === 'pc' || (hub.device(device) || {}).self;
    const file = toPc ? uniquePath(inboxDir(), name) : uniquePath(path.join(ROOT, 'uploads'), name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const out = fs.createWriteStream(file);
    req.pipe(out);
    out.on('finish', async () => {
      log('[agent]', id, '上传', name, '→', toPc ? file : device);
      if (toPc) return json(res, 200, { ok: true, saved: file });
      try { json(res, 200, Object.assign({ ok: true }, await deliverFile(device, file))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  const m = u.pathname.match(/^\/api\/agent\/file\/([0-9a-f]{32})$/);
  if (m) {
    const t = fileTokens.get(m[1]);
    if (!t || Date.now() - t.at > 3600000 || !fs.existsSync(t.file)) { res.writeHead(404); return res.end(); }
    const st = fs.statSync(t.file);
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size });
    return fs.createReadStream(t.file).pipe(res);
  }
  res.writeHead(404); res.end();
}

// POST /api/beacon  头 X-Starry-Sig = HMAC-SHA256(beacon.secret, 原始 body)，body 里 ts 5 分钟内有效
function beaconPost(req, res) {
  const crypto = require('crypto');
  const secret = (cfg.beacon || {}).secret;
  let body = '';
  req.on('data', c => { body += c; if (body.length > 16384) req.destroy(); });
  req.on('end', () => {
    try {
      if (!secret) throw new Error('hub 没配置 beacon.secret');
      const want = crypto.createHmac('sha256', secret).update(body).digest();
      const got = Buffer.from(String(req.headers['x-starry-sig'] || ''), 'hex');
      if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) { res.writeHead(401); return res.end('bad sig'); }
      const p = JSON.parse(body);
      if (Math.abs(Date.now() - (+p.ts || 0)) > 5 * 60000) { res.writeHead(401); return res.end('stale'); }
      const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      const reach = hub.adapter('reach'), loc = hub.adapter('location');
      if (reach) reach.onBeacon({ id: p.id, name: p.name, model: p.model, ip, battery: p.battery, charging: p.charging, at: Date.now() });
      const d = hub.devices.find(d => d.id === p.id || d.beacon === p.id);
      if (d && loc) loc.fromBeacon(d.id, p);
      json(res, 200, { ok: true, hub: os.hostname() });
    } catch (e) { json(res, 400, { ok: false, error: e.message }); }
  });
}

// 只放行本机和 tailnet：127.x / ::1 / 100.64.0.0/10 / Tailscale 的 IPv6 段
function allowed(addr) {
  addr = String(addr || '').replace(/^::ffff:/, '');
  if (addr === '::1' || addr.startsWith('127.')) return true;
  if (/^fd7a:115c:a1e0:/i.test(addr)) return true;
  const m = addr.match(/^100\.(\d+)\./);
  return !!m && +m[1] >= 64 && +m[1] <= 127;
}

const UI = path.join(ROOT, 'ui');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

const handler = async (req, res) => {
  // 共享主机：音乐 / 英语笔记本 / 单词复习 / 英语标记 转给主机那台中台，所有设备共用一份数据。
  // 只替本机和已认证的请求转（局域网里没口令的设备不能借这台的口令去访问主机）；别的中台转过来的一定在本机处理
  if (req.url.startsWith('/api/shared/_host')) {
    const v = shared.view();
    const okAuth = reqAllowed(req) || keyOk(cookie(req, 'starry_key')) || keyOk(bearerOf(req), 'readonly');
    return json(res, 200, Object.assign({ ok: true }, okAuth ? v : { instance: v.instance, mode: v.mode, hostRole: v.hostRole, hostName: v.hostName }));
  }
  // MCP OAuth 2.0 发现与授权端点 + /mcp 入口（置于最顶层，确保 Tailscale Funnel 严格隔离）
  if (req.url.startsWith('/.well-known/oauth-') || req.url.startsWith('/.well-known/openid-configuration') || req.url.startsWith('/oauth/')) {
    return require('./lib/mcp-oauth').handleOAuth(ROOT, (cfg.beacon || {}).secret || '', req, res);
  }
  if (req.url === '/mcp' || req.url.startsWith('/mcp?')) {
    const mcpOAuth = require('./lib/mcp-oauth');
    const sec = (cfg.beacon || {}).secret || '';
    const mcpKeyOk = tok => keyOk(tok, 'mcp') || mcpOAuth.verifyToken(sec, tok);
    return require('./lib/mcp').route(hub, mcpKeyOk, req, res);
  }
  // 安全隔离：经 Tailscale Funnel 公网进来的请求，只允许访问 /mcp 与 OAuth 端点，绝不暴露群星私有面板/密钥
  if (req.headers['tailscale-funnel-request']) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Funnel only exposes /mcp and OAuth endpoints');
  }
  // 群星 v1 多设备共享统一对外接口（Device Mesh API：/v1/devices, /v1/events, /v1/capabilities, /v1/devices/:id/{invoke,screen,files}）
  if (req.url === '/v1' || req.url.startsWith('/v1/') || req.url.startsWith('/v1?')) {
    return require('./lib/api-v1').route(hub, {
      clientIp: reqIp,
      allowed: () => reqAllowed(req),
      keyOk: tok => keyOk(tok, 'device'),
      cookieOk: rq => keyOk(cookie(rq, 'starry_key'), 'device'),
      token: () => marks.token()
    }, req, res);
  }
  if (shared.enabled() && !req.headers['x-starry-proxied'] && shared.handles(req.url)) {
    const u0 = new URL(req.url, 'http://x'), tok = marks.token();
    const authed = reqAllowed(req) || keyOk(cookie(req, 'starry_key')) || keyOk(bearerOf(req), 'device') || req.headers['x-starry-token'] === tok || u0.searchParams.get('k') === tok;
    const base = authed ? await shared.target().catch(() => null) : null;
    if (base) return shared.forward(req, res, base);
  }
  // 英语标记收件箱（油猴脚本 / 实时字幕）：带口令，局域网和 tailnet 都能交
  if (req.url.startsWith('/api/marks') || req.url.startsWith('/marks/')) {
    const port = (cfg.http && cfg.http.port) || 8787;
    const hubAddrs = rq => {
      const self = hub.devices.find(d => d.self);
      const ts = self && hub.get(self.id, 'tailscale', 'ip');
      // 只要家里局域网（192.168/10.x）：WSL、虚拟网卡（172.16-31、26.x 之类）平板连不到，放进去只会让脚本白等
      const lan = require('./lib/probe').lanNets().map(n => n.address).filter(ip => /^(192\.168\.|10\.)/.test(ip));
      const host = String(rq.headers.host || '').replace(/[^\w.:-]/g, '');
      return [...new Set([host, ...lan.map(ip => ip + ':' + port), ts && ts + ':' + port].filter(Boolean))].filter(h => !/^(127\.|localhost)/.test(h)).concat('127.0.0.1:' + port);
    };
    if (await marks.route(req, res, {
      clientIp: reqIp,
      allowed: ip => hub.hostCfg().strictAuth ? (ip === '::1' || String(ip || '').startsWith('127.')) : allowed(ip),
      json,
      hubAddrs
    })) return;
  }
  // 单词复习（vocab 适配器）：电脑直接开 /vocab.html；平板、手机在局域网 / tailnet 里开 /vocab?k=口令
  if (req.url.startsWith('/api/vocab') || req.url === '/vocab' || req.url.startsWith('/vocab?')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/vocab') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'vocab.html')).pipe(res);
    }
    const v = hub.adapter('vocab');
    if (!v) return json(res, 503, { ok: false, error: 'vocab 适配器没开' });
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 英语笔记本（notebook 适配器）：电脑开 /notebook；平板、手机在局域网 / tailnet 里开 /notebook?k=口令；手机「分享 → 收进群星」带 X-Starry-Token
  // 统一 API 设置（keys 适配器）：/keys 页面 + /api/keys；鉴权同笔记本
  if (req.url === '/keys' || req.url.startsWith('/keys?') || req.url.startsWith('/api/keys')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/keys') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'keys.html')).pipe(res);
    }
    const v = hub.adapter('keys');
    if (!v) return json(res, 503, { ok: false, error: 'keys 适配器没开' });
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 媒体登录中枢（media 适配器 · Agent Reach）：/media 页面 + /api/media；鉴权同 keys
  if (req.url === '/media' || req.url.startsWith('/media?') || req.url.startsWith('/api/media')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/media') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'media.html')).pipe(res);
    }
    const v = hub.adapter('media');
    if (!v) return json(res, 503, { ok: false, error: 'media 适配器没开' });
    if (u0.pathname.startsWith('/api/media/icon/')) return v.icon(path.basename(u0.pathname, '.svg'), res);
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 群星 Stream Deck 快捷面板 Mod（/deck + /api/deck*；通过 /v1/ 统一总线驱动设备）
  if (req.url === '/deck' || req.url.startsWith('/deck?') || req.url.startsWith('/api/deck')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/deck') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'deck.html')).pipe(res);
    }
    const v = hub.adapter('deck');
    if (!v) return json(res, 503, { ok: false, error: 'deck 扩展未启用' });
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e5) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 安卓灵动岛 API（/api/island）
  if (req.url.startsWith('/api/island')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    const v = hub.adapter('island');
    if (!v) return json(res, 503, { ok: false, error: 'island 适配器没开' });
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e5) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  if (req.url === '/notebook' || req.url.startsWith('/notebook?') || req.url.startsWith('/notebook/icon/') || req.url.startsWith('/api/notebook')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/notebook') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'notebook.html')).pipe(res);
    }
    const v = hub.adapter('notebook');
    if (!v) return json(res, 503, { ok: false, error: 'notebook 适配器没开' });
    if (u0.pathname.startsWith('/notebook/icon/')) return v.icon(path.basename(u0.pathname, '.png'), res);
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    if (u0.pathname.startsWith('/api/notebook/media/')) return v.media(path.basename(u0.pathname), req, res);
    if (u0.pathname.startsWith('/api/notebook/thumb/')) return v.thumb(path.basename(u0.pathname), res).catch(() => { try { res.writeHead(404); res.end(); } catch (e) {} });
    if (u0.pathname === '/api/notebook/upload' && req.method === 'POST') return v.upload(u0, req, res, json);
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 群星录音转写与目录归档（voice 适配器）：/voice 页面 + /api/voice*；支持本机、Tailscale、手机 Cookie 及口令鉴权
  if (req.url === '/voice' || req.url.startsWith('/voice?') || req.url.startsWith('/api/voice')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/voice') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return fs.createReadStream(path.join(UI, 'voice.html')).pipe(res);
    }
    const v = hub.adapter('voice');
    if (!v) return json(res, 503, { ok: false, error: 'voice 适配器没开' });
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    if (u0.pathname.startsWith('/api/voice/audio/')) return v.audio(path.basename(u0.pathname), req, res);
    if (u0.pathname.startsWith('/api/voice/download/')) return v.download(path.basename(u0.pathname), u0, res);
    if (u0.pathname === '/api/voice/upload' && req.method === 'POST') return v.upload(u0, req, res, json);
    let body = '';
    req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 群星音乐（music 适配器）：遥控 CA1000T + 看歌词。电脑开 /music；平板、手机在局域网 / tailnet 里开 /music?k=口令
  if (req.url === '/music' || req.url.startsWith('/music?') || req.url.startsWith('/api/music')) {
    const u0 = new URL(req.url, 'http://x'), au = subRouteAuth(req, u0), okTok = au.okTok;
    if (!au.ok) { res.writeHead(au.lan ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
    if (u0.pathname === '/music') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      // 群星音乐已经拆成独立项目 D:\\android\\starry_music；有就用那边的界面
      const mUi = path.join(ROOT, '..', 'starry_music', 'ui', 'music.html');
      return fs.createReadStream(fs.existsSync(mUi) ? mUi : path.join(UI, 'music.html')).pipe(res);
    }
    const v = hub.adapter('music');
    if (!v) return json(res, 503, { ok: false, error: 'music 适配器没开' });
    if (u0.pathname === '/api/music/art') return v.art(u0, res);
    if (u0.pathname.startsWith('/api/music/ftp/')) {
      if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
      return v.ftpRoute(u0, req, res, json);
    }
    if (req.method === 'POST' && !okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 2e6) req.destroy(); });
    req.on('end', async () => {
      try { json(res, 200, Object.assign({ ok: true }, await v.api(u0, body ? JSON.parse(body) : {}, req))); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 群星信标上报（位置、电量）：设备可能在局域网也可能经 Tailscale，所以不限来源，只认口令签名
  if (req.url === '/api/beacon' && req.method === 'POST') return beaconPost(req, res);
  // MCP 服务器：给 Claude 等 AI 用，靠口令认证（Bearer）
  // /mcp 与 OAuth 已在请求入口最顶层处理（含 Tailscale Funnel 隔离）
  // 群星代理（Mac 等）：在局域网或 Tailscale 都能连，靠口令认证
  if (req.url.startsWith('/api/agent/')) return agentRoute(req, res);
  // 安卓「群星字幕」第一次用时从这里下载识别模型（公开的模型文件，只读；局域网和 Tailscale 都能下）
  if (req.method === 'GET' && req.url.startsWith('/caption-models/')) {
    const rel = decodeURIComponent(req.url.slice('/caption-models/'.length).split('?')[0]);
    const base = path.join(ROOT, 'caption', 'models');
    const f = path.normalize(path.join(base, rel));
    if (!f.startsWith(base + path.sep) || !/\.(onnx|txt)$/.test(f) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fs.statSync(f).size });
    return fs.createReadStream(f).pipe(res);
  }
  // 统一 WebDAV 拉取入口（/api/webdav/pull 与向后兼容别名 /api/koofr/pull，供安卓 / Mac 切入后台时自动触发）
  const reqPath = req.url.split('?')[0];
  if ((reqPath === '/api/webdav/pull' || reqPath === '/api/koofr/pull') && req.method === 'POST') {
    const au = subRouteAuth(req, new URL(req.url, 'http://x'));
    if (!au.ok) return json(res, 403, { ok: false, error: '未授权访问' });
    if (!au.okTok && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = body ? JSON.parse(body) : {};
        json(res, 200, await hub.pullKoofrAll({ force: !!j.force, trigger: String(j.trigger || 'api') }));
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 卫星节点上报本机前台活动给常驻主机（Bearer 鉴权，支持跨网安全上报）
  if (reqPath === '/api/node/fg' && req.method === 'POST') {
    if (!keyOk(bearerOf(req), 'satellite')) return json(res, 401, { ok: false, error: '需要有效口令或 satellite 设备凭证' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 16e3) req.destroy(); });
    req.on('end', () => {
      try {
        const s = hub.adapter('study');
        if (s && s.setForeground) s.setForeground(JSON.parse(body || '{}'));
        json(res, 200, { ok: true });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  // 登录入口：兼容安卓 App 的 GET /login?key=…，并新增公网安全 POST /login 表单页（含防爆破限流与条件 Secure Cookie）
  if (reqPath === '/login') {
    const uLogin = new URL(req.url, 'http://x');
    const hm = hub.hostCfg();
    const cip = hostMode.clientIpOf(req, hm.trustProxy);
    const isHttps = hostMode.isSecureReq(req, hm.trustProxy);
    const cookieOf = k => `starry_key=${encodeURIComponent(k)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax${isHttps ? '; Secure' : ''}`;
    const safeNext = n => {
      const s = String(n == null ? '' : n).trim();
      return (s.startsWith('/') && !s.startsWith('//')) ? s : '/';
    };
    if (req.method === 'GET') {
      const k = uLogin.searchParams.get('key');
      if (k === null) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(hostMode.renderLoginPage({ next: safeNext(uLogin.searchParams.get('next')), hostName: hm.name, isHttps }));
      }
      const lim = loginLimiter.check(cip);
      if (!lim.ok) { res.writeHead(429, { 'Retry-After': String(lim.retryAfterSec), 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('尝试次数过多，请稍后再试'); }
      if (!keyOk(k, 'device')) { loginLimiter.fail(cip); res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('口令不对'); }
      loginLimiter.reset(cip);
      res.writeHead(302, { 'Set-Cookie': cookieOf(k), Location: safeNext(uLogin.searchParams.get('next')) });
      return res.end();
    }
    if (req.method === 'POST') {
      const lim = loginLimiter.check(cip);
      if (!lim.ok) {
        if (String(req.headers.accept || '').includes('application/json')) return json(res, 429, { ok: false, error: '尝试次数过多，请稍后再试', retryAfterSec: lim.retryAfterSec });
        res.writeHead(429, { 'Retry-After': String(lim.retryAfterSec), 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(hostMode.renderLoginPage({ err: `尝试次数过多，请 ${lim.retryAfterSec} 秒后再试`, hostName: hm.name, isHttps }));
      }
      let body = '';
      req.on('data', c => { body += c; if (body.length > 16e3) req.destroy(); });
      req.on('end', () => {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        let data = {};
        try {
          data = ct.includes('application/json') ? JSON.parse(body || '{}') : Object.fromEntries(new URLSearchParams(body).entries());
        } catch (e) {}
        const k = String(data.key || '').trim();
        const next = safeNext(data.next);
        if (!keyOk(k, 'device')) {
          const st = loginLimiter.fail(cip);
          const errMsg = st.blocked ? `尝试次数过多，已锁定 ${st.retryAfterSec} 秒` : `口令或设备凭证不正确（还可重试 ${st.remaining} 次）`;
          if (ct.includes('application/json')) return json(res, 403, { ok: false, error: errMsg });
          res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(hostMode.renderLoginPage({ err: errMsg, next, hostName: hm.name, isHttps }));
        }
        loginLimiter.reset(cip);
        if (ct.includes('application/json')) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookieOf(k) });
          return res.end(JSON.stringify({ ok: true, next }));
        }
        res.writeHead(302, { 'Set-Cookie': cookieOf(k), Location: next });
        return res.end();
      });
      return;
    }
  }
  const authedCookieOrBearer = keyOk(cookie(req, 'starry_key'), 'device') || keyOk(bearerOf(req), 'device');
  if (!reqAllowed(req) && !authedCookieOrBearer) {
    const hm = hub.hostCfg();
    const wantsHtml = req.method === 'GET' && String(req.headers.accept || '').includes('text/html') && !reqPath.startsWith('/api/');
    if (hm.allowPublic && wantsHtml) {
      res.writeHead(302, { Location: '/login?next=' + encodeURIComponent(req.url) });
      return res.end();
    }
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(hm.allowPublic ? '需要登录验证（请访问 /login 或提供 Authorization: Bearer）' : '群星只对本机和你的 tailnet 开放');
  }
  const u = new URL(req.url, 'http://x');

  // 所有会改东西的请求都必须带 X-Starry 头：网页里的恶意脚本没法跨站带自定义头，防止被别的网站偷偷调用
  if (req.method === 'POST' && req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });

  const clientIdFor = () => {
    const cip = reqIp(req);
    if (cip === '127.0.0.1' || cip === '::1') {
      const me = hub.devices.find(d => d.self);
      return me ? me.id : null;
    }
    if (cip) {
      const hit = Object.values((hub.state && hub.state.devices) || {}).find(d =>
        !d.discovered && [d.reach && d.reach.host, d.tailscale && d.tailscale.ip, d.starlink && d.starlink.address].includes(cip)
      );
      if (hit) return hit.id;
    }
    return null;
  };

  if (u.pathname === '/api/state') {
    return json(res, 200, Object.assign({}, hub.state, { clientId: clientIdFor() }));
  }

  // Mac 一键安装：curl -fsSL http://<电脑 Tailscale IP>:8787/mac/install.sh | bash（只对本机和 tailnet 开放）
  // Mac 版群星链接：协议核心直接用中台这份（lib/starlink），保证两边一致
  const ml = u.pathname.match(/^\/mac\/lib\/(core|cert)\.js$/);
  if (ml) { res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' }); return fs.createReadStream(path.join(ROOT, 'lib', 'starlink', ml[1] + '.js')).pipe(res); }
  const mm = u.pathname.match(/^\/mac\/(install\.sh|starry-agent\.sh|starry-send\.sh|uninstall\.sh|starlink-mac\.js|starry-link)$/);
  if (mm) {
    const f = path.join(path.dirname(ROOT), 'starry_mac', mm[1]);
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('找不到 ' + f); }
    let txt = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
    if (mm[1] === 'install.sh') {
      const port = (cfg.http && cfg.http.port) || 8787;
      const self = hub.devices.find(d => d.self);
      const ts = self && hub.get(self.id, 'tailscale', 'ip');
      const lan = require('./lib/probe').lanNets().map(n => n.address);
      const mdns = require('os').hostname() + '.local';
      const hubs = [...new Set([ts, ...lan, mdns].filter(Boolean))].map(ip => ip + ':' + port).join(' ');
      txt = txt.replace('__HUB__', String(req.headers.host || (ts + ':' + port)).replace(/[^\w.:-]/g, ''))
        .replace('__HUBS__', hubs).replace('__KEY__', String((cfg.beacon || {}).secret || ''))
        .replace('__HUBPORT__', String(port))
        .replace('__SLID__', ((hub.adapter('starlink') || {}).me || {}).deviceId || '');
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(txt);
  }

  // 功能管理（像 CC Switch 管接口那样管群星的三层）：GET 列出 config.json 里的全部适配器 + 所在层 + 一句说明；
  // POST {name, on} 开关一个，写回 config.json —— 中台检测到配置变化会自动重启生效
  if (u.pathname === '/api/adapters') {
    const desc = (layer, name) => { try { const t = fs.readFileSync(path.join(ROOT, 'adapters', layer, name + '.js'), 'utf8'); const m = t.match(/^\/\/\s*(.+)$/m); return m ? m[1].replace(/^能力：/, '').slice(0, 90) : ''; } catch (e) { return ''; } };
    const list = () => {
      const c = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
      const names = new Set(Object.keys(c.adapters || {}));
      for (const l of LAYERS) try { for (const f of fs.readdirSync(path.join(ROOT, 'adapters', l))) if (f.endsWith('.js')) names.add(f.slice(0, -3)); } catch (e) { }
      return [...names].map(name => {
        const layer = LAYERS.find(l => fs.existsSync(path.join(ROOT, 'adapters', l, name + '.js'))) || null;
        const a = hub.adapters.find(x => x.layer === layer && (x.id === name || path.basename(name) === x.id)) || null;
        const st = a ? (hub.state.adapters || {})[a.id] || {} : {};
        return { name, layer, on: !!(c.adapters || {})[name], loaded: !!a, ok: st.ok !== false, error: st.error || null, ms: st.ms || null, caps: a ? a.capabilities : [], desc: layer ? desc(layer, name) : '' };
      });
    };
    if (req.method !== 'POST') { try { return json(res, 200, { ok: true, layers: LAYERS, items: list() }); } catch (e) { return json(res, 500, { ok: false, error: e.message }); } }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      try {
        const { name, on } = JSON.parse(body || '{}');
        if (!/^[\w-]+$/.test(String(name)) || !LAYERS.some(l => fs.existsSync(path.join(ROOT, 'adapters', l, name + '.js')))) throw new Error('没有这个功能：' + name);
        const f = path.join(ROOT, 'config.json'), c = JSON.parse(fs.readFileSync(f, 'utf8'));
        c.adapters = c.adapters || {}; c.adapters[name] = !!on;
        fs.writeFileSync(f, JSON.stringify(c, null, 2));
        log('[hub] 功能' + (on ? '开启' : '关闭') + '：' + name);
        json(res, 200, { ok: true, restarting: true });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  if (u.pathname === '/api/internal/fg' && req.method === 'POST') {
    if (req.headers['x-starry'] !== '1') return json(res, 403, { ok: false, error: '缺少 X-Starry 头' });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e4) req.destroy(); });
    req.on('end', () => {
      try {
        const s = hub.adapter('study');
        if (s && s.setForeground) s.setForeground(JSON.parse(body || '{}'));
        json(res, 200, { ok: true });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  if (u.pathname === '/api/settings') {
    if (req.method !== 'POST') return json(res, 200, loadSettings());
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => { try { const st = saveSettings(JSON.parse(body || '{}')); json(res, 200, { ok: true, settings: st }); } catch (e) { json(res, 400, { ok: false, error: e.message }); } });
    return;
  }

  // 主机模式（常驻固定 IP / 域名）与独立设备凭证管理
  if (u.pathname === '/api/host') {
    if (req.method !== 'POST') {
      return json(res, 200, { ok: true, config: hostMode.readPublicCfg(ROOT, cfg), tokens: hostMode.listDeviceTokens(ROOT), shared: shared.view() });
    }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}');
        const config = hostMode.saveCfg(ROOT, j, cfg);
        shared.reset();
        const sl = hub.adapter('starlink');
        if (sl && typeof sl.applyHostMode === 'function') sl.applyHostMode();
        log('[host-mode] 配置已更新：role=' + config.role + (config.publicUrl ? ' public=' + config.publicUrl : ''));
        json(res, 200, { ok: true, config, tokens: hostMode.listDeviceTokens(ROOT), shared: shared.view() });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/host/test' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = body ? JSON.parse(body) : {};
        json(res, 200, await hostMode.testHostConnection(ROOT, j, cfg));
      } catch (e) { json(res, 400, { ok: false, msg: e.message, error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/host/tokens') {
    if (req.method !== 'POST') return json(res, 200, { ok: true, tokens: hostMode.listDeviceTokens(ROOT), scopes: hostMode.TOKEN_SCOPES });
    let body = '';
    req.on('data', c => { body += c; if (body.length > 16e3) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}');
        const created = hostMode.createDeviceToken(ROOT, j);
        log('[host-mode] 已签发独立设备凭证：' + created.record.name + '（scope=' + created.record.scope + '）');
        json(res, 200, { ok: true, token: created.token, record: created.record, tokens: hostMode.listDeviceTokens(ROOT) });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/host/tokens/revoke' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 8e3) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}');
        const record = hostMode.revokeDeviceToken(ROOT, String(j.id || ''));
        log('[host-mode] 已吊销设备凭证：' + record.name + '（' + record.id + '）');
        json(res, 200, { ok: true, record, tokens: hostMode.listDeviceTokens(ROOT) });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  // 通用 WebDAV 云同步配置（支持 Koofr / 坚果云 / Nextcloud / Alist / NAS 等任意标准 WebDAV）
  if (u.pathname === '/api/webdav') {
    if (req.method !== 'POST') {
      return json(res, 200, { ok: true, config: webdav.readPublicCfg(ROOT), status: hub.webdavStatus() });
    }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(body || '{}');
        const config = webdav.saveCfg(ROOT, j);
        const st = hub.adapter('study');
        if (st && st.sync && st.sync.made) st.sync.made.clear();
        json(res, 200, { ok: true, config, status: hub.webdavStatus() });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/webdav/test' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
    req.on('end', async () => {
      try {
        const j = body ? JSON.parse(body) : {};
        json(res, 200, await webdav.testConnection(ROOT, j));
      } catch (e) { json(res, 400, { ok: false, msg: e.message, error: e.message }); }
    });
    return;
  }
  if (u.pathname === '/api/webdav/sync' && req.method === 'POST') {
    try { json(res, 200, await hub.syncWebdavAll()); }
    catch (e) { json(res, 400, { ok: false, error: e.message }); }
    return;
  }

  // 背景图：自定义图片 > 当前桌面壁纸；POST 上传自定义图片
  if (u.pathname === '/api/wallpaper') {
    if (req.method === 'POST') {
      const ext = (path.extname(u.searchParams.get('name') || '').toLowerCase().match(/^\.(jpe?g|png|webp|gif|bmp)$/) || ['.jpg'])[0];
      for (const f of fs.readdirSync(DATA)) if (f.startsWith('wallpaper.')) try { fs.unlinkSync(path.join(DATA, f)); } catch (e) {}
      const out = fs.createWriteStream(path.join(DATA, 'wallpaper' + ext));
      req.pipe(out);
      out.on('finish', () => { saveSettings({ bg: 'custom' }); json(res, 200, { ok: true }); });
      return;
    }
    const st = loadSettings();
    let f = null;
    if (st.bg === 'custom') { const c = fs.readdirSync(DATA).find(x => x.startsWith('wallpaper.')); if (c) f = path.join(DATA, c); }
    if (!f && st.bg !== 'stars') {
      if (MAC) f = await mac.wallpaper().catch(() => null);
      else { const tw = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper'); if (fs.existsSync(tw)) f = tw; }
    }
    if (!f) { res.writeHead(404); return res.end(); }
    const ext = path.extname(f).toLowerCase();
    res.writeHead(200, { 'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(f).pipe(res);
  }

  if (u.pathname === '/api/stream') {
    const cid = clientIdFor();
    res._clientId = cid;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('data: ' + JSON.stringify(cid ? Object.assign({}, hub.state, { clientId: cid }) : hub.state) + '\n\n');
    hub.sse.add(res);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch (e) {} }, 20000);
    req.on('close', () => { clearInterval(ka); hub.sse.delete(res); });
    return;
  }

  if (u.pathname === '/api/action' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', async () => {
      try {
        const { adapter, action, args } = JSON.parse(body || '{}');
        json(res, 200, { ok: true, result: await hub.action(adapter, action, args) });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  // 传文件：浏览器把文件原样 POST 上来 → 存到 uploads/ → 优先 KDE Connect 发，不行就 adb push 到 Download
  if (u.pathname === '/api/upload' && req.method === 'POST') {
    const device = u.searchParams.get('device');
    const name = path.basename(u.searchParams.get('name') || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'file';
    const dir = path.join(ROOT, 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const out = fs.createWriteStream(file);
    req.pipe(out);
    out.on('finish', async () => {
      try {
        const sl = u.searchParams.get('sl');   // 星链页：走群星链接发
        if (sl) return json(res, 200, { ok: true, via: 'starlink', result: await hub.action('starlink', 'sendFile', { id: sl, file }) });
        const ls = u.searchParams.get('ls');   // LocalSend 设备
        if (ls) return json(res, 200, { ok: true, via: 'localsend', result: await hub.action('localsend', 'sendFile', { fp: ls, file }) });
        json(res, 200, Object.assign({ ok: true }, await deliverFile(device, file)));
      }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  // 静态界面
  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const f = path.join(UI, path.normalize(p).replace(/^([\\/]\.\.)+/, ''));
  if (f.startsWith(UI) && fs.existsSync(f) && fs.statSync(f).isFile()) {
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(f).pipe(res);
  }
  res.writeHead(404); res.end('not found');
};
const server = http.createServer(handler);

(async () => {
  await hub.loadAdapters();
  const host = (cfg.http && cfg.http.host) || '0.0.0.0';
  const port = (cfg.http && cfg.http.port) || 8787;
  server.on('error', e => { log('[hub] 端口', port, '启动失败：', e.message); process.exit(1); });
  server.listen(port, host, () => {
    const hm = hub.hostCfg();
    const roleTag = hm.role === 'host'
      ? ` [主机模式${hm.headless ? ' · 无头服务器' : ''}${hm.publicUrl ? ' · ' + hm.publicUrl : ''}]`
      : (hm.role === 'satellite' ? ` [卫星模式 → ${hm.publicUrl || hm.internalUrl || 'auto'}]` : '');
    log(`[hub] 已启动${roleTag} → http://127.0.0.1:${port}  （tailnet 里用 http://<电脑的 100.x>:${port}）`);
  });
  // HTTPS：同一套处理，证书用星链那张（自签名，第一次打开浏览器会提示「不安全」，点继续即可；之后在局域网里传口令就是加密的）
  const sport = (cfg.https && cfg.https.port) || 8788;
  if (!(cfg.https && cfg.https.enabled === false)) {
    try {
      const id = require('./lib/starlink/cert').loadOrCreate(path.join(ROOT, 'data', 'starlink', 'id'), os.hostname(), 'laptop');
      const fp = require('crypto').createHash('sha256').update(id.certDer).digest('hex').replace(/(..)(?!$)/g, '$1:').toUpperCase();
      const hs = require('https').createServer({ key: id.keyPem, cert: id.certPem }, handler);
      hs.on('error', e => log('[hub] HTTPS 端口', sport, '启动失败：', e.message));
      hs.listen(sport, host, () => log(`[hub] HTTPS → https://127.0.0.1:${sport}  证书指纹 SHA-256 ${fp.slice(0, 23)}…`));
    } catch (e) { log('[hub] HTTPS 没开：', e.message); }
  }
  // 父进程绑定（群星.app 退出或被杀时，hub.js 立刻跟着退出，不留孤儿进程）
  const parentPid = Number(process.env.STARRY_PARENT_PID || 0);
  if (parentPid > 1) {
    const exitWithParent = (why) => { log('[hub] ' + why + '，自动关闭'); process.exit(0); };
    try {
      process.stdin.resume();
      process.stdin.on('end', () => exitWithParent('父进程管道关闭'));
      process.stdin.on('close', () => exitWithParent('父进程管道断开'));
    } catch (e) {}
    setInterval(() => {
      try { process.kill(parentPid, 0); } catch (e) { exitWithParent('父进程(' + parentPid + ')已退出'); }
    }, 10000).unref();
  }
  const tick = async () => {
    try { await hub.poll(); } catch (e) { log('[hub] poll 出错:', e.message); }
    setTimeout(tick, (cfg.poll && cfg.poll.intervalMs) || 10000);
  };
  tick();
  // 代码或配置改了 → 自动退出，托盘会立刻拉起新版（无头服务器/systemd 下禁用自杀热重启）
  if (hub.isHeadless() || process.env.STARRY_NO_WATCH === '1') {
    log('[hub] 无头/守护模式已跳过 fs.watch 热重载（交由 systemd / Docker / PM2 管理进程）');
    return;
  }
  // 记录每个被监视文件的 mtimeMs:size，过滤 Windows NTFS 访问时间/杀软扫描触发的假 change 事件
  let pending = null;
  const watchSig = new Map();
  const statSig = p => {
    try { const st = fs.statSync(p); return `${Math.floor(st.mtimeMs)}:${st.size}`; } catch (e) { return null; }
  };
  const shouldWatchFile = (dir, f) => {
    if (!f || !/\.(js|json)$/.test(f) || /^state\.json/.test(f) || f === 'package.json') return false;
    if (dir === '' && !['hub.js', 'config.json'].includes(f)) return false;
    return true;
  };
  for (const dir of ['', 'adapters/link', 'adapters/service', 'adapters/plugin', 'channels', 'lib', '../starry_music/core', '../starry_music/integrations']) {
    const absDir = path.join(ROOT, dir);
    try {
      for (const f of fs.readdirSync(absDir)) {
        if (!shouldWatchFile(dir, f)) continue;
        const full = path.join(absDir, f);
        watchSig.set(full, statSig(full));
      }
      fs.watch(absDir, (ev, f) => {
        if (!shouldWatchFile(dir, f)) return;
        const full = path.join(absDir, f);
        const cur = statSig(full);
        if (watchSig.has(full) && watchSig.get(full) === cur) return;
        watchSig.set(full, cur);
        clearTimeout(pending);
        pending = setTimeout(() => { log('[hub] 检测到更新：' + path.join(dir, f) + '，自动重启'); process.exit(0); }, 1500);
      });
    } catch (e) {}
  }
})();

module.exports = { Hub, allowed };
