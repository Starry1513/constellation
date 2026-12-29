// 群星 v1 多设备共享统一对外接口（Device Mesh API，零第三方依赖）
// 4 条核心基础管道：
//   1. 身份与路由（Mesh）    : GET  /v1/devices, GET /v1/devices/:id
//   2. 状态与事件总线（Bus） : GET  /v1/events?topics=device,media,clip,notif
//   3. 动作调用（RPC）       : GET  /v1/capabilities, POST /v1/devices/:id/invoke
//   4. 数据流通道（Blob）    : GET  /v1/devices/:id/screen, POST /v1/devices/:id/files
const fs = require('fs');
const os = require('os');
const path = require('path');

const CAPABILITIES = [
  { cap: 'clip.get', desc: '读取当前跨设备共享剪贴板内容', args: {} },
  { cap: 'clip.set', desc: '把文字写入目标设备剪贴板（target=all 时广播全部在线设备）', args: { text: 'string (required)', broadcast: 'boolean (optional)' } },
  { cap: 'url.open', desc: '在目标设备上打开链接（支持跨端 Handoff）', args: { url: 'string (optional; 留空时自动接力)' } },
  { cap: 'media.status', desc: '读取目标设备当前媒体播放状态与音量', args: {} },
  { cap: 'media.control', desc: '控制目标设备媒体播放与音量', args: { cmd: 'play_pause|play|pause|prev|next|vol_up|vol_down|mute|set_volume', value: 'number (set_volume)' } },
  { cap: 'ui.read', desc: '读取目标安卓设备屏幕控件树', args: { all: 'boolean', bg: 'boolean' } },
  { cap: 'ui.tap', desc: '点击目标设备控件或坐标', args: { text: 'string', id: 'string', desc: 'string', x: 'number', y: 'number', long: 'boolean', bg: 'boolean' } },
  { cap: 'ui.input', desc: '向目标设备输入框输入文字', args: { value: 'string (required)', text: 'string', id: 'string', enter: 'boolean', bg: 'boolean' } },
  { cap: 'ui.key', desc: '发送系统按键', args: { key: 'back|home|recents|notifications|quick|power|lock', bg: 'boolean' } },
  { cap: 'ui.swipe', desc: '在目标设备屏幕滑动', args: { x1: 'number', y1: 'number', x2: 'number', y2: 'number', ms: 'number', bg: 'boolean' } },
  { cap: 'app.open', desc: '按包名启动 App', args: { pkg: 'string (required)', bg: 'boolean' } },
  { cap: 'app.mirror', desc: '单应用独立虚拟屏投屏（不抢占手机主屏）', args: { pkg: 'string (required)', size: 'string (optional)' } },
  { cap: 'device.mirror', desc: '打开整机 scrcpy 投屏窗口', args: {} },
  { cap: 'device.ring', desc: '让目标设备响铃找回', args: {} },
  { cap: 'device.shell', desc: '在目标安卓设备执行 adb shell 命令', args: { cmd: 'string (required)' } },
];

// 1. 归一化设备模型：把 starlink / adb / tailscale / reach 的异构字段收口为唯一真相
function normalizeDevice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sl = raw.starlink && typeof raw.starlink === 'object' ? raw.starlink : null;
  const adb = raw.adb && typeof raw.adb === 'object' ? raw.adb : null;
  const ts = raw.tailscale && typeof raw.tailscale === 'object' ? raw.tailscale : null;
  const reach = raw.reach && typeof raw.reach === 'object' ? raw.reach : null;
  const ls = raw.localsend && typeof raw.localsend === 'object' ? raw.localsend : null;
  const devInfo = raw.device && typeof raw.device === 'object' ? raw.device : null;

  const usbOk = !!(adb && (adb.usb || (adb.state === 'connected' && adb.via === 'usb')));
  const wadbOk = !!(adb && (adb.wifi || (adb.state === 'connected' && adb.via !== 'usb')));
  const lanOk = !!((sl && sl.online && sl.via === 'lan') || (reach && reach.channels && reach.channels.some(c => c.via === 'lan' && c.ok)));
  const tsOk = !!(ts && ts.online);
  const slOnline = !!(sl && sl.online);
  const adbOnline = !!(adb && (adb.state === 'connected' || adb.online));

  const routes = {
    usb: { ok: usbOk, detail: (adb && adb.usb) || null },
    lan: { ok: lanOk, host: (sl && sl.via === 'lan' && sl.address) || (reach && reach.via === 'lan' && reach.host) || null, latencyMs: (reach && reach.via === 'lan' && reach.ms != null) ? reach.ms : null },
    wadb: { ok: wadbOk, detail: (adb && adb.wifi) || null },
    tailscale: { ok: tsOk, host: (ts && ts.ip) || null, path: (ts && ts.path) || null, latencyMs: (ts && ts.latencyMs != null) ? ts.latencyMs : null },
  };

  let bestRoute = null;
  if (raw.self) {
    bestRoute = { via: 'local', label: '本机', host: '127.0.0.1', latencyMs: 0 };
  } else if (slOnline) {
    bestRoute = { via: sl.via || 'starlink', label: sl.viaLabel || '星链', host: sl.address || null, latencyMs: (reach && reach.via === sl.via && reach.ms != null) ? reach.ms : null };
  } else if (usbOk) {
    bestRoute = { via: 'usb', label: '有线 ADB', host: adb.usb || adb.serial || null, latencyMs: 1 };
  } else if (reach && reach.online) {
    bestRoute = { via: reach.via || 'lan', label: reach.label || reach.via || '在线', host: reach.host || null, latencyMs: reach.ms != null ? reach.ms : null };
  } else if (tsOk) {
    bestRoute = { via: 'tailscale', label: ts.path === 'relay' ? 'Tailscale 中继' : 'Tailscale 直连', host: ts.ip || null, latencyMs: ts.latencyMs != null ? ts.latencyMs : null };
  }

  const online = !!(raw.self || slOnline || adbOnline || tsOk || (reach && reach.online) || (ls && ls.online));
  const batteryLevel = (adb && adb.battery != null) ? adb.battery : (devInfo && devInfo.battery != null ? devInfo.battery : null);
  const charging = (adb && adb.charging != null) ? adb.charging : (devInfo && devInfo.charging != null ? devInfo.charging : null);

  const caps = [];
  if (slOnline || raw.self) caps.push('clip.get', 'clip.set');
  if (slOnline) caps.push('device.ring', 'files.send');
  if (adbOnline || slOnline) caps.push('url.open', 'ui.read', 'ui.tap', 'ui.input', 'ui.key', 'ui.swipe', 'app.open', 'screen.capture');
  if (adbOnline) caps.push('media.status', 'media.control', 'app.mirror', 'device.mirror', 'device.shell');

  return {
    id: raw.id,
    name: raw.name || raw.id,
    type: raw.type || ((ts && ts.os === 'android') || adb ? 'android' : 'pc'),
    self: !!raw.self,
    online,
    bestRoute,
    routes,
    links: {
      starlink: slOnline,
      adb: adbOnline,
      tailscale: tsOk,
      localsend: !!(ls && ls.online),
    },
    battery: batteryLevel != null ? { level: batteryLevel, charging } : null,
    screen: (adb && adb.screen) || null,
    foregroundApp: (adb && adb.app) || null,
    media: (adb && adb.media) || null,
    capabilities: caps,
  };
}

function normalizeAllDevices(state) {
  const devs = (state && state.devices) || {};
  return Object.values(devs).map(normalizeDevice).filter(Boolean);
}

// 2. 细粒度 Topic 事件总线（基于状态快照增量 diff，也支持外部直接 emit）
class EventBus {
  constructor() {
    this.clients = new Set();
    this.seq = 0;
    this.prev = null;
  }

  subscribe(res, topics) {
    const set = (!topics || topics.includes('all') || topics.includes('*')) ? null : new Set(topics);
    const client = { res, topics: set };
    this.clients.add(client);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ ts: Date.now(), topics: set ? [...set] : ['all'] })}\n\n`);
    const ka = setInterval(() => { try { res.write(': keepalive\n\n'); } catch (e) {} }, 25000);
    if (ka.unref) ka.unref();
    res.on('close', () => { clearInterval(ka); this.clients.delete(client); });
  }

  emit(type, payload) {
    if (!this.clients.size) return;
    const topic = String(type).split('.')[0];
    this.seq += 1;
    const frame = `id: ${this.seq}\nevent: ${type}\ndata: ${JSON.stringify(Object.assign({ ts: Date.now(), type }, payload))}\n\n`;
    for (const c of this.clients) {
      if (c.topics && !c.topics.has(topic) && !c.topics.has(type)) continue;
      try { c.res.write(frame); } catch (e) { this.clients.delete(c); }
    }
  }

  onState(state) {
    if (!state || typeof state !== 'object') return;
    const curDevs = {};
    for (const d of normalizeAllDevices(state)) curDevs[d.id] = d;

    const slNote = (state.adapters && state.adapters.starlink && state.adapters.starlink.note) || {};
    const notifs = Array.isArray(slNote.notifs) ? slNote.notifs : [];
    const topNotifKey = notifs[0] ? `${notifs[0].id || ''}|${notifs[0].ts || ''}|${notifs[0].title || ''}` : '';

    const clipNote = (state.adapters && state.adapters.clip && state.adapters.clip.note) || {};
    const clipSig = clipNote.lastText || (Array.isArray(clipNote.history) && clipNote.history[0] && clipNote.history[0].text) || '';

    const snap = { devs: curDevs, topNotifKey, clipSig };
    if (!this.prev) { this.prev = snap; return; }

    for (const [id, d] of Object.entries(curDevs)) {
      const p = this.prev.devs[id];
      if (!p) {
        if (d.online) this.emit('device.online', { device: id, name: d.name, bestRoute: d.bestRoute });
        continue;
      }
      if (d.online !== p.online) {
        this.emit(d.online ? 'device.online' : 'device.offline', { device: id, name: d.name, bestRoute: d.bestRoute });
      }
      if (d.foregroundApp !== p.foregroundApp && d.foregroundApp) {
        this.emit('device.app_changed', { device: id, name: d.name, app: d.foregroundApp });
      }
      if ((d.battery && d.battery.level) !== (p.battery && p.battery.level) && d.battery) {
        this.emit('device.battery', { device: id, name: d.name, battery: d.battery });
      }
      const mNow = JSON.stringify(d.media || null);
      const mOld = JSON.stringify(p.media || null);
      if (mNow !== mOld) {
        this.emit('media.changed', { device: id, name: d.name, media: d.media });
      }
    }

    if (topNotifKey && topNotifKey !== this.prev.topNotifKey && notifs[0]) {
      this.emit('notif.received', { notif: notifs[0] });
    }
    if (clipSig && clipSig !== this.prev.clipSig) {
      this.emit('clip.changed', { preview: String(clipSig).slice(0, 200) });
    }
    this.prev = snap;
  }
}

const bus = new EventBus();

// 3. 统一能力调用（Capability RPC）
async function invokeCapability(hub, deviceId, cap, args = {}) {
  if (!cap) throw new Error('缺少 cap 参数');
  const a = Object.assign({}, args, deviceId && deviceId !== 'all' ? { device: deviceId } : {});

  // 透传兜底：raw:<adapter>.<action>
  if (cap.startsWith('raw:')) {
    const rest = cap.slice(4);
    const dot = rest.indexOf('.');
    if (dot < 1) throw new Error('raw 能力格式应为 raw:<adapter>.<action>');
    return hub.action(rest.slice(0, dot), rest.slice(dot + 1), a);
  }

  switch (cap) {
    case 'clip.get': {
      const clip = hub.adapter('clip');
      if (!clip) throw new Error('clip 适配器未启用');
      return { text: (clip.cur && clip.cur.text) || '', at: (clip.cur && clip.cur.at) || null };
    }
    case 'clip.set': {
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('text 不能为空');
      if (deviceId === 'all' || args.broadcast) {
        const clip = hub.adapter('clip');
        if (!clip || !clip.set) throw new Error('clip 适配器未启用');
        clip.cur = null;
        clip.set(text, 'v1');
        return { ok: true, target: 'all', bytes: Buffer.byteLength(text, 'utf8') };
      }
      try {
        return await hub.action('starlink', 'shareText', { device: deviceId, text });
      } catch (e) {
        return await hub.action('clip', 'sendTo', { device: deviceId, text });
      }
    }
    case 'url.open': {
      const dev = normalizeDevice((hub.state && hub.state.devices && hub.state.devices[deviceId]) || null);
      if (dev && dev.self) {
        return hub.action('handoff', 'toPc', { url: args.url });
      }
      if (args.url && hub.adapter('adb')) {
        return hub.action('adb', 'openUrl', { device: deviceId, url: args.url });
      }
      return hub.action('handoff', 'toPhone', { device: deviceId, url: args.url });
    }
    case 'media.status':
      return hub.action('island', 'status', {});
    case 'media.control':
      return hub.action('island', 'control', a);
    case 'ui.read':
      return hub.action('ctl', 'ui', a);
    case 'ui.tap':
      return hub.action('ctl', 'tap', a);
    case 'ui.input':
      return hub.action('ctl', 'input', a);
    case 'ui.key':
      return hub.action('ctl', 'key', a);
    case 'ui.swipe':
      return hub.action('ctl', 'swipe', a);
    case 'app.open':
      return hub.action('ctl', 'open', a);
    case 'app.mirror':
      return hub.action('adb', 'mirrorApp', a);
    case 'device.mirror':
      return hub.action('adb', 'mirror', { device: deviceId });
    case 'device.ring':
      return hub.action('starlink', 'ring', { device: deviceId });
    case 'device.shell':
      return hub.action('adb', 'shell', { device: deviceId, cmd: args.cmd });
    default:
      throw new Error('未知能力：' + cap + '（可查 GET /v1/capabilities）');
  }
}

function sendJson(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Starry-Token, X-Starry',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > limit) { req.destroy(); reject(new Error('请求体过大')); }
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, limit = 50 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', c => {
      total += c.length;
      if (total > limit) { req.destroy(); return reject(new Error('文件超过 50MB 限制')); }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function checkAuth(auth, req, u) {
  const ip = auth.clientIp ? auth.clientIp(req) : String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (auth.allowed && auth.allowed(ip, req)) return true;
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (bearer && auth.keyOk && auth.keyOk(bearer)) return true;
  if (auth.cookieOk && auth.cookieOk(req)) return true;
  const tok = auth.token ? auth.token() : '';
  if (tok && (req.headers['x-starry-token'] === tok || u.searchParams.get('k') === tok)) return true;
  return false;
}

// 统一路由入口：hub.js 只需 1 行转发
async function route(hub, auth, req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Starry-Token, X-Starry',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    return res.end();
  }

  const u = new URL(req.url, 'http://x');
  if (!checkAuth(auth, req, u)) {
    return sendJson(res, 401, { ok: false, error: '未授权：请提供 Authorization: Bearer <secret> 或 X-Starry-Token' });
  }

  const p = u.pathname.replace(/\/+$/, '') || '/v1';
  try {
    // 发现首页
    if (req.method === 'GET' && p === '/v1') {
      return sendJson(res, 200, {
        ok: true,
        version: 'v1',
        endpoints: {
          devices: 'GET /v1/devices',
          device: 'GET /v1/devices/:id',
          events: 'GET /v1/events?topics=device,media,clip,notif',
          capabilities: 'GET /v1/capabilities',
          invoke: 'POST /v1/devices/:id/invoke',
          screen: 'GET /v1/devices/:id/screen?width=900&bg=0',
          files: 'POST /v1/devices/:id/files?name=<filename>',
        },
      });
    }

    // 管道 1：身份与路由
    if (req.method === 'GET' && p === '/v1/devices') {
      return sendJson(res, 200, { ok: true, ts: Date.now(), devices: normalizeAllDevices(hub.state) });
    }
    let m;
    if (req.method === 'GET' && (m = p.match(/^\/v1\/devices\/([^/]+)$/))) {
      const id = decodeURIComponent(m[1]);
      const raw = hub.state && hub.state.devices && hub.state.devices[id];
      if (!raw) return sendJson(res, 404, { ok: false, error: '找不到设备：' + id });
      return sendJson(res, 200, { ok: true, ts: Date.now(), device: normalizeDevice(raw) });
    }

    // 管道 2：状态与事件总线（SSE）
    if (req.method === 'GET' && p === '/v1/events') {
      const rawTopics = (u.searchParams.get('topics') || 'all').split(',').map(s => s.trim()).filter(Boolean);
      return bus.subscribe(res, rawTopics);
    }

    // 管道 3：动作调用（Capability RPC）
    if (req.method === 'GET' && p === '/v1/capabilities') {
      return sendJson(res, 200, { ok: true, capabilities: CAPABILITIES });
    }
    if (req.method === 'POST' && (m = p.match(/^\/v1\/devices\/([^/]+)\/invoke$/))) {
      const id = decodeURIComponent(m[1]);
      const body = await readJsonBody(req);
      const cap = body.cap || body.capability;
      const result = await invokeCapability(hub, id, cap, body.args || {});
      return sendJson(res, 200, { ok: true, device: id, cap, result });
    }

    // 管道 4A：原生二进制截屏流（直接返 image/jpeg 或 image/png）
    if (req.method === 'GET' && (m = p.match(/^\/v1\/devices\/([^/]+)\/screen$/))) {
      const id = decodeURIComponent(m[1]);
      const width = Math.min(2400, Math.max(240, Number(u.searchParams.get('width') || 900) || 900));
      const bg = u.searchParams.get('bg') === '1' || u.searchParams.get('bg') === 'true';
      let buf = null, mime = 'image/jpeg', via = 'adb';
      if (hub.adapter('ctl')) {
        const r = await hub.action('ctl', 'shot', { device: id, width, bg });
        via = (r && r.via) || 'ctl';
        if (r && r.result && r.result.png) { buf = Buffer.from(r.result.png, 'base64'); mime = 'image/png'; }
        else if (r && typeof r.result === 'string') { buf = Buffer.from(r.result, 'base64'); mime = 'image/jpeg'; }
      }
      if (!buf) {
        const b64 = await hub.action('adb', 'screencap', { device: id });
        buf = Buffer.from(b64, 'base64');
        mime = 'image/png';
        via = 'adb';
      }
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': buf.length,
        'Cache-Control': 'no-store',
        'X-Starry-Device': id,
        'X-Starry-Via': via,
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(buf);
    }

    // 管道 4B：原生二进制文件推送（自动选路：星链优先，回落 ADB push）
    if (req.method === 'POST' && (m = p.match(/^\/v1\/devices\/([^/]+)\/files$/))) {
      const id = decodeURIComponent(m[1]);
      const safeName = path.basename(u.searchParams.get('name') || ('blob_' + Date.now() + '.bin')).replace(/[^\w.\-\u4e00-\u9fa5]/g, '_');
      const buf = await readRawBody(req);
      if (!buf.length) return sendJson(res, 400, { ok: false, error: '文件内容为空' });
      const tmpDir = path.join(os.tmpdir(), 'starry-v1-blobs');
      fs.mkdirSync(tmpDir, { recursive: true });
      const tmpFile = path.join(tmpDir, `${Date.now()}_${safeName}`);
      fs.writeFileSync(tmpFile, buf);
      let via = 'starlink', detail = null;
      try {
        try {
          detail = await hub.action('starlink', 'shareFile', { device: id, file: tmpFile });
        } catch (slErr) {
          const adb = hub.adapter('adb');
          if (!adb) throw slErr;
          const serial = adb.need(id);
          const remotePath = '/sdcard/Download/' + safeName;
          const r = await adb.adb(['-s', serial, 'push', tmpFile, remotePath], { timeoutMs: 30000 });
          if (r.code !== 0) throw new Error('ADB 推送失败：' + (r.out || r.err || ''));
          via = 'adb';
          detail = remotePath;
        }
        return sendJson(res, 200, { ok: true, device: id, name: safeName, bytes: buf.length, via, detail });
      } finally {
        setTimeout(() => { try { fs.unlinkSync(tmpFile); } catch (e) {} }, 15000);
      }
    }

    return sendJson(res, 404, { ok: false, error: '未找到 v1 接口：' + p });
  } catch (e) {
    return sendJson(res, 400, { ok: false, error: e.message || String(e) });
  }
}

module.exports = {
  CAPABILITIES,
  normalizeDevice,
  normalizeAllDevices,
  EventBus,
  bus,
  onState: (s) => bus.onState(s),
  emit: (type, payload) => bus.emit(type, payload),
  invokeCapability,
  route,
};
