// 群星「主机模式（Host Mode · 常驻固定 IP / 域名）」核心引擎（零第三方依赖）
// 职责：
//   1. 三态角色配置管理（standalone 独立 / host 常驻主机 / satellite 卫星节点），持久化至 data/host.json（不入库）
//   2. 显式双地址模型（internalUrl 局域网直连 + publicUrl 常驻外网，规避 Hairpin NAT）
//   3. 独立可吊销设备 Token（data/device_tokens.json，仅存 SHA-256 哈希，不落明文）
//   4. 公网防爆破登录限流 + 反代（Caddy/Nginx）真实来源安全解析 + 密码表单登录页
//   5. 一键连通性自检（同时测 HTTP/HTTPS 面板端口与星链固定 TCP 端口延迟）
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const crypto = require('crypto');

const ROLES = ['standalone', 'host', 'satellite'];
const ALL_SHARE_SCOPES = ['music', 'notebook', 'vocab', 'marks', 'study', 'keys', 'deck', 'voice'];
const DEFAULT_SHARE_SCOPES = ['music', 'notebook', 'vocab', 'marks', 'voice'];
const TOKEN_SCOPES = ['full', 'satellite', 'mcp', 'device', 'readonly'];

const SCOPE_MATRIX = {
  full: new Set(['full', 'satellite', 'mcp', 'device', 'readonly']),
  satellite: new Set(['satellite', 'device', 'readonly']),
  mcp: new Set(['mcp', 'readonly']),
  device: new Set(['device', 'readonly']),
  readonly: new Set(['readonly']),
};

function hostFile(root) {
  return path.join(root, 'data', 'host.json');
}

function tokensFile(root) {
  return path.join(root, 'data', 'device_tokens.json');
}

function detectHeadless() {
  if (process.env.STARRY_HEADLESS === '1') return true;
  if (process.env.STARRY_HEADLESS === '0') return false;
  return process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

/** 归一化 HTTP/HTTPS 基址：支持 https://domain、http://ip:port 或裸 host:port（自动补 http://） */
function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
    if (!/^https?:\/\//i.test(s)) throw new Error('地址只支持 http:// 或 https:// 协议：' + s);
    let u;
    try { u = new URL(s); } catch (e) { throw new Error('无效的地址格式：' + s); }
    if (!u.hostname) throw new Error('地址缺少主机名：' + s);
    return u.origin + (u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '');
  }
  if (/\s/.test(s)) throw new Error('地址不能包含空白字符：' + s);
  let u;
  try { u = new URL('http://' + s); } catch (e) { throw new Error('无效的主机地址：' + s); }
  if (!u.hostname) throw new Error('地址缺少主机名：' + s);
  return u.origin;
}

/** 解析星链固定端点（支持 IPv4 / 域名 / [IPv6] + 可选端口，默认 1716） */
function normalizeStarlinkEndpoint(hostRaw, portRaw) {
  let h = String(hostRaw || '').trim();
  let p = portRaw !== undefined && portRaw !== '' && portRaw !== null ? Number(portRaw) : 1716;
  if (h) {
    h = h.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim();
    const mIpv6 = h.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (mIpv6) {
      h = mIpv6[1];
      if (mIpv6[2]) p = Number(mIpv6[2]);
    } else if (/^[^:\s]+:\d+$/.test(h)) {
      const idx = h.lastIndexOf(':');
      p = Number(h.slice(idx + 1));
      h = h.slice(0, idx);
    }
    if (!h || /\s/.test(h) || /[^\w.\-:]/.test(h)) {
      throw new Error('星链固定地址格式不合法：' + hostRaw);
    }
  }
  if (!Number.isInteger(p) || p < 0 || p > 65535) {
    throw new Error('星链端口必须在 0–65535 之间（0 表示自动分配 1716–1764）');
  }
  return { host: h, port: p };
}

function normalizeShareScopes(list) {
  if (!Array.isArray(list)) return DEFAULT_SHARE_SCOPES.slice();
  const out = [];
  for (const x of list) {
    const k = String(x || '').trim().toLowerCase();
    if (ALL_SHARE_SCOPES.includes(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

function readRawCfg(root, fallbackCfg = null) {
  const base = (fallbackCfg && fallbackCfg.host && typeof fallbackCfg.host === 'object') ? fallbackCfg.host : {};
  let disk = {};
  try {
    const f = hostFile(root);
    if (fs.existsSync(f)) {
      const parsed = JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') disk = parsed;
    }
  } catch (e) {}
  const m = Object.assign({}, base, disk);
  const role = ROLES.includes(m.role) ? m.role : 'standalone';
  let publicUrl = '';
  let internalUrl = '';
  try { publicUrl = normalizeUrl(m.publicUrl || ''); } catch (e) { publicUrl = ''; }
  try { internalUrl = normalizeUrl(m.internalUrl || ''); } catch (e) { internalUrl = ''; }
  let slHost = '';
  let slPort = 1716;
  try {
    const ep = normalizeStarlinkEndpoint(m.starlinkHost || '', m.starlinkPort !== undefined ? m.starlinkPort : 1716);
    slHost = ep.host;
    slPort = ep.port;
  } catch (e) {}
  // 未单独填写星链主机名时，如果是 host/satellite 且填了 publicUrl，自动推导出主机名作展示/兜底
  const derivedSlHost = slHost || (() => {
    if (!publicUrl) return '';
    try { return new URL(publicUrl).hostname; } catch (e) { return ''; }
  })();
  const headless = m.headless === true ? true : (m.headless === false ? false : (role === 'host' && detectHeadless()));
  return {
    role,
    name: String(m.name || '').trim() || ('群星·' + os.hostname()),
    publicUrl,
    internalUrl,
    starlinkHost: slHost,
    effectiveStarlinkHost: derivedSlHost,
    starlinkPort: slPort,
    headless,
    allowPublic: m.allowPublic !== undefined ? !!m.allowPublic : (role === 'host'),
    strictAuth: !!m.strictAuth,
    trustProxy: m.trustProxy !== undefined ? !!m.trustProxy : (role === 'host'),
    relay: m.relay !== undefined ? !!m.relay : (role === 'host'),
    shareScopes: normalizeShareScopes(m.shareScopes),
    token: String(m.token || ''),
    updatedAt: +m.updatedAt || null,
  };
}

/** 显式双地址列表：内网直连优先，常驻外网地址兜底（Home Assistant / MeshCentral 模式） */
function resolveHubUrls(cfg) {
  const out = [];
  if (cfg && cfg.internalUrl) out.push(cfg.internalUrl);
  if (cfg && cfg.publicUrl && !out.includes(cfg.publicUrl)) out.push(cfg.publicUrl);
  return out;
}

function readPublicCfg(root, fallbackCfg = null) {
  const c = readRawCfg(root, fallbackCfg);
  const tokens = listDeviceTokens(root);
  return {
    role: c.role,
    name: c.name,
    publicUrl: c.publicUrl,
    internalUrl: c.internalUrl,
    urls: resolveHubUrls(c),
    starlinkHost: c.starlinkHost,
    effectiveStarlinkHost: c.effectiveStarlinkHost,
    starlinkPort: c.starlinkPort,
    headless: c.headless,
    detectedHeadless: detectHeadless(),
    allowPublic: c.allowPublic,
    strictAuth: c.strictAuth,
    trustProxy: c.trustProxy,
    relay: c.relay,
    shareScopes: c.shareScopes,
    allShareScopes: ALL_SHARE_SCOPES,
    hasToken: !!c.token,
    activeTokens: tokens.filter(t => !t.revoked).length,
    updatedAt: c.updatedAt,
    platform: process.platform,
    hostname: os.hostname(),
  };
}

function saveCfg(root, patch = {}, fallbackCfg = null) {
  if (patch && patch.clear) {
    try { fs.unlinkSync(hostFile(root)); } catch (e) {}
    return readPublicCfg(root, fallbackCfg);
  }
  const prev = readRawCfg(root, fallbackCfg);
  const role = patch.role !== undefined ? String(patch.role || 'standalone').trim() : prev.role;
  if (!ROLES.includes(role)) throw new Error('不支持的节点角色：' + role + '（可选 standalone / host / satellite）');

  const publicUrl = patch.publicUrl !== undefined ? normalizeUrl(patch.publicUrl) : prev.publicUrl;
  const internalUrl = patch.internalUrl !== undefined ? normalizeUrl(patch.internalUrl) : prev.internalUrl;
  const slEp = normalizeStarlinkEndpoint(
    patch.starlinkHost !== undefined ? patch.starlinkHost : prev.starlinkHost,
    patch.starlinkPort !== undefined ? patch.starlinkPort : prev.starlinkPort
  );
  if (role === 'satellite' && !publicUrl && !internalUrl) {
    throw new Error('卫星模式必须至少填写一个主机地址（常驻外网地址或局域网内网地址）');
  }

  const tokenIn = patch.token !== undefined ? String(patch.token) : '';
  const token = patch.clearToken ? '' : (tokenIn !== '' ? tokenIn.trim() : prev.token);

  const rec = {
    role,
    name: patch.name !== undefined ? String(patch.name || '').trim().slice(0, 60) : prev.name,
    publicUrl,
    internalUrl,
    starlinkHost: slEp.host,
    starlinkPort: slEp.port,
    headless: patch.headless !== undefined ? !!patch.headless : prev.headless,
    allowPublic: patch.allowPublic !== undefined ? !!patch.allowPublic : (role === 'host' ? true : prev.allowPublic),
    strictAuth: patch.strictAuth !== undefined ? !!patch.strictAuth : prev.strictAuth,
    trustProxy: patch.trustProxy !== undefined ? !!patch.trustProxy : prev.trustProxy,
    relay: patch.relay !== undefined ? !!patch.relay : (role === 'host' ? true : prev.relay),
    shareScopes: patch.shareScopes !== undefined ? normalizeShareScopes(patch.shareScopes) : prev.shareScopes,
    token,
    updatedAt: Date.now(),
  };

  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const file = hostFile(root);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
  return readPublicCfg(root, fallbackCfg);
}

// ---------- 独立可吊销设备 Token（仅存 SHA-256 哈希，参考 OpenClaw / Home Assistant） ----------
const lastUsedWriteAt = new Map();

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

function readTokenRecords(root) {
  try {
    const f = tokensFile(root);
    if (!fs.existsSync(f)) return [];
    const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function writeTokenRecords(root, records) {
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const f = tokensFile(root);
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(records, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, f);
  try { fs.chmodSync(f, 0o600); } catch (e) {}
}

function publicTokenView(r) {
  return {
    id: r.id,
    name: r.name,
    scope: r.scope || 'device',
    prefix: r.prefix || 'sdt_****',
    createdAt: r.createdAt || null,
    lastUsedAt: r.lastUsedAt || null,
    revoked: !!r.revoked,
    revokedAt: r.revokedAt || null,
  };
}

function listDeviceTokens(root) {
  return readTokenRecords(root).map(publicTokenView);
}

function createDeviceToken(root, { name, scope = 'device' } = {}) {
  const cleanName = String(name || '').trim().slice(0, 60);
  if (!cleanName) throw new Error('请填写设备或客户端名称（如：Find X9 / MacBook / 云端 Claude）');
  const cleanScope = TOKEN_SCOPES.includes(scope) ? scope : 'device';
  const rawToken = 'sdt_' + crypto.randomBytes(24).toString('base64url');
  const rec = {
    id: 'tok_' + crypto.randomBytes(6).toString('hex'),
    name: cleanName,
    scope: cleanScope,
    prefix: rawToken.slice(0, 10) + '…',
    hash: sha256Hex(rawToken),
    createdAt: Date.now(),
    lastUsedAt: null,
    revoked: false,
    revokedAt: null,
  };
  const list = readTokenRecords(root);
  list.unshift(rec);
  writeTokenRecords(root, list);
  return { token: rawToken, record: publicTokenView(rec) };
}

function revokeDeviceToken(root, id) {
  const list = readTokenRecords(root);
  const hit = list.find(x => x.id === id);
  if (!hit) throw new Error('未找到该设备凭证：' + id);
  hit.revoked = true;
  hit.revokedAt = Date.now();
  writeTokenRecords(root, list);
  return publicTokenView(hit);
}

function verifyDeviceToken(root, rawToken, requiredScope = null) {
  const t = String(rawToken || '').trim();
  if (!t || !t.startsWith('sdt_') || t.length < 20) return null;
  const list = readTokenRecords(root);
  if (!list.length) return null;
  const want = Buffer.from(sha256Hex(t), 'hex');
  for (const rec of list) {
    if (rec.revoked || !rec.hash) continue;
    let got;
    try { got = Buffer.from(String(rec.hash), 'hex'); } catch (e) { continue; }
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) continue;
    if (requiredScope) {
      const allowedSet = SCOPE_MATRIX[rec.scope || 'device'] || SCOPE_MATRIX.device;
      if (!allowedSet.has(requiredScope)) return null;
    }
    const now = Date.now();
    const prevWrite = lastUsedWriteAt.get(rec.id) || 0;
    if (now - prevWrite > 60000) {
      rec.lastUsedAt = now;
      lastUsedWriteAt.set(rec.id, now);
      try { writeTokenRecords(root, list); } catch (e) {}
    }
    return publicTokenView(rec);
  }
  return null;
}

// ---------- 公网登录防爆破滑窗限流器 ----------
function createRateLimiter({ maxAttempts = 10, windowMs = 5 * 60e3, blockMs = 5 * 60e3 } = {}) {
  const store = new Map();
  function prune(now) {
    if (store.size < 200) return;
    for (const [ip, rec] of store) {
      if (rec.blockedUntil < now && now - rec.firstAt > windowMs) store.delete(ip);
    }
  }
  return {
    check(ip) {
      const now = Date.now();
      const rec = store.get(ip);
      if (!rec) return { ok: true, retryAfterSec: 0 };
      if (rec.blockedUntil > now) {
        return { ok: false, retryAfterSec: Math.ceil((rec.blockedUntil - now) / 1000) };
      }
      return { ok: true, retryAfterSec: 0 };
    },
    fail(ip) {
      const now = Date.now();
      prune(now);
      let rec = store.get(ip);
      if (!rec || now - rec.firstAt > windowMs) {
        rec = { count: 0, firstAt: now, blockedUntil: 0 };
        store.set(ip, rec);
      }
      rec.count += 1;
      if (rec.count >= maxAttempts) {
        rec.blockedUntil = now + blockMs;
      }
      return {
        remaining: Math.max(0, maxAttempts - rec.count),
        blocked: rec.blockedUntil > now,
        retryAfterSec: rec.blockedUntil > now ? Math.ceil((rec.blockedUntil - now) / 1000) : 0,
      };
    },
    reset(ip) {
      store.delete(ip);
    },
  };
}

// ---------- 反代真实来源与 HTTPS 检测 ----------
function isLocalProxyAddr(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  if (a === '::1' || a.startsWith('127.')) return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a)) return true;
  return false;
}

function clientIpOf(req, trustProxy = false) {
  const raw = String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!trustProxy || !isLocalProxyAddr(raw)) return raw;
  const xff = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim().replace(/^::ffff:/, '');
  return xff || raw;
}

function isSecureReq(req, trustProxy = false) {
  if (req && req.socket && req.socket.encrypted) return true;
  if (!trustProxy) return false;
  const raw = String((req && req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
  if (!isLocalProxyAddr(raw)) return false;
  const proto = String((req && req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

// ---------- 连通性自检（同时探测 HTTP/HTTPS 面板与星链固定 TCP 端口） ----------
function probeHttpOnce(baseUrl, token, timeoutMs = 5000) {
  return new Promise(resolve => {
    const t0 = Date.now();
    let u;
    try { u = new URL('/api/shared/_host', baseUrl.endsWith('/') ? baseUrl : baseUrl + '/'); }
    catch (e) { return resolve({ ok: false, url: baseUrl, ms: 0, msg: '地址无效：' + e.message }); }
    const mod = u.protocol === 'https:' ? https : http;
    const headers = {};
    if (token) {
      headers.Authorization = 'Bearer ' + token;
      headers['x-starry-token'] = token;
      headers.Cookie = 'starry_key=' + encodeURIComponent(token);
    }
    const opts = { method: 'GET', timeout: timeoutMs, headers };
    if (u.protocol === 'https:') opts.rejectUnauthorized = false; // 兼容内置自签名 8788 测试
    const req = mod.request(u, opts, res => {
      let body = '';
      res.on('data', c => { body += c; if (body.length > 64e3) req.destroy(); });
      res.on('end', () => {
        const ms = Date.now() - t0;
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (e) {}
        if (res.statusCode === 200 && parsed && parsed.ok !== false) {
          resolve({
            ok: true,
            url: baseUrl,
            status: res.statusCode,
            ms,
            hostRole: parsed.hostRole || null,
            instance: parsed.instance || null,
            msg: `HTTP 可达（${ms}ms${parsed.hostRole ? ' · 角色 ' + parsed.hostRole : ''}）`,
          });
        } else {
          resolve({ ok: false, url: baseUrl, status: res.statusCode, ms, msg: `HTTP ${res.statusCode}（${ms}ms）` });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, url: baseUrl, ms: Date.now() - t0, msg: 'HTTP 连接超时' }); });
    req.on('error', e => resolve({ ok: false, url: baseUrl, ms: Date.now() - t0, msg: 'HTTP 连接失败：' + e.message }));
    req.end();
  });
}

function probeTcpOnce(host, port, timeoutMs = 4000) {
  return new Promise(resolve => {
    if (!host || !port) return resolve({ ok: false, skipped: true, msg: '未填写星链固定地址' });
    const t0 = Date.now();
    const s = net.connect({ host, port, timeout: timeoutMs }, () => {
      const ms = Date.now() - t0;
      s.destroy();
      resolve({ ok: true, host, port, ms, msg: `星链 TCP ${host}:${port} 可达（${ms}ms）` });
    });
    s.once('timeout', () => { s.destroy(); resolve({ ok: false, host, port, ms: Date.now() - t0, msg: `星链 TCP ${host}:${port} 超时` }); });
    s.once('error', e => { s.destroy(); resolve({ ok: false, host, port, ms: Date.now() - t0, msg: `星链 TCP ${host}:${port} 不通：${e.message}` }); });
  });
}

async function testHostConnection(root, draft = {}, fallbackCfg = null) {
  const prev = readRawCfg(root, fallbackCfg);
  const urls = [];
  const inRaw = draft.internalUrl !== undefined ? draft.internalUrl : prev.internalUrl;
  const pubRaw = draft.publicUrl !== undefined ? draft.publicUrl : prev.publicUrl;
  try { const u = normalizeUrl(inRaw); if (u) urls.push({ kind: 'internal', url: u }); } catch (e) { return { ok: false, msg: e.message }; }
  try { const u = normalizeUrl(pubRaw); if (u && !urls.some(x => x.url === u)) urls.push({ kind: 'public', url: u }); } catch (e) { return { ok: false, msg: e.message }; }

  let slEp;
  try {
    slEp = normalizeStarlinkEndpoint(
      draft.starlinkHost !== undefined ? draft.starlinkHost : prev.starlinkHost,
      draft.starlinkPort !== undefined ? draft.starlinkPort : prev.starlinkPort
    );
  } catch (e) { return { ok: false, msg: e.message }; }
  if (!slEp.host && urls.length) {
    try { slEp.host = new URL(urls[urls.length - 1].url).hostname; } catch (e) {}
  }

  const token = (draft.token !== undefined && String(draft.token).trim() !== '')
    ? String(draft.token).trim()
    : (prev.token || String(((fallbackCfg || {}).beacon || {}).secret || ''));

  const httpResults = await Promise.all(urls.map(async item => Object.assign({ kind: item.kind }, await probeHttpOnce(item.url, token))));
  const starlinkResult = slEp.host && slEp.port > 0
    ? await probeTcpOnce(slEp.host, slEp.port)
    : { ok: false, skipped: true, msg: '未配置星链固定端口' };

  const httpOk = httpResults.some(r => r.ok);
  const ok = httpOk || (starlinkResult.ok && !urls.length);
  const parts = httpResults.map(r => `[${r.kind === 'internal' ? '内网' : '外网'}] ${r.msg}`);
  if (!starlinkResult.skipped) parts.push(starlinkResult.msg);
  return {
    ok,
    http: httpResults,
    starlink: starlinkResult,
    msg: parts.join(' ｜ ') || '请先填写至少一个主机地址',
  };
}

// ---------- 登录页（支持 POST 表单提交，避免口令明文进 URL / 反代日志） ----------
function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderLoginPage({ err = '', next = '/', hostName = '群星 Constellation', isHttps = false } = {}) {
  const safeNext = String(next || '/').startsWith('/') && !String(next || '').startsWith('//') ? String(next) : '/';
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(hostName)} · 登录</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 20% 20%,#1c1938,#0a0c18 70%);color:#eef1fb;font:14px/1.6 system-ui,-apple-system,sans-serif}
.card{width:min(92vw,390px);background:rgba(22,26,48,.88);border:1px solid rgba(201,167,255,.26);border-radius:18px;padding:24px;box-shadow:0 20px 60px rgba(0,0,0,.45)}
h1{font-size:19px;margin:0 0 6px;letter-spacing:.06em}h1 span{color:#c9a7ff}
.sub{font-size:12.5px;color:#99a2c4;margin-bottom:16px}
.err{background:rgba(255,112,112,.15);border:1px solid rgba(255,112,112,.4);color:#ffb4b4;padding:9px 11px;border-radius:10px;margin-bottom:12px;font-size:12.5px}
.warn{background:rgba(255,215,122,.1);border:1px solid rgba(255,215,122,.32);color:#ffd98a;padding:8px 10px;border-radius:10px;margin-bottom:12px;font-size:12px}
input{width:100%;box-sizing:border-box;padding:11px 12px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:rgba(9,12,24,.85);color:#fff;font:inherit;margin-bottom:12px;outline:none}
input:focus{border-color:#c9a7ff}
button{width:100%;padding:11px;border-radius:10px;border:1px solid rgba(201,167,255,.5);background:linear-gradient(135deg,rgba(155,116,255,.45),rgba(104,160,255,.35));color:#fff;font:inherit;font-weight:600;cursor:pointer}
.foot{margin-top:12px;font-size:11.5px;color:#7f88aa;text-align:center}
</style></head><body><div class="card">
<h1>✦ <span>${escHtml(hostName)}</span></h1>
<div class="sub">输入群星主口令（beacon.secret）或该设备的独立凭证（sdt_…）进入面板</div>
${!isHttps ? '<div class="warn">当前为明文 HTTP 连接。若经公网访问，建议配合 Caddy/Nginx 反代 HTTPS 或使用内置 8788 TLS 端口。</div>' : ''}
${err ? `<div class="err">${escHtml(err)}</div>` : ''}
<form method="POST" action="/login">
  <input type="hidden" name="next" value="${escHtml(safeNext)}">
  <input type="password" name="key" placeholder="口令或独立设备凭证" autocomplete="current-password" required autofocus>
  <button type="submit">验证并进入群星</button>
</form>
<div class="foot">已启用滑动窗口防爆破保护 · Cookie 仅本域 HttpOnly 有效</div>
</div></body></html>`;
}

module.exports = {
  ROLES,
  ALL_SHARE_SCOPES,
  DEFAULT_SHARE_SCOPES,
  TOKEN_SCOPES,
  hostFile,
  tokensFile,
  detectHeadless,
  normalizeUrl,
  normalizeStarlinkEndpoint,
  normalizeShareScopes,
  readRawCfg,
  readPublicCfg,
  saveCfg,
  resolveHubUrls,
  listDeviceTokens,
  createDeviceToken,
  revokeDeviceToken,
  verifyDeviceToken,
  createRateLimiter,
  clientIpOf,
  isSecureReq,
  testHostConnection,
  renderLoginPage,
};
