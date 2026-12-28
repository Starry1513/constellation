// B站链接识别与解析：支持 bilibili.com/video/BV...、av...、b23.tv 短链、live.bilibili.com、bangumi、space、opus 等。
// 纯零依赖实现，供剪贴板监听与手机端灵动岛快捷跳转使用。

const URL_RE = /https?:\/\/[^\s"'<>\]）】]+/gi;
const BILI_HOST_RE = /(^|\.)bilibili\.com$|(^|\.)b23\.tv$/i;
const BVID_RE = /\b(BV[0-9A-Za-z]{10})\b/;
const AVID_RE = /\/video\/av(\d+)/i;

function cleanUrl(raw) {
  return String(raw || '').trim().replace(/[),.;!?，。；！？、]+$/, '');
}

function extractInlineTitle(text, matchedUrl) {
  const s = String(text || '');
  // 常见 B站 App 分享格式：「【视频标题】 https://b23.tv/xxx」或「《标题》 https://...」
  const bracket = s.match(/【([^【】]{2,120})】/);
  if (bracket && bracket[1]) return bracket[1].trim();
  const angle = s.match(/《([^《》]{2,120})》/);
  if (angle && angle[1]) return angle[1].trim();
  // 如果 URL 前面有一段简洁中文/英文描述，取出来作为标题
  const idx = s.indexOf(matchedUrl);
  if (idx > 2) {
    const before = s.slice(0, idx).replace(/[\r\n]+/g, ' ').replace(/[-–—:|：]+$/, '').trim();
    if (before.length >= 2 && before.length <= 100 && !/^https?:\/\//i.test(before)) {
      return before;
    }
  }
  return '';
}

function classifyUrl(rawUrl, inlineTitle = '') {
  let u;
  try {
    u = new URL(rawUrl);
  } catch (e) {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!BILI_HOST_RE.test(host)) return null;

  const pathname = u.pathname || '';
  const bvMatch = (pathname + ' ' + u.search).match(BVID_RE);
  const avMatch = pathname.match(AVID_RE);
  const tParam = u.searchParams.get('t');
  const tSuffix = tParam && /^\d+/.test(tParam) ? ` · ${tParam.replace(/s$/i, '')}s` : '';

  if (bvMatch) {
    const bvid = bvMatch[1];
    return {
      url: rawUrl,
      deepUrl: `bilibili://video/${bvid}`,
      kind: 'video',
      id: bvid,
      bvid,
      title: inlineTitle || '检测到 B站视频链接',
      sub: `哔哩哔哩 · ${bvid}${tSuffix}`,
      pkg: 'tv.danmaku.bili',
      cta: '打开 B站',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: !inlineTitle
    };
  }
  if (avMatch) {
    const aid = avMatch[1];
    return {
      url: rawUrl,
      deepUrl: `bilibili://video/${aid}`,
      kind: 'video',
      id: 'av' + aid,
      aid,
      title: inlineTitle || '检测到 B站视频链接',
      sub: `哔哩哔哩 · av${aid}${tSuffix}`,
      pkg: 'tv.danmaku.bili',
      cta: '打开 B站',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: !inlineTitle
    };
  }
  if (host === 'live.bilibili.com' || host.endsWith('.live.bilibili.com')) {
    const room = (pathname.match(/^\/(?:h5\/)?(\d+)/) || [])[1] || '';
    return {
      url: rawUrl,
      deepUrl: room ? `bilibili://live/${room}` : '',
      kind: 'live',
      id: room ? 'live:' + room : 'live',
      title: inlineTitle || '检测到 B站直播间',
      sub: room ? `哔哩哔哩直播 · 房间 ${room}` : '点击跳转哔哩哔哩直播',
      pkg: 'tv.danmaku.bili',
      cta: '进直播间',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: false
    };
  }
  if (host === 'space.bilibili.com') {
    const uid = (pathname.match(/^\/(\d+)/) || [])[1] || '';
    return {
      url: rawUrl,
      deepUrl: uid ? `bilibili://space/${uid}` : '',
      kind: 'space',
      id: uid ? 'uid:' + uid : 'space',
      title: inlineTitle || '检测到 B站 UP 主主页',
      sub: uid ? `哔哩哔哩 · UID ${uid}` : '点击跳转哔哩哔哩',
      pkg: 'tv.danmaku.bili',
      cta: '打开 B站',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: false
    };
  }
  if (host === 'b23.tv' || host.endsWith('.b23.tv')) {
    return {
      url: rawUrl,
      deepUrl: '',
      kind: 'short',
      id: pathname.replace(/^\/+/, '') || 'b23',
      title: inlineTitle || '检测到 B站分享链接',
      sub: `哔哩哔哩 · ${host}${pathname}`,
      pkg: 'tv.danmaku.bili',
      cta: '打开 B站',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: true
    };
  }
  if (pathname.includes('/bangumi/play/')) {
    const ep = (pathname.match(/\/bangumi\/play\/((?:ep|ss)\d+)/i) || [])[1] || '';
    return {
      url: rawUrl,
      deepUrl: '',
      kind: 'bangumi',
      id: ep || 'bangumi',
      title: inlineTitle || '检测到 B站番剧链接',
      sub: ep ? `哔哩哔哩番剧 · ${ep}` : '点击跳转哔哩哔哩番剧',
      pkg: 'tv.danmaku.bili',
      cta: '打开 B站',
      accent: '#FB7299',
      appName: '哔哩哔哩',
      iconUrl: '/icons/apps/tv.danmaku.bili.png',
      needsResolve: false
    };
  }
  return {
    url: rawUrl,
    deepUrl: '',
    kind: 'page',
    id: host + pathname.slice(0, 24),
    title: inlineTitle || '检测到 B站链接',
    sub: `点击跳转哔哩哔哩 · ${host}`,
    pkg: 'tv.danmaku.bili',
    cta: '打开 B站',
    accent: '#FB7299',
    appName: '哔哩哔哩',
    iconUrl: '/icons/apps/tv.danmaku.bili.png',
    needsResolve: false
  };
}

/** 从剪贴板文本里提取首个 B站链接，未匹配返回 null */
function parseBiliClip(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 4000) return null;
  const matches = s.match(URL_RE);
  if (matches) {
    for (const raw of matches) {
      const cleaned = cleanUrl(raw);
      const inlineTitle = extractInlineTitle(s, cleaned);
      const info = classifyUrl(cleaned, inlineTitle);
      if (info) return info;
    }
  }
  // 兼容纯 BV 号粘贴（例如直接复制 "BV1GJ411x7h7"）
  const bareBv = s.match(/^(BV[0-9A-Za-z]{10})$/);
  if (bareBv) {
    return classifyUrl(`https://www.bilibili.com/video/${bareBv[1]}`, '');
  }
  return null;
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = 2400) {
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: ctrl.signal
    }, opts));
  } finally {
    clearTimeout(tm);
  }
}

/** 解析 b23.tv 短链并补全视频标题与 UP 主名（超时自动保留基础信息，不阻塞弹窗） */
async function resolveBiliClip(text, { fetchImpl } = {}) {
  let info = parseBiliClip(text);
  if (!info) return null;
  const doFetch = fetchImpl || fetchWithTimeout;
  const inlineTitle = info.title && !/^检测到 B站/.test(info.title) ? info.title : '';

  // 1. 展开 b23.tv 短链，拿到规范 BV/live/bangumi URL
  if (info.kind === 'short') {
    try {
      let r = await doFetch(info.url, { method: 'HEAD', redirect: 'manual' }, 2200);
      if (r && r.status === 405) r = await doFetch(info.url, { method: 'GET', redirect: 'manual' }, 2200);
      const loc = r && r.headers && (typeof r.headers.get === 'function' ? r.headers.get('location') : r.headers.location);
      if (loc && /^https?:\/\//i.test(loc)) {
        const expanded = classifyUrl(cleanUrl(loc), inlineTitle);
        if (expanded) {
          expanded.shortUrl = info.url;
          info = expanded;
        }
      }
    } catch (e) {}
  }

  // 2. 拉取 B站视频真实标题 + UP 主（已有分享标题也会顺带补上 UP 主名）
  if (info.bvid || info.aid) {
    try {
      const qs = info.bvid ? `bvid=${encodeURIComponent(info.bvid)}` : `aid=${encodeURIComponent(info.aid)}`;
      const r = await doFetch(`https://api.bilibili.com/x/web-interface/view?${qs}`, { method: 'GET' }, 2200);
      const j = r && typeof r.json === 'function' ? await r.json() : null;
      const d = j && j.code === 0 && j.data;
      if (d) {
        if (d.title) info.title = String(d.title).trim().slice(0, 100);
        if (d.owner && d.owner.name) {
          info.author = String(d.owner.name).trim();
          info.sub = `哔哩哔哩 · UP主 ${info.author}`;
        }
        if (d.bvid && !info.bvid) {
          info.bvid = d.bvid;
          info.deepUrl = `bilibili://video/${d.bvid}`;
        }
      }
    } catch (e) {}
  }

  return info;
}

module.exports = { parseBiliClip, resolveBiliClip, classifyUrl, extractInlineTitle };
