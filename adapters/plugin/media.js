// 能力：media（媒体登录中枢 · Agent Reach）。统一管理小红书/B站/X/Reddit/BOSS/LinkedIn/雪球等 14 个平台的共享登录态，并一键同步给所有 AI 客户端共用，换 AI 不重登。
const Adapter = require('../../lib/adapter');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const POSIX = process.platform !== 'win32';
const RISK_FILE = path.join(HOME, '.agent-reach', 'risk_events.jsonl');
const MC_DIR = path.join(HOME, 'coding', 'infoAgent', 'MediaCrawler');
const LAST30DAYS_DIR = path.join(HOME, '.agents', 'skills', 'last30days');
const LAST30DAYS_RUNNER = path.join(LAST30DAYS_DIR, 'scripts', 'run-python.sh');
const LAST30DAYS_SCRIPT = path.join(LAST30DAYS_DIR, 'scripts', 'last30days.py');
const LAST30DAYS_ENV = path.join(HOME, '.config', 'last30days', '.env');
const DISABLED_FILE = path.join(__dirname, '..', '..', 'data', 'media_disabled.json');
const ICON_DIR = path.join(__dirname, '..', '..', 'ui', 'icons', 'media');

// 追踪当前活跃的子进程组，进程退出或超时时整组强杀，绝不留孤儿进程
const ACTIVE_CHILDREN = new Set();
function killProcessGroup(child) {
  if (!child || !child.pid) return;
  try {
    if (POSIX) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
  } catch (e) {}
  setTimeout(() => {
    try {
      if (POSIX) process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch (e) {}
  }, 1500).unref();
}
function cleanupAllChildren() {
  for (const child of ACTIVE_CHILDREN) killProcessGroup(child);
  ACTIVE_CHILDREN.clear();
}
process.once('exit', cleanupAllChildren);

const MC_PLAT_MAP = {
  xiaohongshu: 'xhs', xhs: 'xhs',
  douyin: 'dy', dy: 'dy',
  kuaishou: 'ks', ks: 'ks',
  bilibili: 'bili', bili: 'bili',
  weibo: 'wb', wb: 'wb',
  tieba: 'tieba',
  zhihu: 'zhihu',
};

const MC_CANONICAL = {
  xhs: 'xiaohongshu', dy: 'douyin', ks: 'kuaishou',
  bili: 'bilibili', wb: 'weibo', tieba: 'tieba', zhihu: 'zhihu',
};

function canonicalPlatform(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (MC_CANONICAL[s]) return MC_CANONICAL[s];
  if (MC_PLAT_MAP[s] && MC_CANONICAL[MC_PLAT_MAP[s]]) return MC_CANONICAL[MC_PLAT_MAP[s]];
  return s;
}

function readDisabledSet() {
  try {
    if (!fs.existsSync(DISABLED_FILE)) return new Set();
    const arr = JSON.parse(fs.readFileSync(DISABLED_FILE, 'utf8'));
    if (Array.isArray(arr)) return new Set(arr.map(x => canonicalPlatform(x)).filter(Boolean));
  } catch (e) {}
  return new Set();
}

function writeDisabledSet(set) {
  fs.mkdirSync(path.dirname(DISABLED_FILE), { recursive: true });
  const arr = [...set].sort();
  fs.writeFileSync(DISABLED_FILE, JSON.stringify(arr, null, 2), 'utf8');
  return arr;
}

function appendRiskEvent({ platform, source, event, requests = 1, code = 'OK', detail = '' }) {
  try {
    fs.mkdirSync(path.dirname(RISK_FILE), { recursive: true });
    const rec = {
      ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      platform: String(platform || 'unknown'),
      source: String(source || 'agent-reach'),
      event: String(event || 'crawl_ok'),
      requests: Number(requests) || 1,
      code: String(code || 'OK'),
      detail: String(detail || '').slice(0, 300),
    };
    fs.appendFileSync(RISK_FILE, JSON.stringify(rec) + '\n', 'utf8');
  } catch (e) {}
}

function readRiskLights() {
  const out = {};
  if (!fs.existsSync(RISK_FILE)) return out;
  const now = Date.now();
  const dayAgo = now - 86400 * 1000;
  try {
    const lines = fs.readFileSync(RISK_FILE, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let r;
      try { r = JSON.parse(line); } catch (e) { continue; }
      const rawP = String(r.platform || '').toLowerCase();
      const p = MC_CANONICAL[rawP] || rawP;
      if (!p) continue;
      const t = Date.parse(r.ts || '') || 0;
      const cur = out[p] || { req24h: 0, fail24h: 0, latest: null };
      const isLocalTimeout = String(r.code || '').toUpperCase() === 'TIMEOUT' || /temporarily paused after TIMEOUT|did not finish within/i.test(String(r.detail || ''));
      if (t >= dayAgo) {
        cur.req24h += (Number(r.requests) || 1);
        if (r.event !== 'crawl_ok' && !isLocalTimeout) cur.fail24h += 1;
      }
      if (!cur.latest || t >= (cur.latest._t || 0)) {
        const ev = String(r.event || 'crawl_ok');
        let level = 'ok';
        let label = '风控正常';
        if (isLocalTimeout) { level = 'info'; label = '本地超时/冷却'; }
        else if (ev === 'rate_limited') { level = 'warn'; label = '限流预警'; }
        else if (ev === 'platform_blocked') { level = 'bad'; label = '触发风控'; }
        else if (ev === 'auth_expired') { level = 'bad'; label = '登录失效'; }
        else if (ev === 'upstream_broken') { level = 'warn'; label = '上游异常'; }
        cur.latest = {
          _t: t,
          ts: r.ts || '',
          source: r.source || '',
          event: ev,
          code: r.code || '',
          level,
          label,
          detail: String(r.detail || '').slice(0, 120),
        };
      }
      out[p] = cur;
    }
  } catch (e) {}
  for (const k of Object.keys(out)) {
    if (out[k].latest) delete out[k].latest._t;
  }
  return out;
}

const PLATFORM_META = {
  xiaohongshu: { name: '小红书', icon: '📕', order: 1, engine: 'both', domains: ['xiaohongshu.com', 'rednote.com'], authCookies: ['web_session', 'id_token'] },
  bilibili: { name: 'B站 Bilibili', icon: '📺', order: 2, engine: 'both', domains: ['bilibili.com'], authCookies: ['SESSDATA', 'DedeUserID'] },
  douyin: { name: '抖音', icon: '🎵', order: 3, engine: 'mediacrawler', loginUrl: 'https://www.douyin.com/', desc: 'MediaCrawler · 抖音搜索、视频详情、评论与创作者', domains: ['douyin.com'], authCookies: ['sessionid', 'sessionid_ss', 'passport_csrf_token'] },
  zhihu: { name: '知乎', icon: '🧠', order: 4, engine: 'mediacrawler', loginUrl: 'https://www.zhihu.com/signin', desc: 'MediaCrawler · 知乎搜索、回答、文章、评论与创作者', domains: ['zhihu.com'], authCookies: ['z_c0'] },
  weibo: { name: '微博', icon: '🔥', order: 5, engine: 'mediacrawler', loginUrl: 'https://weibo.com/', desc: 'MediaCrawler · 微博搜索、帖子详情、评论与创作者', domains: ['weibo.com', 'weibo.cn'], authCookies: ['SUB', 'SUBP'] },
  kuaishou: { name: '快手', icon: '⚡', order: 6, engine: 'mediacrawler', loginUrl: 'https://www.kuaishou.com/', desc: 'MediaCrawler · 快手搜索、视频详情、评论与创作者', domains: ['kuaishou.com'], authCookies: ['passToken', 'userId'] },
  tieba: { name: '百度贴吧', icon: '💬', order: 7, engine: 'mediacrawler', loginUrl: 'https://tieba.baidu.com/', desc: 'MediaCrawler · 贴吧搜索、帖子详情、回复与创作者', domains: ['tieba.baidu.com', 'baidu.com'], authCookies: ['BDUSS', 'STOKEN'] },
  twitter: { name: 'X / Twitter', icon: '𝕏', order: 8, engine: 'reach', domains: ['x.com', 'twitter.com'], authCookies: ['auth_token', 'ct0'] },
  reddit: { name: 'Reddit', icon: '🤖', order: 9, engine: 'reach', domains: ['reddit.com'], authCookies: ['reddit_session', 'token_v2'] },
  boss: { name: 'BOSS直聘', icon: '💼', order: 10, engine: 'reach', domains: ['zhipin.com'], authCookies: ['wt2', 'zp_at'] },
  linkedin: { name: 'LinkedIn', icon: '🔗', order: 11, engine: 'reach', domains: ['linkedin.com'], authCookies: ['li_at'] },
  xueqiu: { name: '雪球', icon: '📈', order: 12, engine: 'reach', domains: ['xueqiu.com'], authCookies: ['xq_a_token'] },
  instagram: { name: 'Instagram', icon: '📷', order: 13, engine: 'reach', domains: ['instagram.com'], authCookies: ['sessionid', 'ds_user_id'] },
  facebook: { name: 'Facebook', icon: '📘', order: 14, engine: 'reach', domains: ['facebook.com'], authCookies: ['c_user', 'xs'] },
  youtube: { name: 'YouTube', icon: '▶️', order: 15, engine: 'reach', domains: ['youtube.com', 'google.com'], authCookies: ['SAPISID', 'SID'] },
  github: { name: 'GitHub', icon: '🐙', order: 16, engine: 'reach', domains: ['github.com'], authCookies: ['user_session'] },
  v2ex: { name: 'V2EX', icon: '💭', order: 17, engine: 'reach', domains: ['v2ex.com'], authCookies: ['A2'] },
  xiaoyuzhou: { name: '小宇宙播客', icon: '🎙️', order: 18, engine: 'reach', domains: ['xiaoyuzhoufm.com'], authCookies: [] },
  web: { name: '通用网页', icon: '🌐', order: 19, engine: 'reach', domains: [], authCookies: [] },
};

function readSessionMeta(riskMap = null) {
  const sessFile = path.join(HOME, '.agent-reach', 'browser', 'session.json');
  const stateFile = path.join(HOME, '.agent-reach', 'state.json');
  let cookies = [];
  let state = {};
  let sessMtimeMs = 0;
  try {
    const st = fs.statSync(sessFile);
    sessMtimeMs = st.mtimeMs || 0;
    cookies = (JSON.parse(fs.readFileSync(sessFile, 'utf8')).cookies) || [];
  } catch (e) {}
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) || {}; } catch (e) {}
  const nowSec = Math.floor(Date.now() / 1000);

  const fmtRemain = (sec) => {
    if (sec <= 0) return '已过期';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d >= 1) return `还剩 ${d} 天 ${h} 小时`;
    if (h >= 1) return `还剩 ${h} 小时 ${m} 分`;
    return `还剩 ${Math.max(1, m)} 分钟`;
  };

  const fmtDate = (ts) => {
    if (!ts || ts <= 0) return null;
    const dt = new Date(ts * 1000);
    const pad = n => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  };

  const out = {};
  for (const [id, meta] of Object.entries(PLATFORM_META)) {
    const doms = meta.domains || [];
    const matched = doms.length ? cookies.filter(c => {
      const cd = String(c.domain || '').toLowerCase().replace(/^\./, '');
      return doms.some(d => cd === d || cd.endsWith('.' + d));
    }) : [];

    const authNames = new Set((meta.authCookies || []).map(x => x.toLowerCase()));
    const authFound = matched.filter(c => authNames.has(String(c.name || '').toLowerCase()));

    let stateCode = 'NONE';
    let stateLabel = '无会话';
    let expiresAt = null;
    let expiresText = null;
    let remainSec = null;
    let remainText = null;
    let authCookieNames = [...new Set(authFound.map(c => c.name))];
    const cookieFreq = {};
    for (const c of authFound) {
      const k = `${String(c.domain || '').toLowerCase()}|${c.name}`;
      cookieFreq[k] = (cookieFreq[k] || 0) + 1;
    }
    const duplicateAuthCookies = [...new Set(Object.keys(cookieFreq).filter(k => cookieFreq[k] > 1).map(k => k.split('|')[1]))];

    if (authFound.length > 0) {
      const timed = authFound.filter(c => typeof c.expires === 'number' && c.expires > 0);
      if (timed.length > 0) {
        const soonest = Math.min(...timed.map(c => c.expires));
        expiresAt = Math.floor(soonest);
        remainSec = expiresAt - nowSec;
        expiresText = fmtDate(expiresAt);
        remainText = fmtRemain(remainSec);
        if (remainSec <= 0) {
          stateCode = 'EXPIRED';
          stateLabel = '会话已过期';
        } else if (remainSec < 86400 * 3) {
          stateCode = 'EXPIRING';
          stateLabel = '即将过期';
        } else {
          stateCode = 'ACTIVE';
          stateLabel = 'Session 有效';
        }
      } else {
        stateCode = 'SESSION_ONLY';
        stateLabel = '临时会话（随浏览器关闭失效）';
        remainText = '会话级';
      }
    } else if (matched.length > 0) {
      const timed = matched.filter(c => typeof c.expires === 'number' && c.expires > nowSec);
      const maxExp = timed.length ? Math.floor(Math.max(...timed.map(c => c.expires))) : null;
      stateCode = 'GUEST';
      stateLabel = '仅访客 Cookie（未登录）';
      expiresAt = maxExp;
      expiresText = maxExp ? fmtDate(maxExp) : null;
      remainSec = maxExp ? (maxExp - nowSec) : null;
      remainText = remainSec ? fmtRemain(remainSec) : null;
    }

    // Read cooldown / last check code / session source from state.json
    const chk = (state.checks || {})[id] || null;
    const cd = (state.cooldowns || {})[id] || null;
    const reuse = (state.session_reuse || {})[id] || null;
    let cooldownRemain = null;
    if (cd && typeof cd === 'object') {
      const until = cd.until || cd.expires_at || cd.retry_at;
      if (typeof until === 'number' && until > nowSec) cooldownRemain = fmtRemain(Math.floor(until - nowSec));
    }

    let sourceType = null;
    let sourceLabel = null;
    if (reuse && reuse.source) {
      sourceType = reuse.source;
      if (reuse.source === 'manual') sourceLabel = '共享浏览器手动登录';
      else if (reuse.source === 'saved-reach-session' || reuse.source === 'saved-profile') sourceLabel = '历史共享会话';
      else sourceLabel = 'Chrome 导入 (' + reuse.source + ')';
    }

    // 真实登录态校对：如果实测/抓取的最新风控事件是 auth_expired (NEED_LOGIN)，
    // 且晚于最近一次真实登录时间（state.json 的 session_reuse.at），说明服务端已踢掉会话；
    // 不能看 session.json 的 mtime，因为共享浏览器运行期间会周期性回写 session.json
    const latestRisk = riskMap && riskMap[id] && riskMap[id].latest;
    const authExpiredAt = (latestRisk && (latestRisk.event === 'auth_expired' || String(latestRisk.code || '').toUpperCase() === 'NEED_LOGIN'))
      ? (Date.parse(latestRisk.ts || '') || 0)
      : 0;
    const sourceAtMs = (reuse && reuse.at) ? (Date.parse(reuse.at) || 0) : 0;
    if (authExpiredAt > 0 && authExpiredAt >= sourceAtMs) {
      stateCode = 'AUTH_EXPIRED';
      stateLabel = '登录已失效（需重新扫码）';
    }

    out[id] = {
      code: stateCode,
      label: stateLabel,
      cookieCount: matched.length,
      authCookies: authCookieNames,
      duplicateAuthCookies,
      expiresAt,
      expiresText,
      remainSec,
      remainText,
      sourceType,
      sourceLabel,
      sourceAt: reuse ? (reuse.at || null) : null,
      checkStatus: chk ? (chk.status || (chk.ok === true ? 'OK' : chk.ok === false ? 'FAIL' : null)) : null,
      cooldownRemain,
      authExpiredAt: authExpiredAt > 0 ? authExpiredAt : null,
    };
  }
  return { byPlatform: out, localBrowserSource: state.local_browser_source || null, sessMtimeMs };
}

const AI_PRESETS = [
  { id: 'claude', name: 'Claude Code', dir: path.join(HOME, '.claude', 'skills'), match: '.claude' },
  { id: 'gemini', name: 'Gemini / Antigravity', dir: path.join(HOME, '.gemini', 'skills'), match: '.gemini' },
  { id: 'codex', name: 'Codex / OpenAI Agents', dir: path.join(HOME, '.agents', 'skills'), match: '.agents' },
  { id: 'copilot', name: 'GitHub Copilot', dir: path.join(HOME, '.copilot', 'skills'), match: '.copilot' },
  { id: 'cursor', name: 'Cursor', dir: path.join(HOME, '.cursor', 'skills'), match: '.cursor' },
  { id: 'windsurf', name: 'Windsurf', dir: path.join(HOME, '.codeium', 'windsurf', 'skills'), match: 'windsurf' },
];

function findBinary() {
  const candidates = process.platform === 'win32'
    ? [path.join(HOME, '.local', 'bin', 'agent-reach.exe'), 'agent-reach.exe', 'agent-reach']
    : [path.join(HOME, '.local', 'bin', 'agent-reach'), '/opt/homebrew/bin/agent-reach', '/usr/local/bin/agent-reach', 'agent-reach'];
  for (const p of candidates) {
    if (p.includes(path.sep)) {
      try { if (fs.existsSync(p)) return p; } catch (e) {}
    } else {
      return p;
    }
  }
  return 'agent-reach';
}

function runReach(args, timeoutMs = 120000) {
  return runReachStream(args, timeoutMs, null);
}

function runReachStream(args, timeoutMs, onLine) {
  return new Promise((resolve) => {
    const bin = findBinary();
    const sep = process.platform === 'win32' ? ';' : ':';
    const extraPath = process.platform === 'win32'
      ? path.join(HOME, '.local', 'bin')
      : [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
    const env = Object.assign({}, process.env, {
      PATH: extraPath + (process.env.PATH ? sep + process.env.PATH : ''),
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    });
    const child = spawn(bin, args, { env, detached: POSIX, stdio: ['ignore', 'pipe', 'pipe'] });
    ACTIVE_CHILDREN.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    const emitLines = (chunk) => {
      if (!onLine) return;
      const lines = String(chunk || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      for (const l of lines) {
        if (!l.startsWith('{')) onLine(l);
      }
    };
    child.stdout.on('data', d => { const s = d.toString('utf8'); stdout += s; emitLines(s); });
    child.stderr.on('data', d => { const s = d.toString('utf8'); stderr += s; emitLines(s); });
    child.on('error', err => {
      clearTimeout(timer);
      ACTIVE_CHILDREN.delete(child);
      resolve({ exitCode: 1, stdout: stdout.trim(), stderr: stderr.trim(), json: null, errMsg: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      ACTIVE_CHILDREN.delete(child);
      const out = stdout.trim();
      let json = null;
      if (out) {
        try { json = JSON.parse(out); } catch (e) {
          const lastLine = out.split(/\r?\n/).reverse().find(l => l.trim().startsWith('{'));
          if (lastLine) try { json = JSON.parse(lastLine); } catch (e2) {}
        }
      }
      resolve({
        exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout: out,
        stderr: stderr.trim(),
        json,
        errMsg: timedOut ? '执行超时' : null,
      });
    });
  });
}

function runLast30Days(args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(LAST30DAYS_SCRIPT)) {
      return resolve({ exitCode: 1, stdout: '', stderr: '未安装 last30days-skill（缺少 ' + LAST30DAYS_SCRIPT + '）', json: null, errMsg: 'last30days 未安装' });
    }
    const sep = process.platform === 'win32' ? ';' : ':';
    const extraPath = process.platform === 'win32'
      ? path.join(HOME, '.local', 'bin')
      : [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
    const env = Object.assign({}, process.env, {
      PATH: extraPath + (process.env.PATH ? sep + process.env.PATH : ''),
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    });
    const useBash = POSIX && fs.existsSync(LAST30DAYS_RUNNER);
    const cmd = useBash ? 'bash' : (process.platform === 'win32' ? 'python' : 'python3');
    const fullArgs = useBash
      ? [LAST30DAYS_RUNNER, LAST30DAYS_SCRIPT, ...args]
      : [LAST30DAYS_SCRIPT, ...args];
    const child = spawn(cmd, fullArgs, { cwd: LAST30DAYS_DIR, env, detached: POSIX, stdio: ['ignore', 'pipe', 'pipe'] });
    ACTIVE_CHILDREN.add(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child);
    }, timeoutMs);

    child.stdout.on('data', d => { stdout += d.toString('utf8'); if (stdout.length > 6 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); if (stderr.length > 2 * 1024 * 1024) stderr = stderr.slice(-1 * 1024 * 1024); });
    child.on('error', err => {
      clearTimeout(timer);
      ACTIVE_CHILDREN.delete(child);
      resolve({ exitCode: 1, stdout: stdout.trim(), stderr: stderr.trim(), json: null, errMsg: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      ACTIVE_CHILDREN.delete(child);
      const out = stdout.trim();
      let json = null;
      if (out) {
        try { json = JSON.parse(out); } catch (e) {
          const idx = out.indexOf('\n{');
          if (idx >= 0) {
            try { json = JSON.parse(out.slice(idx + 1)); } catch (e2) {}
          }
        }
      }
      resolve({
        exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1),
        stdout: out,
        stderr: stderr.trim(),
        json,
        errMsg: timedOut ? 'last30days 执行超时' : null,
      });
    });
  });
}

function syncBiliFromSharedSession() {
  const sessFile = path.join(HOME, '.agent-reach', 'browser', 'session.json');
  const biliPy = process.platform === 'win32'
    ? path.join(HOME, '.agent-reach', 'tools', 'bili-cli', 'venv', 'Scripts', 'python.exe')
    : path.join(HOME, '.agent-reach', 'tools', 'bili-cli', 'venv', 'bin', 'python');
  if (!fs.existsSync(sessFile) || !fs.existsSync(biliPy)) return Promise.resolve({ synced: false, reason: 'no_files' });
  let cookies = [];
  try { cookies = (JSON.parse(fs.readFileSync(sessFile, 'utf8')).cookies) || []; } catch (e) { return Promise.resolve({ synced: false, reason: 'parse_err' }); }
  const jar = {};
  for (const c of cookies) {
    const cd = String(c.domain || '').toLowerCase().replace(/^\./, '');
    if (cd === 'bilibili.com' || cd.endsWith('.bilibili.com')) jar[c.name] = c.value;
  }
  if (!jar.SESSDATA) return Promise.resolve({ synced: false, reason: 'no_sessdata' });
  const biliHome = path.join(HOME, '.agent-reach', 'sessions', 'bili-cli');
  try { fs.mkdirSync(biliHome, { recursive: true }); } catch (e) {}
  const pyCode = [
    'import json,sys',
    'from bili_cli.auth import save_credential',
    'from bilibili_api import Credential',
    'd=json.load(sys.stdin)',
    "save_credential(Credential(sessdata=d.get('SESSDATA',''),bili_jct=d.get('bili_jct',''),ac_time_value=d.get('ac_time_value',''),buvid3=d.get('buvid3',''),buvid4=d.get('buvid4',''),dedeuserid=d.get('DedeUserID','')))",
    "print('SYNCED')"
  ].join(';');
  return new Promise((resolve) => {
    const child = spawn(biliPy, ['-c', pyCode], {
      env: Object.assign({}, process.env, { HOME: biliHome, USERPROFILE: biliHome, XDG_CONFIG_HOME: path.join(biliHome, '.config'), XDG_DATA_HOME: path.join(biliHome, '.local', 'share') }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', d => out += d.toString('utf8'));
    child.stderr.on('data', d => err += d.toString('utf8'));
    child.on('close', code => resolve({ synced: code === 0 && out.includes('SYNCED'), err: err.trim() }));
    child.on('error', e => resolve({ synced: false, err: e.message }));
    child.stdin.write(JSON.stringify(jar));
    child.stdin.end();
  });
}

function cdpOpenTab(targetUrl, port = 9225, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: '/json/new?' + encodeURIComponent(targetUrl),
      timeout: timeoutMs,
    }, (res) => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, err: 'CDP timeout' }); });
    req.on('error', (e) => resolve({ ok: false, err: e.message }));
    req.end();
  });
}

function isMediaCrawlerActive() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "if (Get-CimInstance Win32_Process -Filter \"Name LIKE 'python%'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'MediaCrawler.*main\\.py|main\\.py --platform' }) { '1' }"],
        { timeout: 2500, windowsHide: true }, (err, stdout) => {
          resolve(!err && String(stdout || '').trim() === '1');
        });
      return;
    }
    execFile('pgrep', ['-f', 'MediaCrawler.*main\\.py|main\\.py --platform'], { timeout: 1500 }, (err, stdout) => {
      resolve(!err && !!String(stdout || '').trim());
    });
  });
}

function findReachPython() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(HOME, 'AppData', 'Roaming', 'uv', 'tools', 'agent-reach', 'Scripts', 'python.exe'),
        path.join(HOME, '.local', 'share', 'uv', 'tools', 'agent-reach', 'Scripts', 'python.exe'),
      ]
    : [path.join(HOME, '.local', 'share', 'uv', 'tools', 'agent-reach', 'bin', 'python')];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  return candidates[0];
}

async function openInSharedBrowser(targetUrl) {
  // 优先直连已在运行的 9225 共享浏览器新开标签页：毫秒级响应、不抢 exclusive/start_lock、不打断正在跑的爬虫
  const fast = await cdpOpenTab(targetUrl, 9225, 2500);
  if (fast.ok) {
    if (process.platform === 'darwin') {
      execFile('osascript', ['-e', 'tell application "Chromium" to activate'], { timeout: 1500 }, () => {});
    }
    return { ok: true, fast: true };
  }
  const reachPy = findReachPython();
  if (!fs.existsSync(reachPy)) return { ok: false, err: 'agent-reach python not found' };
  const pyCode = `from agent_reach.runtime import browser; browser.start(${JSON.stringify(targetUrl)}); print('OPENED')`;
  return new Promise((resolve) => {
    execFile(reachPy, ['-c', pyCode], {
      env: Object.assign({}, process.env, { NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' }),
      timeout: 35000,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      resolve({ ok: !err && String(stdout || '').includes('OPENED'), err: (stderr || (err && err.message) || '').trim() });
    });
  });
}

function clearDomainsInSharedBrowser(domains) {
  const reachPy = findReachPython();
  if (!fs.existsSync(reachPy)) return Promise.resolve({ ok: false, err: 'agent-reach python not found' });
  const pyCode = `from agent_reach.runtime import browser; browser.clear_site(${JSON.stringify(domains)}); print('CLEARED')`;
  return new Promise((resolve) => {
    execFile(reachPy, ['-c', pyCode], {
      env: Object.assign({}, process.env, { NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1' }),
      timeout: 12000,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      resolve({ ok: !err && String(stdout || '').includes('CLEARED'), err: (stderr || (err && err.message) || '').trim() });
    });
  });
}

function readUsageMonitors() {
  const apps = [
    { id: 'token-monitor', name: 'Token Monitor', appPath: '/Applications/Token Monitor.app', proc: 'Token Monitor', desc: '监控各 AI 工具 Token 消耗、费用与 5h / Weekly 限额' },
    { id: 'openusage', name: 'OpenUsage', appPath: '/Applications/OpenUsage.app', proc: 'OpenUsage', desc: '原生内置 Antigravity / Claude / Codex / Cursor / Copilot 用量追踪' },
  ];
  const snapPath = path.join(HOME, 'Library', 'Group Containers', 'group.com.javis.tokenmonitor.macos', 'snapshot.json');
  let tmSnapshot = null;
  try {
    if (fs.existsSync(snapPath)) {
      const raw = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
      const stat = fs.statSync(snapPath);
      tmSnapshot = { updatedAt: stat.mtimeMs, data: raw };
    }
  } catch (e) {}
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') {
      return resolve({ apps: apps.map(a => Object.assign({}, a, { installed: false, running: false })), tmSnapshot });
    }
    execFile('ps', ['-axo', 'comm'], { timeout: 3000 }, (_err, stdout) => {
      const out = String(stdout || '');
      const list = apps.map(a => ({
        id: a.id,
        name: a.name,
        desc: a.desc,
        installed: fs.existsSync(a.appPath),
        running: out.includes(a.proc),
      }));
      resolve({ apps: list, tmSnapshot });
    });
  });
}

class MediaReachAdapter extends Adapter {
  constructor() {
    super('media', ['media']);
    this.cache = null;
    this.cacheAt = 0;
    this._snapshotInflight = null;
    this.logs = [];
    this.busy = null;
    this.task = null;
    this._queue = Promise.resolve();
    this._lastPlatAt = {};
    this._breakers = new Map();
    this._watchers = [];
    this.jobs = new Map();
  }

  // 平台级熔断器 + 指数退避（Single-flight + Circuit Breaker + Exponential Backoff）
  checkCircuit(platform) {
    const canon = canonicalPlatform(platform);
    const b = this._breakers.get(canon);
    if (!b) return null;
    const now = Date.now();
    // 登录失效熔断：如果 state.json 记录了比熔断时间更新的真实登录（session_reuse.at），自动解除熔断
    if (b.reason === 'auth_expired') {
      let loginAt = 0;
      try {
        const st = JSON.parse(fs.readFileSync(path.join(HOME, '.agent-reach', 'state.json'), 'utf8')) || {};
        const at = st.session_reuse && st.session_reuse[canon] && st.session_reuse[canon].at;
        if (at) loginAt = Date.parse(at) || 0;
      } catch (e) {}
      if (loginAt > b.openedAt + 1000) {
        this._breakers.delete(canon);
        return null;
      }
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      return { code: 'NEED_LOGIN', reason: 'auth_expired', message: `${pname} 登录已失效（已熔断拦截），请在群星「媒体」中枢重新扫码登录后再试` };
    }
    if (b.until && now < b.until) {
      const remain = Math.max(1, Math.ceil((b.until - now) / 1000));
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      return { code: b.code || 'CIRCUIT_OPEN', reason: b.reason, retryAfterSec: remain, message: `${pname} 处于冷却熔断期（${b.reason}，还剩 ${remain}s），暂不重复请求` };
    }
    return null;
  }

  recordCircuitResult(platform, event, code = 'OK', retryAfterSec = 0) {
    const canon = canonicalPlatform(platform);
    if (!canon) return;
    if (event === 'crawl_ok') {
      this._breakers.delete(canon);
      return;
    }
    const now = Date.now();
    const prev = this._breakers.get(canon) || { fails: 0 };
    if (event === 'auth_expired' || String(code).toUpperCase() === 'NEED_LOGIN') {
      this._breakers.set(canon, { fails: prev.fails + 1, reason: 'auth_expired', code: 'NEED_LOGIN', openedAt: now, until: 0 });
      return;
    }
    const fails = Math.min(prev.fails + 1, 6);
    if (event === 'rate_limited' || event === 'platform_blocked') {
      const waitMs = Math.max(retryAfterSec * 1000, 120000);
      this._breakers.set(canon, { fails, reason: event, code, openedAt: now, until: now + waitMs });
      return;
    }
    // TIMEOUT / upstream_broken：指数退避 15s -> 30s -> 60s -> 120s -> 300s
    const backoffMs = Math.min(300000, 15000 * Math.pow(2, fails - 1));
    this._breakers.set(canon, { fails, reason: event, code, openedAt: now, until: now + backoffMs });
  }

  resetCircuit(platform) {
    const canon = canonicalPlatform(platform);
    if (canon) this._breakers.delete(canon);
  }

  // 事件驱动监听本地会话/风控文件变化，零额外子进程即可实时更新缓存状态
  _setupWatchers() {
    const targets = [
      path.join(HOME, '.agent-reach', 'browser'),
      path.join(HOME, '.agent-reach'),
      path.dirname(DISABLED_FILE),
    ];
    let debounce = null;
    const onChange = () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (this.hub && this.hub.broadcast) this.hub.broadcast();
      }, 500);
      if (debounce.unref) debounce.unref();
    };
    for (const dir of targets) {
      try {
        if (!fs.existsSync(dir)) continue;
        const w = fs.watch(dir, (_ev, fname) => {
          if (!fname || /^(session\.json|state\.json|risk_events\.jsonl|media_disabled\.json)$/.test(String(fname))) {
            onChange();
          }
        });
        w.on('error', () => {});
        if (w.unref) w.unref();
        this._watchers.push(w);
      } catch (e) {}
    }
  }

  // 自动排队防撞车锁：串行保护 9225 共享浏览器，并保证同平台两次抓取至少间隔 10 秒
  enqueue(platform, fn) {
    const plat = String(platform || 'default').toLowerCase();
    const run = this._queue.then(async () => {
      const last = this._lastPlatAt[plat] || 0;
      const gap = 10000 - (Date.now() - last);
      if (last > 0 && gap > 0) {
        await new Promise(r => setTimeout(r, gap));
      }
      try {
        return await fn();
      } finally {
        this._lastPlatAt[plat] = Date.now();
      }
    });
    this._queue = run.catch(() => {});
    return run;
  }

  async init(hub) {
    this.hub = hub;
    this._setupWatchers();
  }

  addLog(cmd, ok, summary) {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    this.logs.unshift({ time, cmd, ok: !!ok, summary: String(summary || '').slice(0, 220) });
    if (this.logs.length > 30) this.logs.length = 30;
  }

  icon(id, res) {
    const safe = String(id || '').replace(/[^a-z0-9_-]/gi, '').toLowerCase();
    const f = path.join(ICON_DIR, safe + '.svg');
    const fallback = path.join(ICON_DIR, 'web.svg');
    const target = fs.existsSync(f) ? f : (fs.existsSync(fallback) ? fallback : null);
    if (!target) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(target).pipe(res);
  }

  _mergeLiveMeta(base) {
    const disabledSet = readDisabledSet();
    const riskMap = readRiskLights();
    const sessMeta = readSessionMeta(riskMap);
    const sessMap = sessMeta.byPlatform;
    const platforms = (base.platforms || []).map(p => {
      const sess = sessMap[p.id] || p.session;
      const isAuthExpired = !!(sess && (sess.code === 'AUTH_EXPIRED' || sess.code === 'EXPIRED'));
      const effectiveLoggedIn = isAuthExpired
        ? false
        : (p._cliLoggedIn === true || (sess && (sess.code === 'ACTIVE' || sess.code === 'EXPIRING' || sess.code === 'SESSION_ONLY')));
      return Object.assign({}, p, {
        icon: `/api/media/icon/${p.id}.svg`,
        enabled: !disabledSet.has(p.id),
        session: sess,
        loggedIn: effectiveLoggedIn,
        risk: riskMap[p.id] || null,
      });
    });
    return Object.assign({}, base, {
      platforms,
      localBrowserSource: sessMeta.localBrowserSource,
      activeCount: platforms.filter(p => p.enabled && p.status !== 'not_added').length,
      enabledCount: platforms.filter(p => p.enabled).length,
      disabledCount: platforms.filter(p => !p.enabled).length,
      loggedInCount: platforms.filter(p => p.enabled && p.loggedIn === true).length,
      busy: this.busy,
      logs: this.logs,
    });
  }

  async snapshot(force = false) {
    // 非强制刷新且已有缓存（5 分钟内）：零子进程，直接融合最新本地 session.json + risk_events.jsonl 返回
    if (!force && this.cache && (Date.now() - this.cacheAt < 300000)) {
      return this._mergeLiveMeta(this.cache);
    }
    // Single-flight 防重入：并发全量刷新合并为同一轮，绝不翻倍 spawn 外部进程
    if (this._snapshotInflight) return this._snapshotInflight;
    this._snapshotInflight = this._fetchFullSnapshot().finally(() => {
      this._snapshotInflight = null;
    });
    return this._snapshotInflight;
  }

  async _fetchFullSnapshot() {
    const disabledSet = readDisabledSet();
    const [doc, ch, br, sk, prof, usage] = await Promise.all([
      runReach(['doctor'], 20000),
      runReach(['channels'], 20000),
      runReach(['browser', 'status'], 15000),
      runReach(['skill'], 15000),
      runReach(['browser', 'profiles'], 10000),
      readUsageMonitors(),
    ]);

    const installed = !!(doc.json && doc.json.ok);
    const docRes = (doc.json && doc.json.result) || {};
    const docMap = {};
    for (const c of (docRes.channels || [])) docMap[c.channel] = c;

    const metaMap = {};
    for (const c of ((ch.json && ch.json.channels) || [])) metaMap[c.name] = c;

    const keys = [...new Set([...Object.keys(PLATFORM_META), ...Object.keys(docMap), ...Object.keys(metaMap)])];
    keys.sort((a, b) => ((PLATFORM_META[a] && PLATFORM_META[a].order) || 99) - ((PLATFORM_META[b] && PLATFORM_META[b].order) || 99) || a.localeCompare(b));
    const riskMap = readRiskLights();
    const sessMeta = readSessionMeta(riskMap);
    const sessMap = sessMeta.byPlatform;
    // 如果共享浏览器里已经有 B 站 SESSDATA，自动同步给 bili-cli 解决 bili-cli#32
    if (sessMap.bilibili && (sessMap.bilibili.code === 'ACTIVE' || sessMap.bilibili.code === 'EXPIRING')) {
      syncBiliFromSharedSession().catch(() => {});
    }

    const platforms = keys.map(id => {
      const d = docMap[id] || {};
      const m = metaMap[id] || {};
      const pm = PLATFORM_META[id] || { name: id, engine: 'reach' };
      const isMC = pm.engine === 'mediacrawler';
      const sess = sessMap[id] || null;
      const isAuthExpired = !!(sess && (sess.code === 'AUTH_EXPIRED' || sess.code === 'EXPIRED'));
      const cliLoggedIn = !!(m.login && m.login.logged_in === true);
      const effectiveLoggedIn = isAuthExpired
        ? false
        : (cliLoggedIn || (sess && (sess.code === 'ACTIVE' || sess.code === 'EXPIRING' || sess.code === 'SESSION_ONLY')));
      return {
        id,
        name: pm.name,
        icon: `/api/media/icon/${id}.svg`,
        enabled: !disabledSet.has(id),
        engine: pm.engine || 'reach',
        description: m.description || pm.desc || '',
        level: isMC ? 'default' : (d.level || m.level || 'optional'),
        status: isMC ? (effectiveLoggedIn ? 'ready' : 'unverified') : (d.status || 'unknown'),
        problems: d.problems || [],
        hint: d.hint || '',
        supportsLogin: isMC ? true : !!m.login,
        _cliLoggedIn: cliLoggedIn,
        loggedIn: effectiveLoggedIn,
        loginVia: isMC ? 'browser' : (m.login ? m.login.via : null),
        session: sess,
        risk: riskMap[id] || null,
      };
    });

    const skillRes = (sk.json && sk.json.result) || {};
    const links = skillRes.links || [];
    const aiPresets = AI_PRESETS.map(p => {
      let linked = false;
      if (p.id === 'codex') {
        linked = !!skillRes.installed;
      } else {
        linked = fs.existsSync(path.join(p.dir, 'agent-reach')) || links.some(l => l.includes(p.match));
      }
      return {
        id: p.id,
        name: p.name,
        dir: p.dir,
        displayDir: p.dir.replace(HOME, '~'),
        linked,
      };
    });

    const profilesRaw = (prof.json && prof.json.result && prof.json.result.profiles) || [];
    const chromeProfiles = profilesRaw.filter(p => !p.dedicated).map(p => p.id);

    const data = {
      installed,
      version: docRes.version || null,
      platforms,
      browser: (br.json && br.json.result) || null,
      chromeProfiles,
      localBrowserSource: sessMeta.localBrowserSource,
      usageMonitors: usage,
      skill: skillRes,
      last30days: {
        installed: fs.existsSync(LAST30DAYS_SCRIPT),
        dir: LAST30DAYS_DIR,
        envFile: LAST30DAYS_ENV,
        hasEnv: fs.existsSync(LAST30DAYS_ENV),
      },
      aiPresets,
      activeCount: platforms.filter(p => p.enabled && p.status !== 'not_added').length,
      enabledCount: platforms.filter(p => p.enabled).length,
      disabledCount: platforms.filter(p => !p.enabled).length,
      loggedInCount: platforms.filter(p => p.enabled && p.loggedIn === true).length,
      at: Date.now(),
    };
    this.cache = data;
    this.cacheAt = Date.now();
    return Object.assign({}, data, { busy: this.busy, logs: this.logs });
  }

  async runAction(body) {
    const op = String(body.op || '');
    const ch = String(body.channel || '').trim();
    const checkCh = () => {
      if (!/^[a-z0-9_-]{1,32}$/.test(ch)) throw new Error('无效的平台标识：' + ch);
    };
    const ensureEnabled = () => {
      const canon = canonicalPlatform(ch);
      if (readDisabledSet().has(canon)) {
        const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
        throw new Error(`平台 ${pname} 已关闭，请先打开该平台的开关`);
      }
    };

    if (op === 'toggle') {
      checkCh();
      const canon = canonicalPlatform(ch);
      const set = readDisabledSet();
      const nextEnabled = body.enabled !== undefined ? !!body.enabled : set.has(canon);
      if (nextEnabled) set.delete(canon); else set.add(canon);
      writeDisabledSet(set);
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      const msg = nextEnabled ? `已开启 ${pname}` : `已关闭 ${pname}（AI 与抓取任务将跳过此平台）`;
      this.addLog(`media toggle ${canon} ${nextEnabled ? 'on' : 'off'}`, true, msg);
      const view = await this.snapshot(false);
      return Object.assign(view, { actionOk: true, message: msg });
    }

    let args = null;
    let label = op;
    let timeoutMs = 120000;

    if (op === 'add') { checkCh(); ensureEnabled(); args = ['add', ch]; label = `添加渠道 ${ch}`; timeoutMs = 300000; }
    else if (op === 'remove') { checkCh(); args = ['remove', ch]; label = `移除 ${ch}`; }
    else if (op === 'login') {
      checkCh();
      ensureEnabled();
      const pm = PLATFORM_META[ch];
      const pname = pm ? pm.name : ch;
      const curSess = readSessionMeta(readRiskLights()).byPlatform[ch];
      const needsClean = !!(curSess && (curSess.code === 'AUTH_EXPIRED' || (curSess.duplicateAuthCookies && curSess.duplicateAuthCookies.length > 0)));
      const crawling = await isMediaCrawlerActive();
      // MediaCrawler 独有平台（抖音/知乎/微博/快手/贴吧）及 B 站：统一用 Agent Reach 共享浏览器打开登录页，所有工具共用同一份 Cookie
      if (ch === 'bilibili' || (pm && pm.engine === 'mediacrawler' && pm.loginUrl)) {
        const targetUrl = ch === 'bilibili' ? 'https://passport.bilibili.com/login' : pm.loginUrl;
        this.busy = `正在用共享浏览器打开 ${pname} 登录页`;
        this.task = { op, channel: ch, label: `打开 ${pname} 共享浏览器登录`, startedAt: Date.now(), stage: `正在拉起共享浏览器并打开 ${targetUrl}…`, lastLine: '' };
        try {
          if (needsClean && pm && pm.domains && pm.domains.length) {
            if (crawling) {
              this.addLog(`shared-browser pre-clean ${ch}`, true, '当前有爬虫正在运行，已跳过独占清 Cookie，直接新开登录标签页（扫码后会覆盖旧会话）');
            } else {
              this.task.stage = `正在清理 ${pname} 旧 Cookie…`;
              const clr = await clearDomainsInSharedBrowser(pm.domains);
              this.addLog(`shared-browser pre-clean ${ch}`, clr.ok, clr.ok ? '登录前已自动清理冲突/失效的旧 Cookie' : ('跳过清旧 Cookie：' + (clr.err || '超时')));
            }
          }
          this.task.stage = `正在打开 ${targetUrl}…`;
          const r = await openInSharedBrowser(targetUrl);
          const msg = r.ok
            ? `已在共享浏览器新标签页打开 ${pname} 登录页${r.fast ? '（不打断当前抓取）' : ''}！登完回来点「刷新状态」即可更新`
            : ('拉起共享浏览器失败：' + (r.err || '未知错误'));
          this.addLog(`shared-browser open ${ch} login`, r.ok, msg);
          // 直接返回实时快照（零子进程，避免在抓取期间跑 6 个 CLI 卡死 20-60s）
          const view = await this.snapshot(false);
          return Object.assign(view, { actionOk: r.ok, message: msg });
        } finally {
          this.busy = null;
          this.task = null;
        }
      }
      if (needsClean && !crawling && pm && pm.domains && pm.domains.length) {
        const clr = await clearDomainsInSharedBrowser(pm.domains);
        this.addLog(`shared-browser pre-clean ${ch}`, clr.ok, clr.ok ? '登录前已自动清理冲突/失效的旧 Cookie' : ('清理旧 Cookie 失败：' + (clr.err || '')));
      }
      args = ['login', ch]; label = `打开 ${ch} 登录窗口`; timeoutMs = 300000;
    }
    else if (op === 'loginImport') { checkCh(); ensureEnabled(); args = ['login', ch, '--import-existing']; label = `从 Chrome 导入 ${ch} 登录`; }
    else if (op === 'loginSync') { checkCh(); ensureEnabled(); args = ['login', ch, '--sync']; label = `同步 ${ch} 登录态`; }
    else if (op === 'logout') {
      checkCh();
      const pm = PLATFORM_META[ch];
      if (pm && pm.engine === 'mediacrawler') {
        this.busy = `正在退出 ${pm.name}`;
        this.task = { op, channel: ch, label: `退出 ${pm.name} 登录`, startedAt: Date.now(), stage: '正在清理共享浏览器中该站点的 Cookie…', lastLine: '' };
        try {
          const r = await clearDomainsInSharedBrowser(pm.domains || []);
          const msg = r.ok ? `已清理 ${pm.name} 登录态` : ('清理失败：' + (r.err || '未知错误'));
          this.addLog(`shared-browser clear ${ch}`, r.ok, msg);
          const view = await this.snapshot(true);
          return Object.assign(view, { actionOk: r.ok, message: msg });
        } finally {
          this.busy = null;
          this.task = null;
        }
      }
      args = ['logout', ch]; label = `退出 ${ch} 登录`;
    }
    else if (op === 'check') { checkCh(); ensureEnabled(); args = ['check', ch]; label = `实测 ${ch}`; timeoutMs = 60000; }
    else if (op === 'browserSetup') { args = ['browser', 'setup']; label = '初始化共享浏览器'; timeoutMs = 300000; }
    else if (op === 'browserStop') { args = ['browser', 'stop']; label = '休眠共享浏览器'; }
    else if (op === 'browserUse') {
      const pid = String(body.profile || '').trim();
      if (!pid || !/^[\w.:@-]{1,120}$/.test(pid)) throw new Error('无效的 Chrome Profile ID');
      args = ['browser', 'use', pid];
      label = `切换 Chrome 导入来源为 ${pid}`;
    } else if (op === 'openMonitor') {
      const id = String(body.app || '');
      const appName = id === 'token-monitor' ? 'Token Monitor' : id === 'openusage' ? 'OpenUsage' : '';
      if (!appName) throw new Error('未知的监控应用');
      if (process.platform !== 'darwin') {
        throw new Error(`${appName} 当前仅提供 macOS 版本`);
      }
      await new Promise((resolve) => execFile('open', ['-a', appName], () => resolve()));
      const msg = `已启动 / 唤起 ${appName}`;
      this.addLog(`open -a "${appName}"`, true, msg);
      const view = await this.snapshot(true);
      return Object.assign(view, { actionOk: true, message: msg });
    }
    else if (op === 'skillLink') {
      let dir = String(body.dir || '').trim();
      if (!dir) throw new Error('请填写 Skill 目录路径');
      if (dir.startsWith('~')) dir = path.join(HOME, dir.slice(1));
      args = ['skill', 'link', dir];
      label = `绑定 AI 目录 ${dir}`;
    } else if (op === 'skillUnlink') {
      let dir = String(body.dir || '').trim();
      if (!dir) throw new Error('缺少 Skill 目录路径');
      if (dir.startsWith('~')) dir = path.join(HOME, dir.slice(1));
      args = ['skill', 'unlink', dir];
      label = `解绑 AI 目录 ${dir}`;
    } else {
      throw new Error('不支持的操作：' + op);
    }

    const stageHint = op === 'add'
      ? '正在安装依赖（首次添加浏览器渠道会下载约 150MB 共享内核，请稍候）…'
      : op === 'login'
      ? '正在拉起共享浏览器登录页，请在弹出窗口中完成扫码/登录…'
      : op === 'browserSetup'
      ? '正在准备共享浏览器与扩展，请稍候…'
      : '正在执行，请稍候…';

    this.busy = label;
    this.task = { op, channel: ch || null, label, startedAt: Date.now(), stage: stageHint, lastLine: '' };
    try {
      const res = await runReachStream(args, timeoutMs, (line) => {
        if (this.task) this.task.lastLine = line.slice(0, 140);
      });
      const j = res.json;
      const ok = j ? !!j.ok : (res.exitCode === 0);
      const errCode = j && j.error ? String(j.error.code || 'ERR').toUpperCase() : (ok ? 'OK' : 'ERR');
      const msg = j
        ? (j.ok
          ? (j.result && (j.result.message || j.result.next) ? String(j.result.message || j.result.next) : `${label}完成`)
          : ((j.error && (j.error.hint || j.error.message || j.error.code)) || `${label}失败`))
        : (ok ? `${label}完成` : (res.stderr || res.stdout || res.errMsg || `退出码 ${res.exitCode}`));
      // 同步更新风控/登录事件与熔断器，保证群星媒体面板即时反映真实登录态
      if (ch) {
        const canon = canonicalPlatform(ch);
        if (op === 'check') {
          const event = ok ? 'crawl_ok'
            : errCode === 'NEED_LOGIN' ? 'auth_expired'
            : errCode === 'RATE_LIMITED' ? 'rate_limited'
            : errCode === 'PLATFORM_BLOCKED' ? 'platform_blocked'
            : 'upstream_broken';
          appendRiskEvent({ platform: canon, source: 'agent-reach', event, requests: 1, code: errCode, detail: `check -> ${msg}` });
          this.recordCircuitResult(canon, event, errCode);
        } else if ((op === 'login' || op === 'loginImport' || op === 'loginSync') && ok) {
          this.resetCircuit(canon);
          appendRiskEvent({ platform: canon, source: 'agent-reach', event: 'crawl_ok', requests: 1, code: 'OK', detail: `${op} -> 登录已更新` });
        } else if (op === 'logout' && ok) {
          this.resetCircuit(canon);
          appendRiskEvent({ platform: canon, source: 'agent-reach', event: 'auth_expired', requests: 1, code: 'NEED_LOGIN', detail: '已手动退出登录' });
        }
      }
      this.addLog('agent-reach ' + args.join(' '), ok, msg);
      const view = await this.snapshot(true);
      return Object.assign(view, { actionOk: ok, message: msg });
    } finally {
      this.busy = null;
      this.task = null;
    }
  }

  progress() {
    if (!this.task) return { busy: false };
    return {
      busy: true,
      op: this.task.op,
      channel: this.task.channel,
      label: this.task.label,
      stage: this.task.stage,
      lastLine: this.task.lastLine,
      elapsedSec: Math.max(0, Math.floor((Date.now() - this.task.startedAt) / 1000)),
    };
  }

  async reportEvent(body) {
    const canon = canonicalPlatform(body && (body.platform || body.channel));
    if (!canon) throw new Error('缺少 platform 参数');
    const code = String((body && body.code) || 'OK').toUpperCase();
    const event = String((body && body.event) || (
      code === 'NEED_LOGIN' ? 'auth_expired'
        : code === 'RATE_LIMITED' ? 'rate_limited'
        : code === 'PLATFORM_BLOCKED' ? 'platform_blocked'
        : code === 'OK' ? 'crawl_ok'
        : 'upstream_broken'
    ));
    const source = String((body && body.source) || 'agent-reach');
    const detail = String((body && body.detail) || '');
    const requests = Math.max(1, Number((body && body.requests) || 1) || 1);
    appendRiskEvent({ platform: canon, source, event, requests, code, detail });
    this.recordCircuitResult(canon, event, code, Number((body && body.retryAfterSec) || 0) || 0);
    this.addLog(`report ${canon} ${event}`, event === 'crawl_ok', `${code}${detail ? ': ' + detail : ''}`);
    if (this.hub && this.hub.broadcast) this.hub.broadcast();
    return this.snapshot(false);
  }

  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/media') return this.snapshot(false);
    if (p === '/api/media/refresh') return this.snapshot(true);
    if (p === '/api/media/progress') return this.progress();
    if (p === '/api/media/action') return this.runAction(body || {});
    if (p === '/api/media/report') return this.reportEvent(body || {});
    if (p === '/api/media/last30days/diagnose') return this.last30daysDiagnose();
    if (p === '/api/media/last30days') return this.last30daysSearch(body || {});
    throw new Error('没有这个接口');
  }

  actions() {
    return {
      status: () => this.snapshot(true),
      check: (args) => this.runAction({ op: 'check', channel: (args && args.channel) || '' }),
      toggle: (args) => this.runAction({ op: 'toggle', channel: (args && args.channel) || '', enabled: args && args.enabled }),
      reportEvent: (args) => this.reportEvent(args || {}),
      reachSearch: (args) => this.enqueue(canonicalPlatform((args && args.channel) || ''), () => this.reachSearch(args || {})),
      crawl: (args) => this.handleCrawl(args || {}),
      crawlStatus: (args) => this.crawlStatus(args || {}),
      last30days: (args) => this.last30daysSearch(args || {}),
      last30daysDiagnose: () => this.last30daysDiagnose(),
    };
  }

  handleCrawl(args) {
    const getComment = !!(args && (args.get_comment === true || String(args.get_comment).toLowerCase() === 'true' || String(args.get_comment).toLowerCase() === 'yes'));
    const useAsync = (args && typeof args.async === 'boolean') ? args.async : getComment;
    if (useAsync) return this.startCrawlJob(args || {});
    return this.enqueue(canonicalPlatform((args && args.platform) || 'xhs'), () => this.crawl(args || {}));
  }

  startCrawlJob(args) {
    const rawPlat = String((args && args.platform) || 'xhs').trim().toLowerCase();
    const mcPlat = MC_PLAT_MAP[rawPlat];
    if (!mcPlat) throw new Error('不支持的 MediaCrawler 平台：' + rawPlat + '（支持 xhs/dy/ks/bili/wb/tieba/zhihu）');
    const canonPlat = MC_CANONICAL[mcPlat] || rawPlat;
    if (readDisabledSet().has(canonPlat)) {
      const pname = (PLATFORM_META[canonPlat] && PLATFORM_META[canonPlat].name) || canonPlat;
      throw new Error(`平台 ${pname} 已在群星媒体中枢关闭，如需抓取请先打开开关`);
    }
    const blocked = this.checkCircuit(canonPlat);
    if (blocked && !(args && args.bypassCircuit)) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, circuitOpen: true, totalLines: 0, files: [], preview: [], error: blocked.message };
    }
    const type = ['search', 'detail', 'creator'].includes(String(args && args.type)) ? String(args.type) : 'search';
    const keywords = String((args && args.keywords) || '').trim();
    if (type === 'search' && !keywords) throw new Error('search 模式必须提供 keywords');
    const saveDir = String((args && args.save_data_path) || path.join(MC_DIR, 'data_mcp', `${mcPlat}_${Date.now()}`)).trim();
    const jobId = `crawl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const job = {
      jobId,
      status: 'queued',
      platform: canonPlat,
      mcPlatform: mcPlat,
      type,
      keywords,
      getComment: !!(args && (args.get_comment === true || String(args.get_comment).toLowerCase() === 'true' || String(args.get_comment).toLowerCase() === 'yes')),
      saveDir,
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      result: null,
      error: null,
    };
    this.jobs.set(jobId, job);
    if (this.jobs.size > 30) {
      const oldest = this.jobs.keys().next().value;
      if (oldest) this.jobs.delete(oldest);
    }

    const jobArgs = Object.assign({}, args, { save_data_path: saveDir });
    this.enqueue(canonPlat, async () => {
      job.status = 'running';
      job.startedAt = Date.now();
      try {
        const res = await this.crawl(jobArgs);
        job.result = res;
        job.status = res.ok ? 'done' : 'error';
        if (!res.ok) job.error = res.error || 'crawl failed';
      } catch (e) {
        job.status = 'error';
        job.error = e.message;
      } finally {
        job.finishedAt = Date.now();
      }
    }).catch(() => {});

    return {
      ok: true,
      async: true,
      jobId,
      status: 'queued',
      platform: canonPlat,
      saveDir,
      tip: '后台抓取任务已创建，请等待 20-30 秒后调用 media_crawl_status（传 job_id）查看进度并拉取抓取结果。',
    };
  }

  crawlStatus(args) {
    const jobId = String((args && (args.job_id || args.jobId)) || '').trim();
    const readRows = Math.min(100, Math.max(0, Number((args && args.read_rows) != null ? args.read_rows : 30)));
    if (!jobId) {
      return {
        ok: true,
        jobs: [...this.jobs.values()].reverse().slice(0, 10).map(j => ({
          jobId: j.jobId, status: j.status, platform: j.platform, keywords: j.keywords,
          getComment: j.getComment, saveDir: j.saveDir,
          elapsedSec: Math.floor(((j.finishedAt || Date.now()) - j.createdAt) / 1000),
          totalLines: j.result ? j.result.totalLines : 0,
        })),
      };
    }
    const job = this.jobs.get(jobId);
    if (!job) throw new Error('未找到抓取任务：' + jobId);
    const elapsedSec = Math.floor(((job.finishedAt || Date.now()) - job.createdAt) / 1000);
    const out = {
      ok: true,
      jobId: job.jobId,
      status: job.status,
      platform: job.platform,
      keywords: job.keywords,
      getComment: job.getComment,
      saveDir: job.saveDir,
      elapsedSec,
      error: job.error,
      files: job.result ? job.result.files : [],
      totalLines: job.result ? job.result.totalLines : 0,
    };
    if (job.status === 'done' && job.result && readRows > 0) {
      const contents = [];
      const comments = [];
      for (const f of (job.result.files || [])) {
        try {
          const lines = fs.readFileSync(f.path, 'utf8').split(/\r?\n/).filter(Boolean).slice(0, readRows);
          const parsed = lines.map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
          if (/comment/i.test(path.basename(f.path))) comments.push(...parsed);
          else contents.push(...parsed);
        } catch (e) {}
      }
      out.contents = contents.slice(0, readRows);
      out.comments = comments.slice(0, readRows);
    }
    return out;
  }

  async reachSearch(args) {
    const channel = String((args && args.channel) || '').trim();
    const action = String((args && args.action) || 'search').trim();
    const query = String((args && (args.query || args.target || args.node)) || '').trim();
    const limit = Math.min(30, Math.max(1, Number((args && args.limit) || 10)));
    if (!/^[a-z0-9_-]{1,32}$/.test(channel)) throw new Error('无效的 channel');
    if (!/^[a-z0-9_-]{1,32}$/.test(action)) throw new Error('无效的 action');
    const canon = canonicalPlatform(channel);
    if (readDisabledSet().has(canon)) {
      const pname = (PLATFORM_META[canon] && PLATFORM_META[canon].name) || canon;
      throw new Error(`平台 ${pname} 已在群星媒体中枢关闭，如需调用请先打开开关`);
    }
    const blocked = this.checkCircuit(canon);
    if (blocked && !(args && args.bypassCircuit)) {
      return { ok: false, channel: canon, circuitOpen: true, error: { code: blocked.code, message: blocked.message, retry_after_seconds: blocked.retryAfterSec || 0 } };
    }

    const cliArgs = [channel, action];
    if (query) cliArgs.push(query);
    if (['search', 'hot', 'node', 'tweets', 'posts', 'jobs'].includes(action)) {
      cliArgs.push('--limit', String(limit));
    }
    const res = await runReach(cliArgs, 90000);
    const j = res.json;
    const ok = j ? !!j.ok : (res.exitCode === 0);
    const errCode = j && j.error ? String(j.error.code || 'ERR').toUpperCase() : (ok ? 'OK' : 'ERR');
    const event = ok ? 'crawl_ok'
      : errCode === 'NEED_LOGIN' ? 'auth_expired'
      : errCode === 'RATE_LIMITED' ? 'rate_limited'
      : errCode === 'PLATFORM_BLOCKED' ? 'platform_blocked'
      : 'upstream_broken';
    const items = (j && Array.isArray(j.items)) ? j.items : [];
    const retryAfterSec = Number((j && j.error && j.error.retry_after_seconds) || 0) || 0;
    appendRiskEvent({
      platform: canon,
      source: 'agent-reach',
      event,
      requests: Math.max(1, items.length),
      code: errCode,
      detail: `${action} ${query.slice(0, 60)} -> ${ok ? items.length + ' items' : ((j && j.error && j.error.message) || res.stderr || res.errMsg || '')}`,
    });
    this.recordCircuitResult(canon, event, errCode, retryAfterSec);
    this.addLog('agent-reach ' + cliArgs.join(' '), ok, ok ? `返回 ${items.length} 条` : errCode);
    if (this.hub && this.hub.broadcast) this.hub.broadcast();
    return j || { ok, stdout: res.stdout.slice(0, 2000), stderr: res.stderr.slice(0, 500) };
  }

  async crawl(args) {
    const rawPlat = String((args && args.platform) || 'xhs').trim().toLowerCase();
    const mcPlat = MC_PLAT_MAP[rawPlat];
    if (!mcPlat) throw new Error('不支持的 MediaCrawler 平台：' + rawPlat + '（支持 xhs/dy/ks/bili/wb/tieba/zhihu）');
    const canonPlat = MC_CANONICAL[mcPlat] || rawPlat;
    if (readDisabledSet().has(canonPlat)) {
      const pname = (PLATFORM_META[canonPlat] && PLATFORM_META[canonPlat].name) || canonPlat;
      throw new Error(`平台 ${pname} 已在群星媒体中枢关闭，如需抓取请先打开开关`);
    }
    const blocked = this.checkCircuit(canonPlat);
    if (blocked && !(args && args.bypassCircuit)) {
      return { ok: false, platform: canonPlat, mcPlatform: mcPlat, circuitOpen: true, totalLines: 0, files: [], preview: [], error: blocked.message };
    }
    const type = ['search', 'detail', 'creator'].includes(String(args && args.type)) ? String(args.type) : 'search';
    const keywords = String((args && args.keywords) || '').trim();
    if (type === 'search' && !keywords) throw new Error('search 模式必须提供 keywords');
    const getComment = (args && (args.get_comment === true || String(args.get_comment).toLowerCase() === 'true' || String(args.get_comment).toLowerCase() === 'yes')) ? 'yes' : 'no';
    const saveDir = String((args && args.save_data_path) || path.join(MC_DIR, 'data_mcp', `${mcPlat}_${Date.now()}`)).trim();

    if (!fs.existsSync(MC_DIR)) throw new Error('未找到 MediaCrawler 目录：' + MC_DIR);

    // 1. 确保 9225 共享浏览器处于唤醒状态
    const brCheck = await runReach(['browser', 'status'], 10000);
    const running = !!(brCheck.json && brCheck.json.result && brCheck.json.result.running);
    if (!running) {
      await openInSharedBrowser('about:blank');
    }

    // 2. 运行 MediaCrawler（默认注入 NO_PROXY 和 --get_comment no 低频防风控）
    const uvBin = process.platform === 'win32'
      ? (fs.existsSync(path.join(HOME, '.local', 'bin', 'uv.exe')) ? path.join(HOME, '.local', 'bin', 'uv.exe') : 'uv')
      : (fs.existsSync('/opt/homebrew/bin/uv') ? '/opt/homebrew/bin/uv' : 'uv');
    const mcArgs = ['run', 'main.py', '--platform', mcPlat, '--type', type, '--save_data_option', 'jsonl', '--get_comment', getComment, '--save_data_path', saveDir];
    if (type === 'search') mcArgs.push('--keywords', keywords);
    else if (type === 'detail' && args.specified_id) mcArgs.push('--specified_id', String(args.specified_id));
    else if (type === 'creator' && args.creator_id) mcArgs.push('--creator_id', String(args.creator_id));

    const sep = process.platform === 'win32' ? ';' : ':';
    const extraPath = process.platform === 'win32'
      ? path.join(HOME, '.local', 'bin')
      : [path.join(HOME, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].join(':');
    const env = Object.assign({}, process.env, {
      PATH: extraPath + (process.env.PATH ? sep + process.env.PATH : ''),
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
    });

    const runRes = await new Promise((resolve) => {
      const child = spawn(uvBin, mcArgs, { cwd: MC_DIR, env, detached: POSIX, stdio: ['ignore', 'pipe', 'pipe'] });
      ACTIVE_CHILDREN.add(child);
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessGroup(child);
      }, 240000);
      child.stdout.on('data', d => { stdout += d.toString('utf8'); if (stdout.length > 8 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); if (stderr.length > 4 * 1024 * 1024) stderr = stderr.slice(-2 * 1024 * 1024); });
      child.on('error', err => {
        clearTimeout(timer);
        ACTIVE_CHILDREN.delete(child);
        resolve({ exitCode: 1, stdout, stderr, errMsg: err.message });
      });
      child.on('close', code => {
        clearTimeout(timer);
        ACTIVE_CHILDREN.delete(child);
        resolve({ exitCode: timedOut ? 124 : (typeof code === 'number' ? code : 1), stdout, stderr, errMsg: timedOut ? 'MediaCrawler 执行超时' : null });
      });
    });

    // 3. 收集落盘的 JSONL 文件与条数
    const files = [];
    let totalLines = 0;
    const preview = [];
    const walk = (dir) => {
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.name.endsWith('.jsonl')) {
            const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/).filter(Boolean);
            totalLines += lines.length;
            files.push({ path: full, count: lines.length });
            for (const l of lines.slice(0, 3)) {
              if (preview.length < 5) try { preview.push(JSON.parse(l)); } catch (e) {}
            }
          }
        }
      } catch (e) {}
    };
    walk(saveDir);

    // 4. 判定风控/登录事件并写入 ~/.agent-reach/risk_events.jsonl
    const combined = (runRes.stdout + '\n' + runRes.stderr + '\n' + (runRes.errMsg || '')).slice(-2000);
    const ok = runRes.exitCode === 0 && (totalLines > 0 || !/Error|Traceback/i.test(combined));
    let event = 'crawl_ok';
    let code = 'OK';
    if (!ok) {
      if (/没有权限|NEED_LOGIN|login|qrcode|u_login|TargetClosedError/i.test(combined)) { event = 'auth_expired'; code = 'NEED_LOGIN'; }
      else if (/429|rate|频繁|限流/i.test(combined)) { event = 'rate_limited'; code = 'RATE_LIMITED'; }
      else if (/captcha|滑块|验证|风控/i.test(combined)) { event = 'platform_blocked'; code = 'PLATFORM_BLOCKED'; }
      else { event = 'upstream_broken'; code = 'CRAWL_ERR'; }
    }
    appendRiskEvent({
      platform: canonPlat,
      source: 'mediacrawler',
      event,
      requests: Math.max(1, totalLines),
      code,
      detail: `${type} kw="${keywords.slice(0, 50)}" comments=${getComment === 'yes'} -> ${ok ? totalLines + ' rows' : combined.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ')}`,
    });
    this.recordCircuitResult(canonPlat, event, code);
    this.addLog(`mediacrawler ${mcPlat} ${type}`, ok, ok ? `抓取 ${totalLines} 条 -> ${saveDir}` : code);
    if (this.hub && this.hub.broadcast) this.hub.broadcast();

    return {
      ok,
      platform: canonPlat,
      mcPlatform: mcPlat,
      saveDir,
      totalLines,
      files,
      preview,
      error: ok ? null : combined.slice(-600),
    };
  }

  async last30daysDiagnose() {
    const installed = fs.existsSync(LAST30DAYS_SCRIPT);
    if (!installed) {
      return { ok: false, installed: false, dir: LAST30DAYS_DIR, error: 'last30days-skill 未安装' };
    }
    const res = await runLast30Days(['--diagnose'], 30000);
    const j = res.json;
    const ok = res.exitCode === 0 && !!j;
    this.addLog('last30days --diagnose', ok, ok ? `可用源: ${(j.available_sources || []).join(', ')}` : (res.errMsg || res.stderr.slice(0, 120)));
    return {
      ok,
      installed: true,
      dir: LAST30DAYS_DIR,
      envFile: LAST30DAYS_ENV,
      hasEnv: fs.existsSync(LAST30DAYS_ENV),
      diagnose: j,
      error: ok ? null : (res.errMsg || res.stderr || res.stdout.slice(-400)),
    };
  }

  async last30daysSearch(args) {
    const topic = String((args && (args.topic || args.query)) || '').trim();
    if (!topic) throw new Error('last30days 必须提供 topic 参数');
    const rawSources = String((args && args.sources) || '').trim();
    const disabledSet = readDisabledSet();
    let allowedSources = [];
    if (rawSources) {
      const reqList = rawSources.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
      const blocked = reqList.filter(s => disabledSet.has(canonicalPlatform(s)));
      if (blocked.length === reqList.length) {
        throw new Error(`请求的平台均已在群星媒体中枢关闭：${blocked.join(', ')}`);
      }
      allowedSources = reqList.filter(s => !disabledSet.has(canonicalPlatform(s)));
    }
    const mode = ['quick', 'deep'].includes(String(args && args.mode)) ? String(args.mode) : 'quick';
    const emit = ['json', 'compact', 'md', 'context'].includes(String(args && args.emit)) ? String(args.emit) : 'json';
    const days = Math.min(90, Math.max(1, Number((args && args.days) || 30) || 30));
    const maxResults = Math.min(50, Math.max(1, Number((args && args.max_results) || 20) || 20));

    const cliArgs = [topic, '--research-only', `--emit=${emit}`, '--days', String(days), '--max-results', String(maxResults)];
    if (mode === 'quick') cliArgs.push('--quick');
    else if (mode === 'deep') cliArgs.push('--deep');
    if (allowedSources.length > 0) cliArgs.push('--search', allowedSources.join(','));

    const res = await runLast30Days(cliArgs, mode === 'deep' ? 180000 : 120000);
    const j = res.json;
    const ok = res.exitCode === 0 && (emit !== 'json' || !!j);
    const count = (j && Array.isArray(j.results)) ? j.results.length : 0;
    const platTag = allowedSources.length === 1 ? canonicalPlatform(allowedSources[0]) : 'last30days';
    appendRiskEvent({
      platform: platTag,
      source: 'last30days',
      event: ok ? 'crawl_ok' : 'upstream_broken',
      requests: Math.max(1, count),
      code: ok ? 'OK' : 'ERR',
      detail: `topic="${topic.slice(0, 50)}" sources=${allowedSources.join(',') || 'auto'} -> ${ok ? count + ' items' : (res.errMsg || res.stderr.slice(-160))}`,
    });
    this.addLog(`last30days "${topic.slice(0, 30)}"`, ok, ok ? `返回 ${count} 条 (${allowedSources.join(',') || 'auto'})` : (res.errMsg || '执行失败'));
    if (this.hub && this.hub.broadcast) this.hub.broadcast();

    return {
      ok,
      topic,
      sources: allowedSources.length ? allowedSources : ['auto'],
      days,
      mode,
      emit,
      count,
      source_status: (j && j.source_status) || null,
      data: j || null,
      output: j ? null : res.stdout.slice(0, 12000),
      error: ok ? null : (res.errMsg || res.stderr.slice(-600) || res.stdout.slice(-600)),
    };
  }

  async act(action, _devId, args) {
    if (action === 'status') return this.snapshot(true);
    if (action === 'check') return this.runAction({ op: 'check', channel: (args && args.channel) || '' });
    if (action === 'toggle') return this.runAction({ op: 'toggle', channel: (args && args.channel) || '', enabled: args && args.enabled });
    if (action === 'reportEvent') return this.reportEvent(args || {});
    if (action === 'reachSearch') return this.enqueue(canonicalPlatform((args && args.channel) || ''), () => this.reachSearch(args || {}));
    if (action === 'crawl') return this.handleCrawl(args || {});
    if (action === 'crawlStatus') return this.crawlStatus(args || {});
    if (action === 'last30days') return this.last30daysSearch(args || {});
    if (action === 'last30daysDiagnose') return this.last30daysDiagnose();
    throw new Error('没有这个动作：' + action);
  }

  async probe() {
    return {
      _note: this.cache
        ? { version: this.cache.version, active: this.cache.activeCount, loggedIn: this.cache.loggedInCount }
        : { ready: true },
    };
  }
}

MediaReachAdapter.readSessionMeta = readSessionMeta;
MediaReachAdapter.readRiskLights = readRiskLights;
module.exports = MediaReachAdapter;
