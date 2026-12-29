// 群星 MCP 标准 OAuth 2.0 服务（零依赖）
// 支持：
//   · RFC 9728 Protected Resource Metadata (/.well-known/oauth-protected-resource)
//   · RFC 8414 Authorization Server Metadata (/.well-known/oauth-authorization-server)
//   · RFC 7591 Dynamic Client Registration (POST /oauth/register)
//   · OAuth 2.0 Authorization Code + PKCE (GET/POST /oauth/authorize, POST /oauth/token)
//   · OAuth 2.0 Client Credentials (POST /oauth/token，固定 client_id=starry-hub，client_secret=beacon.secret)
// 签发的 Access Token 使用 HMAC-SHA256 签名，密钥为 config.json 的 beacon.secret
const crypto = require('crypto');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const CODES = new Map(); // code -> { clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, exp }
const CLIENTS = new Map(); // clientId -> { client_id, client_secret, redirect_uris, client_name }
const PENDING = new Map(); // reqId -> { params, status: 'pending'|'approved'|'denied', redirectTo, exp }

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function unb64url(str) {
  let s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64');
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length > 0 && ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function originOf(req) {
  const proto = String(req.headers['x-forwarded-proto'] || (req.headers['tailscale-funnel-request'] ? 'https' : 'http')).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:8787').split(',')[0].trim();
  return `${proto}://${host}`;
}

function signToken(secret, payload) {
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', String(secret)).update(body).digest());
  return `st_${body}.${sig}`;
}

function verifyToken(secret, token) {
  if (!secret || typeof token !== 'string' || !token.startsWith('st_')) return false;
  const parts = token.slice(3).split('.');
  if (parts.length !== 2) return false;
  const [body, sig] = parts;
  const expected = b64url(crypto.createHmac('sha256', String(secret)).update(body).digest());
  if (!safeEq(sig, expected)) return false;
  try {
    const data = JSON.parse(unb64url(body).toString('utf8'));
    if (typeof data.exp === 'number' && data.exp < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function loadClients(root) {
  const file = path.join(root, 'data', 'mcp_oauth_clients.json');
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const c of arr) if (c && c.client_id) CLIENTS.set(c.client_id, c);
  } catch (e) {}
}

function saveClients(root) {
  const file = path.join(root, 'data', 'mcp_oauth_clients.json');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...CLIENTS.values()], null, 2));
  } catch (e) {}
}

function sendJson(res, status, obj, extraHeaders) {
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }, extraHeaders || {}));
  res.end(JSON.stringify(obj));
}

function parseBody(req, maxBytes = 1e5) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > maxBytes) { req.destroy(); reject(new Error('Body too large')); } });
    req.on('end', () => {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (ct.includes('application/x-www-form-urlencoded')) {
        resolve(Object.fromEntries(new URLSearchParams(raw).entries()));
      } else if (raw.trim().startsWith('{')) {
        try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('Invalid JSON')); }
      } else {
        resolve(Object.fromEntries(new URLSearchParams(raw).entries()));
      }
    });
    req.on('error', reject);
  });
}

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function issueCode(params) {
  const redirectUri = String(params.redirect_uri || '').trim();
  if (!/^https?:\/\//i.test(redirectUri)) return null;
  const code = 'code_' + b64url(crypto.randomBytes(24));
  CODES.set(code, {
    clientId: String(params.client_id || ''),
    redirectUri,
    codeChallenge: String(params.code_challenge || ''),
    codeChallengeMethod: String(params.code_challenge_method || 'S256'),
    scope: String(params.scope || 'mcp'),
    exp: Math.floor(Date.now() / 1000) + 300,
  });
  const dest = new URL(redirectUri);
  dest.searchParams.set('code', code);
  if (params.state) dest.searchParams.set('state', String(params.state));
  return dest.toString();
}

function triggerMacApprovePopup(reqId, params) {
  const rec = PENDING.get(reqId);
  if (!rec) return;
  const clientInfo = CLIENTS.get(String(params.client_id || ''));
  const cname = (clientInfo && clientInfo.client_name) || String(params.client_id || '外部 AI 客户端');
  let host = '未知回调';
  try { host = new URL(String(params.redirect_uri || '')).host; } catch (e) {}
  const msg = `外部 AI 客户端请求接入你的本机群星 MCP（含 Agent Reach / MediaCrawler）：\n\n客户端：${cname}\n回调域名：${host}\n\n是否允许本次授权？`;
  if (process.platform === 'win32') {
    const win = require('./win');
    win.approvePopup('✦ 群星 MCP 授权请求', msg, 120).then(status => {
      const cur = PENDING.get(reqId);
      if (!cur || cur.status !== 'pending') return;
      if (status === 'approved') {
        const to = issueCode(cur.params);
        if (to) { cur.status = 'approved'; cur.redirectTo = to; }
        else { cur.status = 'denied'; }
      } else if (status === 'timeout') {
        cur.status = 'expired';
      } else {
        cur.status = 'denied';
      }
    }).catch(() => {});
    return;
  }
  if (process.platform !== 'darwin') return;
  const escAS = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  const script = `tell application "System Events"\nactivate\nset r to display dialog "${escAS(msg)}" with title "✦ 群星 MCP 授权请求" buttons {"拒绝", "允许授权"} default button "允许授权" with icon caution giving up after 120\nreturn button returned of r\nend tell`;
  execFile('osascript', ['-e', script], { timeout: 125000 }, (err, stdout) => {
    const cur = PENDING.get(reqId);
    if (!cur || cur.status !== 'pending') return;
    if (!err && String(stdout || '').trim() === '允许授权') {
      const to = issueCode(cur.params);
      if (to) { cur.status = 'approved'; cur.redirectTo = to; }
      else { cur.status = 'denied'; }
    } else {
      cur.status = 'denied';
    }
  });
}

function renderAuthorizePage(params, errMsg, reqId) {
  const hasDesktopPopup = (process.platform === 'darwin' || process.platform === 'win32') && !!reqId;
  const osLabel = process.platform === 'win32' ? 'Windows' : 'Mac';
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>群星 MCP 授权</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0d1020;color:#e8ebf7;font:14px/1.6 system-ui,-apple-system,sans-serif}
.card{width:min(92vw,420px);background:#161a30;border:1px solid #2a3050;border-radius:16px;padding:22px}
h1{font-size:18px;margin:0 0 8px}h1 span{color:#ffd98a}
.mu{color:#8f97b8;font-size:12.5px;margin-bottom:14px}
.pop{background:rgba(126,232,176,.1);border:1px solid rgba(126,232,176,.35);color:#7ee8b0;padding:12px;border-radius:12px;margin-bottom:14px;font-size:13px}
.pop.bad{background:rgba(255,138,138,.12);border-color:rgba(255,138,138,.4);color:#ffb4b4}
.err{background:rgba(255,138,138,.14);border:1px solid rgba(255,138,138,.4);color:#ffb4b4;padding:8px 10px;border-radius:8px;margin-bottom:12px;font-size:12.5px}
details{margin-top:10px}summary{cursor:pointer;color:#8ad1ff;font-size:12.5px;margin-bottom:8px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid #2a3050;background:#0d1020;color:#fff;font:inherit;margin-bottom:12px}
button{width:100%;padding:10px;border-radius:10px;border:1px solid #6b5a22;background:#3a3214;color:#ffd98a;font:inherit;font-weight:600;cursor:pointer}
</style></head><body><div class="card">
<h1>✦ 群星 · <span>MCP 授权</span></h1>
<div class="mu">客户端 <b>${escHtml(params.client_id || 'AI Client')}</b> 请求访问你的本机群星 MCP（含 Agent Reach 与 MediaCrawler）。</div>
${hasDesktopPopup ? `<div id="pbox" class="pop">🖥️ <b>已在你的 ${osLabel} 桌面弹出原生授权确认框</b><br>请直接点击桌面弹窗上的「${process.platform === 'win32' ? '是' : '允许授权'}」，本页会自动完成跳转，无需输入口令…</div>` : ''}
${errMsg ? `<div class="err">${escHtml(errMsg)}</div>` : ''}
<details ${hasDesktopPopup ? '' : 'open'}>
  <summary>${hasDesktopPopup ? '不在电脑旁？展开使用群星口令（beacon.secret）手动授权' : '输入群星口令（beacon.secret）确认授权'}</summary>
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="req_id" value="${escHtml(reqId || '')}">
    <input type="hidden" name="client_id" value="${escHtml(params.client_id || '')}">
    <input type="hidden" name="redirect_uri" value="${escHtml(params.redirect_uri || '')}">
    <input type="hidden" name="state" value="${escHtml(params.state || '')}">
    <input type="hidden" name="code_challenge" value="${escHtml(params.code_challenge || '')}">
    <input type="hidden" name="code_challenge_method" value="${escHtml(params.code_challenge_method || '')}">
    <input type="hidden" name="scope" value="${escHtml(params.scope || 'mcp')}">
    <input type="password" name="secret" placeholder="输入群星 beacon.secret 口令" required>
    <button type="submit">同意授权</button>
  </form>
</details>
</div>
${hasDesktopPopup ? `<script>
const id = ${JSON.stringify(reqId)};
const t = setInterval(async () => {
  try {
    const r = await fetch('/oauth/status?id=' + encodeURIComponent(id));
    const j = await r.json();
    if (j.status === 'approved' && j.redirectTo) {
      clearInterval(t);
      document.getElementById('pbox').innerHTML = '✅ <b>已授权！正在自动跳回客户端…</b>';
      location.href = j.redirectTo;
    } else if (j.status === 'denied' || j.status === 'expired') {
      clearInterval(t);
      const b = document.getElementById('pbox');
      b.className = 'pop bad';
      b.innerHTML = j.status === 'denied' ? '❌ 已拒绝本次授权（你也可以展开下方用口令手动授权）' : '⏱ 桌面弹窗已超时，请刷新页面重试或展开下方用口令授权';
    }
  } catch (e) {}
}, 800);
</script>` : ''}
</body></html>`;
}

let clientsLoaded = false;

function handleOAuth(root, secret, req, res) {
  if (!clientsLoaded && root) { loadClients(root); clientsLoaded = true; }
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  const origin = originOf(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    return res.end();
  }

  // RFC 9728: Protected Resource Metadata
  if (p === '/.well-known/oauth-protected-resource' || p === '/.well-known/oauth-protected-resource/mcp') {
    return sendJson(res, 200, {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ['mcp'],
      bearer_methods_supported: ['header'],
    });
  }

  // RFC 8414: Authorization Server Metadata
  if (p === '/.well-known/oauth-authorization-server' || p === '/.well-known/openid-configuration') {
    return sendJson(res, 200, {
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'client_credentials', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
      code_challenge_methods_supported: ['S256', 'plain'],
      scopes_supported: ['mcp'],
    });
  }

  // RFC 7591: Dynamic Client Registration
  if (p === '/oauth/register' && req.method === 'POST') {
    parseBody(req).then(body => {
      const client_id = 'mcp_' + b64url(crypto.randomBytes(12));
      const client_secret = b64url(crypto.randomBytes(24));
      const rec = {
        client_id,
        client_secret,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_secret_expires_at: 0,
        client_name: String(body.client_name || 'MCP Client').slice(0, 80),
        redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
        grant_types: ['authorization_code', 'refresh_token', 'client_credentials'],
        response_types: ['code'],
        token_endpoint_auth_method: body.token_endpoint_auth_method || 'client_secret_post',
      };
      CLIENTS.set(client_id, rec);
      if (root) saveClients(root);
      sendJson(res, 201, rec);
    }).catch(e => sendJson(res, 400, { error: 'invalid_client_metadata', error_description: e.message }));
    return;
  }

  // OAuth 2.0 Pending Approval Status Polling
  if (p === '/oauth/status' && req.method === 'GET') {
    const id = String(u.searchParams.get('id') || '');
    const rec = PENDING.get(id);
    if (!rec || rec.exp < Math.floor(Date.now() / 1000)) {
      PENDING.delete(id);
      return sendJson(res, 200, { status: 'expired' });
    }
    if (rec.status === 'approved') {
      const redirectTo = rec.redirectTo;
      PENDING.delete(id);
      return sendJson(res, 200, { status: 'approved', redirectTo });
    }
    return sendJson(res, 200, { status: rec.status });
  }

  // OAuth 2.0 Authorization Endpoint
  if (p === '/oauth/authorize' && req.method === 'GET') {
    const params = Object.fromEntries(u.searchParams.entries());
    const reqId = 'req_' + b64url(crypto.randomBytes(12));
    PENDING.set(reqId, { params, status: 'pending', redirectTo: null, exp: Math.floor(Date.now() / 1000) + 150 });
    triggerMacApprovePopup(reqId, params);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(renderAuthorizePage(params, null, reqId));
  }

  if (p === '/oauth/authorize' && req.method === 'POST') {
    parseBody(req).then(body => {
      if (!secret || !safeEq(body.secret, secret)) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(renderAuthorizePage(body, '口令不正确，请检查 config.json 里的 beacon.secret', null));
      }
      if (body.req_id) PENDING.delete(String(body.req_id));
      const dest = issueCode(body);
      if (!dest) {
        return sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing or invalid redirect_uri' });
      }
      res.writeHead(302, { Location: dest, 'Cache-Control': 'no-store' });
      res.end();
    }).catch(e => sendJson(res, 400, { error: 'invalid_request', error_description: e.message }));
    return;
  }

  // OAuth 2.0 Token Endpoint
  if (p === '/oauth/token' && req.method === 'POST') {
    parseBody(req).then(body => {
      // Support HTTP Basic auth for client_id / client_secret
      let cid = String(body.client_id || '');
      let csec = String(body.client_secret || '');
      const auth = String(req.headers.authorization || '');
      if (auth.startsWith('Basic ')) {
        const dec = Buffer.from(auth.slice(6), 'base64').toString('utf8');
        const idx = dec.indexOf(':');
        if (idx >= 0) {
          if (!cid) cid = decodeURIComponent(dec.slice(0, idx));
          if (!csec) csec = decodeURIComponent(dec.slice(idx + 1));
        }
      }

      const grant = String(body.grant_type || '');
      const now = Math.floor(Date.now() / 1000);
      const ttl = 86400 * 30; // 30 days

      if (grant === 'client_credentials') {
        if (!secret || !safeEq(csec, secret)) {
          return sendJson(res, 401, { error: 'invalid_client', error_description: 'Invalid client_secret (use beacon.secret)' });
        }
        const access_token = signToken(secret, { sub: cid || 'starry-hub', scope: 'mcp', iat: now, exp: now + ttl });
        return sendJson(res, 200, { access_token, token_type: 'Bearer', expires_in: ttl, scope: 'mcp' });
      }

      if (grant === 'authorization_code') {
        const code = String(body.code || '');
        const rec = CODES.get(code);
        CODES.delete(code);
        if (!rec || rec.exp < now) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code invalid or expired' });
        }
        if (rec.redirectUri && body.redirect_uri && rec.redirectUri !== String(body.redirect_uri)) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
        }
        if (rec.codeChallenge) {
          const verifier = String(body.code_verifier || '');
          const computed = rec.codeChallengeMethod === 'plain'
            ? verifier
            : b64url(crypto.createHash('sha256').update(verifier).digest());
          if (!safeEq(computed, rec.codeChallenge)) {
            return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE code_verifier mismatch' });
          }
        }
        const access_token = signToken(secret, { sub: rec.clientId || cid || 'mcp', scope: rec.scope, iat: now, exp: now + ttl });
        const refresh_token = signToken(secret, { sub: rec.clientId || cid || 'mcp', scope: rec.scope, typ: 'refresh', iat: now, exp: now + 86400 * 180 });
        return sendJson(res, 200, { access_token, refresh_token, token_type: 'Bearer', expires_in: ttl, scope: rec.scope });
      }

      if (grant === 'refresh_token') {
        const rt = String(body.refresh_token || '');
        if (!verifyToken(secret, rt)) {
          return sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid refresh_token' });
        }
        const access_token = signToken(secret, { sub: cid || 'mcp', scope: 'mcp', iat: now, exp: now + ttl });
        return sendJson(res, 200, { access_token, token_type: 'Bearer', expires_in: ttl, scope: 'mcp' });
      }

      sendJson(res, 400, { error: 'unsupported_grant_type' });
    }).catch(e => sendJson(res, 400, { error: 'invalid_request', error_description: e.message }));
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

module.exports = { handleOAuth, verifyToken, originOf };
