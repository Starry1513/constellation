// 通用 WebDAV 云同步客户端（支持 Koofr / 坚果云 / Nextcloud / Alist / NAS / 任意标准 WebDAV）
// 配置读取优先级：
//   1. data/webdav.json        （推荐：通过群星「设置 → WebDAV 云同步」图形化管理，不进 Git）
//   2. data/koofr.json         （向后兼容旧版手动配置）
//   3. ../adb/usage/cloud.json （向后兼容 Windows 托盘 DPAPI 加密配置）
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
const cache = new Map();

const PRESETS = [
  { id: 'koofr', name: 'Koofr', url: 'https://app.koofr.net/dav/Koofr', hint: '使用 Koofr 邮箱 + 应用专用密码（Preferences → Password）' },
  { id: 'nutstore', name: '坚果云', url: 'https://dav.jianguoyun.com/dav/', hint: '使用坚果云账号 + 第三方应用密码（账户信息 → 安全选项）' },
  { id: 'nextcloud', name: 'Nextcloud', url: 'https://你的域名/remote.php/dav/files/用户名/', hint: '填 Nextcloud 完整 WebDAV 路径 + 应用密码' },
  { id: 'alist', name: 'Alist / NAS', url: 'http://192.168.1.2:5244/dav/', hint: '支持局域网 HTTP 或 Tailscale / 公网 HTTPS WebDAV' },
  { id: 'infini', name: 'InfiniCLOUD', url: 'https://你的节点.teracloud.jp/dav/', hint: '在 InfiniCLOUD My Page 开启 Apps Connection 获取地址与密码' },
  { id: 'custom', name: '自定义', url: '', hint: '任意兼容 WebDAV（PROPFIND / GET / PUT / MKCOL）的服务' }
];

function webdavFile(root) {
  return path.join(root, 'data', 'webdav.json');
}

function decryptPass(pass) {
  const s = String(pass || '');
  if (s.length > 100 && /^[0-9a-f]+$/i.test(s)) {
    let dec = cache.get(s);
    if (dec === undefined) {
      dec = '';
      if (WIN) {
        const ps = "$s=ConvertTo-SecureString $env:STARRY_P;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);" +
          "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b))";
        const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
          { windowsHide: true, encoding: 'utf8', timeout: 20000, env: Object.assign({}, process.env, { STARRY_P: s }) });
        dec = r.status === 0 ? String(r.stdout || '') : '';
      }
      cache.set(s, dec);
    }
    return dec;
  }
  return s;
}

function normalizeBaseDir(d) {
  const clean = String(d == null ? '群星' : d).trim().replace(/^\/+|\/+$/g, '');
  return clean;
}

function readRawCfg(root) {
  const candidates = [
    { source: 'webdav.json', file: webdavFile(root) },
    { source: 'koofr.json', file: path.join(root, 'data', 'koofr.json') },
    { source: 'cloud.json', file: path.join(path.dirname(root), 'adb', 'usage', 'cloud.json') }
  ];
  for (const item of candidates) {
    try {
      if (!fs.existsSync(item.file)) continue;
      const c = JSON.parse(fs.readFileSync(item.file, 'utf8').replace(/^\uFEFF/, ''));
      if (!c || typeof c !== 'object') continue;
      const pass = decryptPass(c.pass);
      return {
        source: item.source,
        enabled: c.enabled !== false,
        provider: String(c.provider || (item.source === 'webdav.json' ? 'custom' : 'koofr')),
        url: String(c.url || '').trim(),
        user: String(c.user || '').trim(),
        pass,
        baseDir: normalizeBaseDir(c.baseDir),
        autoPullOnBg: c.autoPullOnBg !== false,
        autoSyncMin: Number.isFinite(+c.autoSyncMin) ? Math.max(0, Math.min(120, Math.round(+c.autoSyncMin))) : 10,
        updatedAt: +c.updatedAt || null
      };
    } catch (e) {}
  }
  return null;
}

/** 返回可用于实际同步的生效配置；若未配置、缺少字段或被用户关闭则返回 null */
function readCfg(root) {
  const c = readRawCfg(root);
  if (!c || !c.enabled || !c.url || !c.user || !c.pass) return null;
  return c;
}

/** 返回给前端设置页的脱敏配置（绝不返回明文密码） */
function readPublicCfg(root) {
  const c = readRawCfg(root);
  if (!c) {
    return {
      configured: false,
      enabled: true,
      provider: 'custom',
      url: '',
      user: '',
      hasPass: false,
      baseDir: '群星',
      autoPullOnBg: true,
      autoSyncMin: 10,
      source: null,
      presets: PRESETS
    };
  }
  return {
    configured: !!(c.url && c.user && c.pass),
    enabled: !!c.enabled,
    provider: c.provider,
    url: c.url,
    user: c.user,
    hasPass: !!c.pass,
    baseDir: c.baseDir,
    autoPullOnBg: c.autoPullOnBg !== false,
    autoSyncMin: c.autoSyncMin,
    updatedAt: c.updatedAt,
    source: c.source,
    presets: PRESETS
  };
}

/** 保存通用 WebDAV 配置到 data/webdav.json（密码留空时自动沿用旧密码） */
function saveCfg(root, patch = {}) {
  const prev = readRawCfg(root) || {};
  if (patch.clear) {
    try { fs.unlinkSync(webdavFile(root)); } catch (e) {}
    return readPublicCfg(root);
  }
  const url = patch.url !== undefined ? String(patch.url || '').trim() : String(prev.url || '').trim();
  if (url && !/^https?:\/\/\S+/i.test(url)) {
    throw new Error('WebDAV 地址必须以 http:// 或 https:// 开头');
  }
  const user = patch.user !== undefined ? String(patch.user || '').trim() : String(prev.user || '').trim();
  const passIn = patch.pass !== undefined ? String(patch.pass) : '';
  const pass = patch.clearPass ? '' : (passIn !== '' ? passIn : String(prev.pass || ''));
  const enabled = patch.enabled !== undefined ? !!patch.enabled : (prev.enabled !== false);
  const provider = patch.provider !== undefined ? String(patch.provider || 'custom').trim() : (prev.provider || 'custom');
  const baseDir = patch.baseDir !== undefined ? normalizeBaseDir(patch.baseDir) : normalizeBaseDir(prev.baseDir);
  const autoPullOnBg = patch.autoPullOnBg !== undefined ? !!patch.autoPullOnBg : (prev.autoPullOnBg !== false);
  const autoSyncMin = patch.autoSyncMin !== undefined
    ? Math.max(0, Math.min(120, Math.round(Number(patch.autoSyncMin) || 0)))
    : (Number.isFinite(+prev.autoSyncMin) ? +prev.autoSyncMin : 10);

  const rec = { enabled, provider, url, user, pass, baseDir, autoPullOnBg, autoSyncMin, updatedAt: Date.now() };
  const dir = path.join(root, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const file = webdavFile(root);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (e) {}
  return readPublicCfg(root);
}

/** 把相对路径中的默认前缀「群星」按用户设置的 baseDir 映射 */
function mapRelPath(rel, baseDir) {
  const parts = String(rel || '').split('/').filter(Boolean);
  const bd = normalizeBaseDir(baseDir);
  if (parts[0] === '群星') {
    const rest = parts.slice(1);
    return (bd ? bd.split('/').filter(Boolean) : []).concat(rest);
  }
  return (bd ? bd.split('/').filter(Boolean) : []).concat(parts);
}

function rawDav(cfg, method, rel, body, extraHeaders, timeoutMs = 30000) {
  if (!cfg || !cfg.url || !cfg.user || !cfg.pass) {
    return Promise.reject(new Error('未配置 WebDAV 同步（请在「设置 → WebDAV 云同步」填写）'));
  }
  const base = cfg.url.endsWith('/') ? cfg.url : cfg.url + '/';
  const segs = rel ? (cfg.rawPath ? String(rel).split('/').filter(Boolean) : mapRelPath(rel, cfg.baseDir)).map(encodeURIComponent).join('/') : '';
  const u = new URL(segs ? base + segs : base);
  const buf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  const headers = Object.assign({}, extraHeaders || {});
  if (buf) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Length'] = buf.length;
  }
  const client = u.protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = client.request(u, { method, auth: cfg.user + ':' + cfg.pass, timeout: timeoutMs, headers }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('WebDAV 连接超时')));
    if (buf) req.write(buf);
    req.end();
  });
}

function dav(root, method, rel, body, extraHeaders) {
  const c = readCfg(root);
  if (!c) return Promise.reject(new Error('未配置 WebDAV 同步（请在「设置 → WebDAV 云同步」填写）'));
  return rawDav(c, method, rel, body, extraHeaders);
}

// 逐级 MKCOL（不重复叠加 baseDir）
async function ensureDirs(root, dirs, madeSet) {
  const c = readCfg(root);
  if (!c) throw new Error('未配置 WebDAV 同步');
  const rawCfgNoBase = Object.assign({}, c, { rawPath: true });
  for (const dir of dirs) {
    const mapped = mapRelPath(dir, c.baseDir);
    for (let i = 1; i <= mapped.length; i++) {
      const sub = mapped.slice(0, i).join('/');
      if (madeSet && madeSet.has(sub)) continue;
      const r = await rawDav(rawCfgNoBase, 'MKCOL', sub);
      if (![201, 405, 301, 200, 204].includes(r.status) && r.status >= 400) {
        throw new Error('MKCOL ' + sub + ' HTTP ' + r.status);
      }
      if (madeSet) madeSet.add(sub);
    }
  }
}

/** 实测 WebDAV 连通性与账号密码（支持传草稿参数，密码留空自动复用已保存密码） */
async function testConnection(root, draft = {}) {
  const prev = readRawCfg(root) || {};
  const cfg = {
    url: String(draft.url !== undefined ? draft.url : (prev.url || '')).trim(),
    user: String(draft.user !== undefined ? draft.user : (prev.user || '')).trim(),
    pass: (draft.pass !== undefined && String(draft.pass) !== '') ? String(draft.pass) : String(prev.pass || ''),
    baseDir: normalizeBaseDir(draft.baseDir !== undefined ? draft.baseDir : prev.baseDir)
  };
  if (!cfg.url || !/^https?:\/\/\S+/i.test(cfg.url)) return { ok: false, msg: '请填写有效的 http:// 或 https:// WebDAV 地址' };
  if (!cfg.user || !cfg.pass) return { ok: false, msg: '请填写账号与密码（应用专用密码）' };
  const t0 = Date.now();
  try {
    let r = await rawDav(cfg, 'PROPFIND', '', null, { Depth: '0' }, 12000);
    if (r.status === 405 || r.status === 501) {
      r = await rawDav(cfg, 'OPTIONS', '', null, null, 12000);
    }
    const ms = Date.now() - t0;
    if (r.status >= 200 && r.status < 300) {
      return { ok: true, status: r.status, ms, msg: `连接成功（HTTP ${r.status} · ${ms}ms）` };
    }
    if (r.status === 401 || r.status === 403) {
      return { ok: false, status: r.status, ms, msg: `认证失败（HTTP ${r.status}）：请检查账号或应用专用密码` };
    }
    if (r.status === 404) {
      return { ok: false, status: r.status, ms, msg: `路径不存在（HTTP 404）：请检查 WebDAV 根地址是否正确` };
    }
    return { ok: false, status: r.status, ms, msg: `服务器返回 HTTP ${r.status}（${ms}ms）` };
  } catch (e) {
    return { ok: false, ms: Date.now() - t0, msg: '连接失败：' + e.message };
  }
}

module.exports = {
  PRESETS,
  webdavFile,
  readRawCfg,
  readCfg,
  readPublicCfg,
  saveCfg,
  mapRelPath,
  dav,
  ensureDirs,
  testConnection
};
