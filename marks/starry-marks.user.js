// ==UserScript==
// @name         群星 · 英语标记
// @namespace    starry.constellation.marks
// @version      1.0.6
// @description  看 YouTube 时点「猜」(G) 或「查」(L) 标记，视频不停；看完点「导出」，每个标记前后的字幕句子交给群星，周末一起总结。
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @run-at       document-start
// @sandbox      JavaScript
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      www.youtube.com
// @connect      m.youtube.com
// @connect      *
// @noframes
// @downloadURL  __SELFURL__
// @updateURL    __SELFURL__
// ==/UserScript==
(function () {
  'use strict';
  const HUBS = '__HUBS__';                 // 群星装脚本时填上：家里局域网地址、Tailscale 地址、本机
  const TOKEN = '__TOKEN__';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const pageFn = f => (typeof exportFunction === 'function' ? exportFunction(f, W) : f);
  // 平板 Firefox 常开"桌面版网站"，UA 里看不出安卓，所以再看有没有触屏
  const DEVICE = GM_getValue('device', /Android|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Linux/i.test(navigator.platform)) ? 'pad' : 'pc');
  const log = (...a) => console.log('[群星标记]', ...a);

  /* ---------- 1. 字幕解析 ---------- */
  const tracks = {};                       // videoId → { lang → { kind, lines:[{t,d,text}] } }
  function vidOf(u) { try { return new URL(u, location.href).searchParams.get('v'); } catch (e) { return null; } }
  function parseCaptions(txt) {
    txt = String(txt || '').trim(); if (!txt) return [];
    const out = [];
    if (txt[0] === '{') {
      const j = JSON.parse(txt);
      for (const ev of j.events || []) {
        if (!ev.segs) continue;
        const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
        if (text) out.push({ t: (ev.tStartMs || 0) / 1000, d: (ev.dDurationMs || 0) / 1000, text });
      }
    } else if (txt[0] === '<') {
      const doc = new DOMParser().parseFromString(txt, 'text/xml');
      for (const p of doc.querySelectorAll('p, text')) {
        const ms = p.hasAttribute('t'), t = +(p.getAttribute('t') || p.getAttribute('start') || 0), d = +(p.getAttribute('d') || p.getAttribute('dur') || 0);
        const text = (p.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) out.push({ t: ms ? t / 1000 : t, d: ms ? d / 1000 : d, text });
      }
    }
    return out.sort((a, b) => a.t - b.t);
  }
  function gotCaptions(url, txt) {
    try {
      const u = new URL(url, location.href), v = u.searchParams.get('v');
      if (!v) return;
      const lines = parseCaptions(txt);
      if (!lines.length) return;
      const lang = (u.searchParams.get('tlang') ? 'tl-' + u.searchParams.get('tlang') : u.searchParams.get('lang')) || '?';
      (tracks[v] = tracks[v] || {})[lang] = { kind: u.searchParams.get('kind') || '', lines, url: u.href };
      log('拿到字幕', v, lang, lines.length + ' 句');
    } catch (e) { log('解析字幕失败', e); }
  }
  const isTT = u => /\/api\/timedtext/.test(String(u || ''));
  // 不去改 YouTube 自己的网络请求（Firefox 里改了会让播放器加载不出来），字幕在需要时自己去取，见 quietFetch

  /* ---------- 2. 当前视频 ---------- */
  const player = () => { const p = document.getElementById('movie_player') || document.querySelector('.html5-video-player'); return p && (p.wrappedJSObject || p); };
  const video = () => document.querySelector('video.html5-main-video') || document.querySelector('video');
  const curVid = () => vidOf(location.href) || ((location.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/) || [])[1]);
  function curTitle() {
    try { const r = player().getVideoData(); if (r && r.title) return r.title; } catch (e) {}
    return document.title.replace(/ - YouTube$/, '');
  }
  const fmt = s => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  function onScreenCaption() {
    const segs = [...document.querySelectorAll('.ytp-caption-segment, .caption-visual-line, .ytp-caption-window-container .captions-text')];
    return [...new Set(segs.map(s => s.textContent.trim()).filter(Boolean))].join(' ').slice(0, 500);
  }

  /* ---------- 3. 标记存在本地，随时补发给群星（群星按 id 去重） ---------- */
  const load = () => { try { return JSON.parse(GM_getValue('marks', '[]')); } catch (e) { return []; } };
  const save = a => GM_setValue('marks', JSON.stringify(a.slice(-2000)));
  function pickTrack(v) {
    const T = tracks[v]; if (!T) return null;
    const keys = Object.keys(T);
    const k = keys.find(k => /^en/.test(k) && T[k].kind !== 'asr') || keys.find(k => /^en/.test(k)) || keys.find(k => !/^tl-/.test(k)) || keys[0];
    return k ? Object.assign({ lang: k }, T[k]) : null;
  }
  function zhTrack(v) {
    const T = tracks[v] || {}, k = Object.keys(T).find(k => /zh/.test(k));
    return k ? T[k].lines : null;
  }
  function zhAt(zh, t) {
    if (!zh) return undefined;
    let best = null; for (const z of zh) if (Math.abs(z.t - t) < 1.6 && (!best || Math.abs(z.t - t) < Math.abs(best.t - t))) best = z;
    return best ? best.text : undefined;
  }
  function context(lines, t) {
    // 听到 → 反应过来 → 点按钮，大概晚 1～2 秒：所以"命中句"取 t-1.5 秒时正在说的那句
    const k = t - 1.5;
    let hit = -1;
    for (let i = 0; i < lines.length; i++) if (lines[i].t <= k + 0.3) hit = i; else break;
    if (hit < 0) hit = 0;
    const a = Math.max(0, hit - 4), b = Math.min(lines.length, hit + 3);
    return lines.slice(a, b).map((l, i) => ({ t: Math.round(l.t * 10) / 10, text: l.text, hit: a + i === hit || (a + i === hit + 1 && lines[hit + 1].t <= t) }));
  }
  function enrich(m) {
    if (m.ctx && m.ctx.length && /^en/.test(m.lang || '')) return false;   // 已经是英文原文了
    const tr = pickTrack(m.videoId); if (!tr || (m.ctx && !/^en/.test(tr.lang))) return false;
    const zh = /^en/.test(tr.lang) ? zhTrack(m.videoId) : null;
    m.ctx = context(tr.lines, m.t).map(c => Object.assign(c, zh ? { zh: zhAt(zh, c.t) } : {})); m.lang = tr.lang + (tr.kind === 'asr' ? '(自动)' : '');
    return true;
  }

  let hubOk = GM_getValue('hub', '');
  function req(method, path, data, hub) {
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method, url: hub + path, timeout: 4000, data: data ? JSON.stringify(data) : undefined,
      headers: { 'Content-Type': 'application/json', 'X-Starry-Token': TOKEN },
      onload: r => r.status === 200 ? ok(JSON.parse(r.responseText)) : no(new Error('群星回 ' + r.status + ' ' + r.responseText.slice(0, 80))),
      onerror: () => no(new Error('连不上 ' + hub)), ontimeout: () => no(new Error('超时 ' + hub))
    }));
  }
  async function send(list) {
    const order = [...new Set([hubOk, ...HUBS].filter(Boolean))];
    let err;
    for (const h of order) {
      try { const r = await req('POST', '/api/marks', { marks: list }, h); if (h !== hubOk) GM_setValue('hub', hubOk = h); return r; }
      catch (e) { err = e; }
    }
    throw err || new Error('没有群星地址');
  }
  async function flush() {
    const all = load(), todo = all.filter(m => !m.sent || m.dirty);
    if (!todo.length) return { n: 0 };
    const r = await send(todo.map(({ sent, dirty, ...m }) => m));
    const ids = new Set(todo.map(m => m.id));
    const now = load(); for (const m of now) if (ids.has(m.id)) { m.sent = Date.now(); delete m.dirty; }
    save(now); return { n: todo.length, total: r.total };
  }

  function mark(kind) {
    const v = curVid(), vd = video();
    if (!v || !vd) return toast('这页没有在放的视频');
    const t = vd.currentTime;
    const m = { id: v + '-' + Math.round(t * 10) + '-' + Date.now().toString(36), kind, src: 'youtube', device: DEVICE, at: Date.now(),
      videoId: v, url: 'https://www.youtube.com/watch?v=' + v + '&t=' + Math.floor(Math.max(0, t - 3)) + 's', title: curTitle(), t: Math.round(t * 10) / 10, text: onScreenCaption() || undefined };
    enrich(m);
    const all = load(); all.push(m); save(all);
    toast((kind === 'G' ? '猜猜看' : '查过了') + ' · ' + fmt(t) + (m.ctx ? '' : '（字幕导出时再补）'), kind);
    refresh();
    if (!(pickTrack(v) && /^en/.test(pickTrack(v).lang))) quietFetch(v).then(ok => { if (ok) { const all = load(); let n = 0; for (const x of all) if (x.videoId === v && enrich(x)) { x.dirty = true; n++; } if (n) { save(all); flush().catch(() => {}); } } });
    flush().catch(() => {});
  }

  /* ---------- 4. 导出：拿到这个视频的字幕 → 给每个标记补上前后句子 → 交给群星 ---------- */
  // 用 Tampermonkey 的请求取字幕：Firefox 里脚本自己的 fetch 会被当成跨域，GM 请求不受限
  function getText(u) {
    u = new URL(u, location.href).href;
    return new Promise((ok, no) => GM_xmlhttpRequest({ method: 'GET', url: u, timeout: 8000,
      onload: r => r.status === 200 ? ok(r.responseText) : no(new Error('HTTP ' + r.status)), onerror: () => no(new Error('网络')), ontimeout: () => no(new Error('超时')) }));
  }
  async function quietFetch(v) {
    // 不打扰播放的拿法：①把播放器刚才请求过的字幕地址再要一次 ②用视频信息里的字幕地址
    // 你开着"自动翻译成中文"时，播放器要的是翻译后的字幕；去掉 tlang 就是原文（英文）
    const urls = [...new Set(performance.getEntriesByType('resource').map(e => e.name).filter(u => isTT(u) && vidOf(u) === v)
      .flatMap(u => {
        // 你的 YouTube 默认放中文字幕：把同一个请求改成要英文（人工字幕优先，没有再要自动字幕），原来那份留着当中文对照
        const en = new URL(u); en.searchParams.delete('tlang'); en.searchParams.set('lang', 'en'); en.searchParams.delete('kind');
        const asr = new URL(en.href); asr.searchParams.set('kind', 'asr');
        const orig = new URL(u); orig.searchParams.delete('tlang');
        return [en.href, asr.href, orig.href, u];
      }))];
    try {
      const pr = player() && player().getPlayerResponse && player().getPlayerResponse();
      const ct = pr && pr.captions && pr.captions.playerCaptionsTracklistRenderer && pr.captions.playerCaptionsTracklistRenderer.captionTracks;
      if (ct && pr.videoDetails && pr.videoDetails.videoId === v) {
        const en = ct.find(c => /^en/.test(c.languageCode) && c.kind !== 'asr') || ct.find(c => /^en/.test(c.languageCode)) || ct[0];
        if (en) urls.push(en.baseUrl + '&fmt=json3');
      }
    } catch (e) {}
    for (const u of urls) {
      const pt = pickTrack(v); if (pt && /^en/.test(pt.lang) && zhTrack(v)) return true;
      try { gotCaptions(u, await getText(u)); } catch (e) { log('取字幕失败', u.slice(0, 80), e); }
    }
    return !!pickTrack(v) && /^en/.test(pickTrack(v).lang);
  }
  async function loudFetch(v) {
    // 让播放器自己打开英文字幕（这样请求带 YouTube 的校验），拿到后再恢复原样
    const p = player(); if (!p || !p.getOption) return false;
    let before = null;
    try {
      p.loadModule('captions');
      before = p.getOption('captions', 'track');
      const list = p.getOption('captions', 'tracklist') || [];
      const en = [...list].find(c => /^en/.test(c.languageCode) && c.kind !== 'asr') || [...list].find(c => /^en/.test(c.languageCode)) || list[0];
      if (!en) return false;
      const arg = typeof cloneInto === 'function' ? cloneInto({ languageCode: en.languageCode, kind: en.kind || '' }, W) : { languageCode: en.languageCode, kind: en.kind || '' };
      p.setOption('captions', 'track', arg);
    } catch (e) { log('打开字幕失败', e); }
    for (let i = 0; i < 10 && !pickTrack(v); i++) { await new Promise(r => setTimeout(r, 500)); await quietFetch(v); }
    try { if (!before || !before.languageCode) { p.unloadModule('captions'); } else p.setOption('captions', 'track', before); } catch (e) {}
    return !!pickTrack(v);
  }
  async function exportNow() {
    const v = curVid();
    const all = load(), mine = all.filter(m => m.videoId === v && !/^en/.test(m.lang || ''));
    if (v && mine.length && !(pickTrack(v) && /^en/.test(pickTrack(v).lang))) { toast('正在拿字幕…'); (await quietFetch(v)) || (await loudFetch(v)); }
    let filled = 0;
    for (const m of all) if (m.videoId === v && enrich(m)) { m.dirty = true; filled++; }
    save(all);
    const left = all.filter(m => m.videoId === v && !(m.ctx && m.ctx.length)).length;
    try {
      const r = await flush();
      toast((r.n ? '已交给群星：' + r.n + ' 条' : '这个视频的标记都已经交给群星了') + (left ? '；' + left + ' 条没拿到字幕（这个视频可能没有英文字幕）' : '') + (r.total ? ' · 收件箱共 ' + r.total + ' 条' : ''), 'ok', 5000);
    } catch (e) { toast('交不上：' + e.message + '。标记都存在本地，下次会自动补发', 'err', 6000); }
    refresh();
  }

  /* ---------- 5. 界面：右下角一小条，全屏时跟进全屏 ---------- */
  let bar, tip, tipT;
  const css = `
  #starry-mk{position:fixed;right:14px;bottom:76px;z-index:2147483646;display:flex;gap:6px;align-items:center;font:500 13px/1 system-ui,sans-serif;opacity:.55;transition:opacity .2s}
  #starry-mk:hover,#starry-mk.on{opacity:1}
  #starry-mk button{all:unset;cursor:pointer;padding:7px 10px;border-radius:16px;background:rgba(20,22,40,.82);color:#ffe7a8;border:1px solid rgba(255,217,138,.45);-webkit-tap-highlight-color:transparent;user-select:none}
  #starry-mk button:active{transform:scale(.94)}
  #starry-mk .n{color:#9ab}
  #starry-tip{position:fixed;left:50%;bottom:120px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:10px;background:rgba(20,22,40,.9);color:#fff;font:14px/1.4 system-ui,sans-serif;pointer-events:none;max-width:80vw;text-align:center}
  #starry-tip.G{border:1px solid #ffd98a} #starry-tip.L{border:1px solid #8ad1ff} #starry-tip.err{border:1px solid #ff8a8a}
  .ytp-fullscreen #starry-mk, :fullscreen #starry-mk{bottom:90px}`;
  function ui() {
    if (bar || !document.body) return;
    const st = document.createElement('style'); st.textContent = css; document.documentElement.appendChild(st);
    bar = document.createElement('div'); bar.id = 'starry-mk';
    // YouTube 开了 Trusted Types，不能用 innerHTML，一个个建
    for (const [k, txt, title] of [['G', '猜', '猜猜看：这个词我先猜，后面再说（快捷键 G）'], ['L', '查', '查过了：这里我查了（快捷键 L）'], ['X', '导出 ', '把这个视频的标记连同字幕交给群星']]) {
      const b = document.createElement('button'); b.dataset.k = k; b.title = title; b.textContent = txt;
      if (k === 'X') { const n = document.createElement('span'); n.className = 'n'; b.appendChild(n); }
      bar.appendChild(b);
    }
    bar.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      e.preventDefault(); e.stopPropagation();
      b.dataset.k === 'X' ? exportNow() : mark(b.dataset.k);
    }, true);
    for (const ev of ['mousedown', 'touchstart', 'pointerdown', 'dblclick']) bar.addEventListener(ev, e => e.stopPropagation(), true);
    tip = document.createElement('div'); tip.id = 'starry-tip'; tip.style.display = 'none';
    document.body.append(bar, tip);
    refresh();
  }
  function place() {
    if (!bar) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const host = fs && fs.tagName !== 'VIDEO' ? fs : document.body;
    if (bar.parentNode !== host) host.append(bar, tip);
    bar.style.display = curVid() ? '' : 'none';
  }
  function refresh() {
    if (!bar) return;
    const v = curVid(), all = load();
    const mine = all.filter(m => m.videoId === v).length, pend = all.filter(m => !m.sent || m.dirty).length;
    bar.querySelector('.n').textContent = mine ? mine + (pend ? '·' + pend + '待交' : '') : (pend ? pend + '待交' : '');
    place();
  }
  function toast(s, cls, ms) {
    if (!tip) return log(s);
    tip.textContent = s; tip.className = cls || ''; tip.style.display = '';
    bar && bar.classList.add('on');
    clearTimeout(tipT); tipT = setTimeout(() => { tip.style.display = 'none'; bar && bar.classList.remove('on'); }, ms || 1800);
  }

  // 快捷键：G = 猜，L = 查（YouTube 自己的 L 是快进 10 秒，这里拦下来不让它快进）
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target, tag = (t && t.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag) || (t && t.isContentEditable)) return;
    const k = e.key && e.key.toLowerCase();
    if ((k === 'g' || k === 'l') && curVid() && video()) { e.preventDefault(); e.stopImmediatePropagation(); mark(k.toUpperCase()); }
  }, true);

  document.addEventListener('fullscreenchange', place);
  document.addEventListener('webkitfullscreenchange', place);
  window.addEventListener('yt-navigate-finish', refresh);
  window.addEventListener('popstate', () => setTimeout(refresh, 300));
  setInterval(() => { ui(); place(); }, 1500);
  document.addEventListener('DOMContentLoaded', ui);
  setTimeout(() => flush().catch(() => {}), 5000);   // 上次没交上的，开页面时补交

  GM_registerMenuCommand('导出这个视频的标记', exportNow);
  GM_registerMenuCommand('补交所有没交上的标记', () => flush().then(r => toast('补交 ' + r.n + ' 条', 'ok'), e => toast(e.message, 'err')));
  GM_registerMenuCommand('这台设备叫什么（现在：' + DEVICE + '）', () => { const n = prompt('设备名', DEVICE); if (n) GM_setValue('device', n.trim()); });
  // 给自己测试用
  W.__starryMarks = pageFn(() => JSON.stringify({ device: DEVICE, hubs: HUBS, hubOk, tracks: Object.fromEntries(Object.entries(tracks).map(([v, T]) => [v, Object.keys(T).map(k => k + ':' + T[k].lines.length)])), marks: load().length }));
})();
