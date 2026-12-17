// 共用 Koofr WebDAV 客户端：优先读 ../adb/usage/cloud.json（复用 Windows DPAPI 加密或明文），
// 也支持本机 data/koofr.json（Mac / Linux 或独立部署时可直接放 {url, user, pass}）。
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');

const WIN = process.platform === 'win32';
const cache = new Map();

function readCfg(root) {
  const candidates = [
    path.join(path.dirname(root), 'adb', 'usage', 'cloud.json'),
    path.join(root, 'data', 'koofr.json')
  ];
  for (const p of candidates) {
    try {
      const c = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      if (!c.url || !c.user || !c.pass) continue;
      if (c.pass.length > 100 && /^[0-9a-f]+$/i.test(c.pass)) {
        let dec = cache.get(c.pass);
        if (dec === undefined) {
          dec = '';
          if (WIN) {
            const ps = "$s=ConvertTo-SecureString $env:STARRY_P;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);" +
              "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b))";
            const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
              { windowsHide: true, encoding: 'utf8', timeout: 20000, env: Object.assign({}, process.env, { STARRY_P: c.pass }) });
            dec = r.status === 0 ? String(r.stdout || '') : '';
          }
          cache.set(c.pass, dec);
        }
        if (!dec) continue;
        return Object.assign({}, c, { pass: dec });
      }
      return c;
    } catch (e) {}
  }
  return null;
}

function dav(root, method, rel, body, extraHeaders) {
  const c = readCfg(root);
  if (!c) return Promise.reject(new Error('没找到 Koofr 凭据（adb/usage/cloud.json 或 data/koofr.json）'));
  const base = c.url.endsWith('/') ? c.url : c.url + '/';
  const u = new URL(base + rel.split('/').filter(Boolean).map(encodeURIComponent).join('/'));
  const buf = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  const headers = Object.assign({}, extraHeaders || {});
  if (buf) {
    if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
    headers['Content-Length'] = buf.length;
  }
  return new Promise((resolve, reject) => {
    const req = https.request(u, { method, auth: c.user + ':' + c.pass, timeout: 30000, headers }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Koofr 超时')));
    if (buf) req.write(buf);
    req.end();
  });
}

async function ensureDirs(root, dirs, madeSet) {
  for (const dir of dirs) {
    if (madeSet && madeSet.has(dir)) continue;
    const r = await dav(root, 'MKCOL', dir);
    if (![201, 405, 301].includes(r.status) && r.status >= 400) throw new Error('MKCOL ' + dir + ' ' + r.status);
    if (madeSet) madeSet.add(dir);
  }
}

module.exports = { readCfg, dav, ensureDirs };
