// ==UserScript==
// @name         群星学习 · YouTube 嵌入式工作台
// @namespace    starry.constellation.youtube
// @version      1.0.0
// @description  把「群星学习」直接嵌入 YouTube 页面：双语字幕实时同步与单句复读、点击问 AI、划词收表达进英语笔记本、猜(G)/查(L) 盲打标记、学习计时与频道判别、间隙刷单词卡。
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @run-at       document-idle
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
  const HUBS = '__HUBS__';
  const TOKEN = '__TOKEN__';
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const IS_MOBILE = /Android|Mobile/i.test(navigator.userAgent) || location.hostname === 'm.youtube.com';
  let DEVICE = GM_getValue('device', IS_MOBILE ? 'phone' : 'pc');
  let hubOk = GM_getValue('hub', '');

  /* ---------- 1. 纯 DOM 构造（完全兼容 YouTube Trusted Types，绝不用 innerHTML） ---------- */
  function el(tag, attrs, ...children) {
    const n = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') n.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
        else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'dataset' && typeof v === 'object') Object.assign(n.dataset, v);
        else n.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      n.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
    }
    return n;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }

  const fmt = s => {
    s = Math.max(0, Math.floor(+s || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  };
  const fmtMin = m => m >= 60 ? Math.floor(m / 60) + 'h' + (m % 60 ? String(m % 60).padStart(2, '0') + 'm' : '') : (m || 0) + 'm';

  /* ---------- 2. 中台通讯（自动多地址切换，GM_xmlhttpRequest 绕开 HTTPS→HTTP 混合内容与 CORS） ---------- */
  function hubOrder() {
    const list = Array.isArray(HUBS) ? HUBS : [];
    return [...new Set([hubOk, ...list].filter(Boolean))];
  }
  function gmReq(method, url, data, timeout = 8000) {
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method, url, timeout,
      data: data != null ? JSON.stringify(data) : undefined,
      headers: { 'Content-Type': 'application/json', 'X-Starry-Token': TOKEN },
      onload: r => {
        if (r.status >= 200 && r.status < 300) {
          try { ok(JSON.parse(r.responseText || '{}')); } catch (e) { ok({ raw: r.responseText }); }
        } else {
          let msg = 'HTTP ' + r.status;
          try { const j = JSON.parse(r.responseText || '{}'); if (j.error) msg = j.error; } catch (e) {}
          no(new Error(msg));
        }
      },
      onerror: () => no(new Error('连不上群星中台')),
      ontimeout: () => no(new Error('连接群星超时'))
    }));
  }
  async function api(path, data, { method, timeout } = {}) {
    const m = method || (data != null ? 'POST' : 'GET');
    let err;
    for (const h of hubOrder()) {
      try {
        const res = await gmReq(m, h + path, data, timeout || 10000);
        if (h !== hubOk) GM_setValue('hub', hubOk = h);
        S.connected = true;
        return res;
      } catch (e) { err = e; }
    }
    S.connected = false;
    throw err || new Error('没有可用的群星地址');
  }
  function getText(u) {
    u = new URL(u, location.href).href;
    return new Promise((ok, no) => GM_xmlhttpRequest({
      method: 'GET', url: u, timeout: 8000,
      onload: r => r.status === 200 ? ok(r.responseText) : no(new Error('HTTP ' + r.status)),
      onerror: () => no(new Error('网络失败')),
      ontimeout: () => no(new Error('超时'))
    }));
  }

  /* ---------- 3. YouTube 页面信息与字幕抓取 ---------- */
  const player = () => {
    const p = document.getElementById('movie_player') || document.querySelector('.html5-video-player');
    return p && (p.wrappedJSObject || p);
  };
  const video = () => document.querySelector('video.html5-main-video') || document.querySelector('video');
  function vidOf(u) {
    try {
      const x = new URL(u, location.href);
      return x.searchParams.get('v') || ((x.pathname.match(/^\/(?:shorts|live)\/([\w-]{11})/) || [])[1]) || '';
    } catch (e) { return ''; }
  }
  const curVid = () => vidOf(location.href);
  const txtSel = sels => {
    for (const s of sels) {
      const e = document.querySelector(s);
      const t = e && (e.getAttribute('title') || e.textContent || '').replace(/\s+/g, ' ').trim();
      if (t) return t;
    }
    return '';
  };
  function curMeta() {
    const vid = curVid();
    let title = '', creator = '';
    try {
      const d = player() && player().getVideoData && player().getVideoData();
      if (d && d.video_id === vid) { title = d.title || ''; creator = d.author || ''; }
    } catch (e) {}
    if (!title) title = txtSel(['ytd-watch-metadata h1', 'h1.ytd-watch-metadata', '.slim-video-information-title', 'h2.slim-video-metadata-title']) || document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '');
    if (!creator) creator = txtSel(['ytd-watch-metadata #owner #channel-name a', '#owner #channel-name a', 'ytd-video-owner-renderer #channel-name a', '.slim-owner-channel-name']);
    return { vid, title, creator, url: vid ? 'https://www.youtube.com/watch?v=' + vid : location.href };
  }
  function onScreenCaption() {
    const segs = [...document.querySelectorAll('.ytp-caption-segment, .caption-visual-line, .ytp-caption-window-container .captions-text')];
    return [...new Set(segs.map(s => s.textContent.trim()).filter(Boolean))].join(' ').slice(0, 500);
  }

  const tracks = {}; // vid -> { lang -> { kind, lines: [{t, d, text}] } }
  function parseCaptions(txt) {
    txt = String(txt || '').trim();
    if (!txt) return [];
    const out = [];
    if (txt[0] === '{') {
      const j = JSON.parse(txt);
      for (const ev of j.events || []) {
        if (!ev.segs) continue;
        const text = ev.segs.map(s => s.utf8 || '').join('').replace(/\s+/g, ' ').trim();
        if (text) out.push({ t: Math.round(((ev.tStartMs || 0) / 1000) * 10) / 10, d: Math.round(((ev.dDurationMs || 0) / 1000) * 10) / 10, text });
      }
    } else if (txt[0] === '<') {
      const doc = new DOMParser().parseFromString(txt, 'text/xml');
      for (const p of doc.querySelectorAll('p, text')) {
        const ms = p.hasAttribute('t');
        const t = +(p.getAttribute('t') || p.getAttribute('start') || 0);
        const d = +(p.getAttribute('d') || p.getAttribute('dur') || 0);
        const text = (p.textContent || '').replace(/\s+/g, ' ').trim();
        if (text) out.push({ t: Math.round((ms ? t / 1000 : t) * 10) / 10, d: Math.round((ms ? d / 1000 : d) * 10) / 10, text });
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
      (tracks[v] = tracks[v] || {})[lang] = { kind: u.searchParams.get('kind') || '', lines };
    } catch (e) {}
  }
  function pickTrack(v) {
    const T = tracks[v]; if (!T) return null;
    const keys = Object.keys(T);
    const k = keys.find(k => /^en/.test(k) && T[k].kind !== 'asr') || keys.find(k => /^en/.test(k)) || keys.find(k => !/^tl-/.test(k)) || keys[0];
    return k ? Object.assign({ lang: k }, T[k]) : null;
  }
  function zhTrack(v) {
    const T = tracks[v] || {};
    const k = Object.keys(T).find(k => /zh/.test(k));
    return k ? T[k].lines : null;
  }
  function zhAt(zh, t) {
    if (!zh) return '';
    let best = null;
    for (const z of zh) if (Math.abs(z.t - t) < 1.8 && (!best || Math.abs(z.t - t) < Math.abs(best.t - t))) best = z;
    return best ? best.text : '';
  }
  function mergedLines(v) {
    const tr = pickTrack(v);
    if (!tr) return [];
    const zh = /^en/.test(tr.lang) ? zhTrack(v) : null;
    return tr.lines.map(l => ({ t: l.t, d: l.d, text: l.text, zh: zh ? zhAt(zh, l.t) : '' }));
  }
  async function fetchSubtitles(v, allowLoud = false) {
    if (!v) return false;
    const isTT = u => /\/api\/timedtext/.test(String(u || ''));
    const urls = [...new Set(performance.getEntriesByType('resource').map(e => e.name).filter(u => isTT(u) && vidOf(u) === v).flatMap(u => {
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
        if (en) {
          urls.push(en.baseUrl + '&fmt=json3');
          urls.push(en.baseUrl + '&fmt=json3&tlang=zh-Hans');
        }
        const zh = ct.find(c => /^zh/.test(c.languageCode));
        if (zh) urls.push(zh.baseUrl + '&fmt=json3');
      }
    } catch (e) {}
    for (const u of urls) {
      if (pickTrack(v) && zhTrack(v)) break;
      try { gotCaptions(u, await getText(u)); } catch (e) {}
    }
    if (!pickTrack(v) && allowLoud) {
      const p = player();
      if (p && p.getOption) {
        let before = null;
        try {
          p.loadModule('captions');
          before = p.getOption('captions', 'track');
          const list = p.getOption('captions', 'tracklist') || [];
          const en = [...list].find(c => /^en/.test(c.languageCode) && c.kind !== 'asr') || [...list].find(c => /^en/.test(c.languageCode)) || list[0];
          if (en) {
            const arg = typeof cloneInto === 'function' ? cloneInto({ languageCode: en.languageCode, kind: en.kind || '' }, W) : { languageCode: en.languageCode, kind: en.kind || '' };
            p.setOption('captions', 'track', arg);
            for (let i = 0; i < 8 && !pickTrack(v); i++) {
              await new Promise(r => setTimeout(r, 450));
              await fetchSubtitles(v, false);
            }
          }
        } catch (e) {}
        try { if (!before || !before.languageCode) p.unloadModule('captions'); else p.setOption('captions', 'track', before); } catch (e) {}
      }
    }
    return !!pickTrack(v);
  }

  /* ---------- 4. 状态与本地标记存储 ---------- */
  const loadMarks = () => { try { return JSON.parse(GM_getValue('yt_marks', '[]')); } catch (e) { return []; } };
  const saveMarks = a => GM_setValue('yt_marks', JSON.stringify(a.slice(-1500)));

  const S = {
    open: GM_getValue('panel_open', !IS_MOBILE),
    tab: GM_getValue('panel_tab', 'sub'), // sub | marks | timer | review
    connected: false,
    vid: '',
    study: null,     // /api/marks/study 返回
    lines: [],       // 当前视频合并字幕
    subBusy: false,
    subFollow: true,
    showZh: GM_getValue('show_zh', true),
    curIdx: -1,
    loopIdx: -1,     // 单句循环索引，-1 = 关
    nbItem: null,    // 本视频在笔记本中的记录
    lineAiOpen: {},  // key -> text
    lineAiBusy: {},
    vocabQueue: [],
    vocabIdx: 0,
    vocabBack: false,
    vocabBusy: false,
  };

  /* ---------- 5. 核心动作：笔记本 / 问 AI / 收表达 / 标记 / 计时 / 复习 ---------- */
  async function refreshStudy() {
    const m = curMeta();
    try {
      const q = new URLSearchParams({ vid: m.vid || '', creator: m.creator || '', platform: 'yt' });
      const r = await api('/api/marks/study?' + q.toString());
      S.study = r;
      if (r.notebook) {
        S.nbItem = r.notebook;
        Object.assign(S.lineAiOpen, r.notebook.lineAi || {});
      } else {
        S.nbItem = null;
      }
      render();
    } catch (e) {
      renderHeader();
    }
  }

  async function ensureInNotebook({ silent = false, autoAi = false } = {}) {
    if (S.nbItem && S.nbItem.id) return S.nbItem;
    const m = curMeta();
    if (!m.vid) throw new Error('当前不是视频播放页');
    if (!S.lines.length) await loadSubsForCurrent(false);
    const body = {
      url: m.url, text: m.url, platform: 'yt',
      title: m.title, author: m.creator,
      device: DEVICE, source: 'youtube-embed',
      autoAi,
      transcript: S.lines.map(l => ({ t: l.t, text: l.text, zh: l.zh || undefined }))
    };
    const r = await api('/api/notebook/add', body);
    const det = await api('/api/notebook/item?id=' + encodeURIComponent(r.id));
    S.nbItem = det.item;
    if (!silent) toast(r.merged ? '已关联笔记本中的已有记录' : '已收进群星英语笔记本（' + S.lines.length + ' 句字幕）', 'ok');
    render();
    return S.nbItem;
  }

  async function askLineAi(line) {
    const k = String(line.t);
    if (S.lineAiBusy[k]) return;
    S.lineAiBusy[k] = true;
    renderBody();
    try {
      const it = await ensureInNotebook({ silent: true });
      const r = await api('/api/notebook/line', { id: it.id, t: line.t, text: line.text }, { timeout: 30000 });
      S.lineAiOpen[k] = r.text;
      if (S.nbItem && Array.isArray(S.nbItem.stars) && !S.nbItem.stars.includes(line.t)) S.nbItem.stars.push(line.t);
      toast('AI 讲解已生成并自动标 ★', 'ok');
    } catch (e) {
      toast('问 AI 失败：' + e.message, 'err', 4000);
    } finally {
      delete S.lineAiBusy[k];
      renderBody();
    }
  }

  async function toggleStar(line) {
    try {
      const it = await ensureInNotebook({ silent: true });
      const r = await api('/api/notebook/update', { id: it.id, star: line.t });
      S.nbItem = r.item;
      renderBody();
    } catch (e) { toast('收藏失败：' + e.message, 'err'); }
  }

  async function saveExpression(line) {
    const sel = String(window.getSelection ? window.getSelection() : '').trim();
    const expr = prompt('收进英语笔记本的词或表达（留空取消）：', sel || line.text.slice(0, 60));
    if (!expr || !expr.trim()) return;
    const toReview = /^[A-Za-z][A-Za-z'\-\s]{0,40}$/.test(expr.trim());
    try {
      const it = await ensureInNotebook({ silent: true });
      const r = await api('/api/notebook/expr', { id: it.id, expr: expr.trim(), sent: line.text, zh: line.zh || '', review: toReview });
      S.nbItem = r.item;
      toast('已收表达「' + expr.trim() + '」' + (toReview ? '（已加入复习）' : ''), 'ok');
      renderBody();
    } catch (e) { toast('收表达失败：' + e.message, 'err'); }
  }

  async function summarizeVideo() {
    toast('DeepSeek 总结整片中…', '', 5000);
    try {
      const it = await ensureInNotebook({ silent: true });
      const r = await api('/api/notebook/ai', { id: it.id }, { timeout: 45000 });
      S.nbItem = r.item;
      toast('整片总结已完成', 'ok');
      renderBody();
    } catch (e) { toast('总结失败：' + e.message, 'err', 4500); }
  }

  function contextFor(t) {
    if (!S.lines.length) return undefined;
    const k = t - 1.5;
    let hit = 0;
    for (let i = 0; i < S.lines.length; i++) if (S.lines[i].t <= k + 0.3) hit = i; else break;
    const a = Math.max(0, hit - 3), b = Math.min(S.lines.length, hit + 3);
    return S.lines.slice(a, b).map((l, i) => ({ t: l.t, text: l.text, zh: l.zh || undefined, hit: a + i === hit }));
  }

  async function flushMarks() {
    const all = loadMarks(), todo = all.filter(m => !m.sent || m.dirty);
    if (!todo.length) return { n: 0 };
    const r = await api('/api/marks', { marks: todo.map(({ sent, dirty, ...m }) => m) });
    const ids = new Set(todo.map(m => m.id));
    const now = loadMarks();
    for (const m of now) if (ids.has(m.id)) { m.sent = Date.now(); delete m.dirty; }
    saveMarks(now);
    return { n: todo.length, total: r.total };
  }

  function addMark(kind) {
    const m = curMeta(), vd = video();
    if (!m.vid || !vd) return toast('当前没有在播放的视频');
    const t = Math.round(vd.currentTime * 10) / 10;
    const item = {
      id: m.vid + '-' + Math.round(t * 10) + '-' + Date.now().toString(36),
      kind, src: 'youtube', device: DEVICE, at: Date.now(),
      videoId: m.vid, url: 'https://www.youtube.com/watch?v=' + m.vid + '&t=' + Math.floor(Math.max(0, t - 3)) + 's',
      title: m.title, t, text: onScreenCaption() || (S.lines[S.curIdx] && S.lines[S.curIdx].text) || undefined,
      ctx: contextFor(t)
    };
    const all = loadMarks(); all.push(item); saveMarks(all);
    toast((kind === 'G' ? '猜猜看' : '查过了') + ' · ' + fmt(t), kind);
    render();
    flushMarks().then(() => render()).catch(() => {});
  }

  async function studyOp(payload) {
    try {
      const r = await api('/api/marks/study', payload);
      if (r.msg) toast(r.msg, 'ok');
      await refreshStudy();
    } catch (e) { toast(e.message, 'err'); }
  }

  async function loadVocabQueue() {
    if (S.vocabBusy) return;
    S.vocabBusy = true;
    renderBody();
    try {
      const r = await api('/api/vocab/next?n=15');
      S.vocabQueue = Array.isArray(r.cards) ? r.cards : [];
      S.vocabIdx = 0;
      S.vocabBack = false;
    } catch (e) {
      S.vocabQueue = [];
      toast('读取单词队列失败：' + e.message, 'err');
    } finally {
      S.vocabBusy = false;
      renderBody();
    }
  }

  async function gradeVocab(g) {
    const c = S.vocabQueue[S.vocabIdx];
    if (!c) return;
    try {
      await api('/api/vocab/grade', { key: c.key, g, ms: 3000 });
      S.vocabIdx++;
      S.vocabBack = false;
      if (S.vocabIdx >= S.vocabQueue.length) refreshStudy();
      renderBody();
    } catch (e) { toast('提交失败：' + e.message, 'err'); }
  }

  async function loadSubsForCurrent(allowLoud = false) {
    const v = curVid();
    if (!v || S.subBusy) return;
    S.subBusy = true;
    renderBody();
    try {
      await fetchSubtitles(v, allowLoud);
      S.lines = mergedLines(v);
      if (S.lines.length && allowLoud) toast('已加载字幕 ' + S.lines.length + ' 句', 'ok');
    } finally {
      S.subBusy = false;
      render();
    }
  }

  /* ---------- 6. 定时上报正在看的视频（替代独立 starry-watch） ---------- */
  async function reportWatch() {
    if (document.visibilityState !== 'visible') return;
    const m = curMeta(), vd = video();
    if (!m.vid) return;
    try {
      await api('/api/marks/watch', {
        platform: 'yt', creator: m.creator, title: m.title,
        playing: !!(vd && !vd.paused && !vd.ended),
        url: location.origin + location.pathname, device: DEVICE
      }, { timeout: 4000 });
    } catch (e) {}
  }

  /* ---------- 7. 样式与嵌入式界面 ---------- */
  const CSS = `
  #sy-root{font:13px/1.5 system-ui,-apple-system,"PingFang SC","Microsoft YaHei UI",sans-serif;color:#e8ebf7;box-sizing:border-box;margin-bottom:14px}
  #sy-root *{box-sizing:border-box}
  #sy-root.float{position:fixed;right:14px;bottom:72px;z-index:2147483645;width:min(390px,calc(100vw - 24px));margin:0}
  #sy-card{background:rgba(15,18,36,.94);border:1px solid rgba(201,167,255,.28);border-radius:14px;overflow:hidden;box-shadow:0 10px 32px rgba(0,0,0,.45);backdrop-filter:blur(16px)}
  #sy-head{display:flex;align-items:center;gap:6px;padding:9px 11px;border-bottom:1px solid rgba(255,255,255,.08);background:linear-gradient(135deg,rgba(201,167,255,.14),rgba(138,209,255,.06))}
  .sy-dot{width:8px;height:8px;border-radius:50%;flex:none;background:#6b7280}
  .sy-dot.ok{background:#4ade80;box-shadow:0 0 8px rgba(74,222,128,.6)}
  .sy-dot.run{background:#ffd98a;box-shadow:0 0 8px rgba(255,217,138,.7)}
  .sy-title{font-weight:600;font-size:13.5px;color:#fff;white-space:nowrap}
  .sy-timer{font:600 12px/1 ui-monospace,SFMono-Regular,monospace;padding:3px 7px;border-radius:10px;background:rgba(255,255,255,.08);color:#ffd98a;cursor:pointer;white-space:nowrap;border:1px solid rgba(255,217,138,.25)}
  .sy-sp{flex:1}
  .sy-btn{all:unset;cursor:pointer;padding:4px 8px;border-radius:8px;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.12);color:#e8ebf7;font-size:12px;line-height:1.2;white-space:nowrap;user-select:none}
  .sy-btn:hover{border-color:#c9a7ff;background:rgba(201,167,255,.16)}
  .sy-btn.pri{background:rgba(201,167,255,.22);border-color:rgba(201,167,255,.55);color:#fff}
  .sy-btn.gold{background:rgba(255,217,138,.16);border-color:rgba(255,217,138,.45);color:#ffe7a8}
  .sy-btn.on{background:#c9a7ff;color:#111;border-color:#c9a7ff;font-weight:600}
  .sy-btn.sm{padding:2px 6px;font-size:11px}
  #sy-tabs{display:flex;gap:4px;padding:6px 10px;border-bottom:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.02)}
  .sy-tab{all:unset;cursor:pointer;flex:1;text-align:center;padding:5px 4px;border-radius:8px;font-size:12px;color:#9aa3c4;user-select:none}
  .sy-tab.on{background:rgba(201,167,255,.2);color:#fff;font-weight:600}
  #sy-body{max-height:460px;overflow-y:auto;padding:8px 10px}
  #sy-root.float #sy-body{max-height:55vh}
  .sy-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:8px}
  .sy-muted{color:#8f97b8;font-size:12px}
  .sy-ln{padding:6px 8px;border-radius:8px;margin-bottom:4px;cursor:pointer;border:1px solid transparent;transition:background .12s}
  .sy-ln:hover{background:rgba(255,255,255,.05)}
  .sy-ln.cur{background:rgba(201,167,255,.16);border-color:rgba(201,167,255,.35)}
  .sy-ln.star{border-left:3px solid #ffd98a}
  .sy-ln-top{display:flex;gap:6px;align-items:flex-start}
  .sy-tm{font:11px/1.4 ui-monospace,monospace;color:#8f97b8;flex:none;margin-top:2px;min-width:34px}
  .sy-en{flex:1;color:#f3f5ff;font-size:13px;line-height:1.45;user-select:text}
  .sy-zh{color:#9ca5c8;font-size:12px;margin-top:2px;padding-left:40px}
  .sy-ln-ops{display:flex;gap:4px;margin-top:4px;padding-left:40px;opacity:.72}
  .sy-ln:hover .sy-ln-ops,.sy-ln.cur .sy-ln-ops{opacity:1}
  .sy-ai{margin:6px 0 2px 40px;padding:7px 9px;border-radius:8px;background:rgba(138,209,255,.1);border-left:2px solid #8ad1ff;color:#dbeafe;font-size:12.5px;white-space:pre-wrap;line-height:1.5}
  .sy-sum{padding:8px 10px;border-radius:10px;background:rgba(255,217,138,.08);border:1px solid rgba(255,217,138,.25);margin-bottom:8px;font-size:12.5px;white-space:pre-wrap}
  .sy-row{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;background:rgba(255,255,255,.04);margin-bottom:6px}
  .sy-vcard{background:rgba(255,255,255,.05);border:1px solid rgba(255,255,255,.12);border-radius:12px;padding:14px;text-align:center}
  .sy-word{font-size:22px;font-weight:700;color:#fff;margin-bottom:6px}
  .sy-pill{position:fixed;right:14px;bottom:72px;z-index:2147483645;display:flex;gap:6px;align-items:center;padding:5px 8px;border-radius:20px;background:rgba(15,18,36,.88);border:1px solid rgba(201,167,255,.4);box-shadow:0 6px 20px rgba(0,0,0,.4);backdrop-filter:blur(12px)}
  #sy-toast{position:fixed;left:50%;bottom:116px;transform:translateX(-50%);z-index:2147483647;padding:8px 14px;border-radius:10px;background:rgba(15,18,36,.95);color:#fff;font:13px/1.4 system-ui,sans-serif;border:1px solid rgba(201,167,255,.45);pointer-events:none;display:none;max-width:82vw;text-align:center}
  #sy-toast.ok{border-color:#4ade80} #sy-toast.err{border-color:#f87171} #sy-toast.G{border-color:#ffd98a} #sy-toast.L{border-color:#8ad1ff}
  `;

  let root, card, headEl, tabsEl, bodyEl, pillEl, toastEl, toastT;
  function toast(msg, cls, ms) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.className = cls || '';
    toastEl.style.display = 'block';
    clearTimeout(toastT);
    toastT = setTimeout(() => { toastEl.style.display = 'none'; }, ms || 2200);
  }

  function ensureUI() {
    if (root) return;
    if (!document.body) return;
    document.documentElement.appendChild(el('style', null, CSS));
    headEl = el('div', { id: 'sy-head' });
    tabsEl = el('div', { id: 'sy-tabs' });
    bodyEl = el('div', { id: 'sy-body' });
    card = el('div', { id: 'sy-card' }, headEl, tabsEl, bodyEl);
    root = el('div', { id: 'sy-root' }, card);
    pillEl = el('div', { class: 'sy-pill' });
    toastEl = el('div', { id: 'sy-toast' });
    // 阻止点击/键盘事件冒泡干扰 YouTube 播放器
    for (const box of [root, pillEl]) {
      for (const ev of ['mousedown', 'pointerdown', 'dblclick']) box.addEventListener(ev, e => e.stopPropagation());
    }
    document.body.append(pillEl, toastEl);
    mountRoot();
  }

  function mountRoot() {
    if (!root) return;
    const fs = document.fullscreenElement || document.webkitFullscreenElement;
    const sec = !IS_MOBILE && !fs && curVid() ? (document.querySelector('#secondary-inner') || document.querySelector('#secondary')) : null;
    if (sec && S.open) {
      root.classList.remove('float');
      if (root.parentNode !== sec) sec.insertBefore(root, sec.firstChild);
      root.style.display = '';
      pillEl.style.display = 'none';
    } else if (S.open) {
      root.classList.add('float');
      const host = fs && fs.tagName !== 'VIDEO' ? fs : document.body;
      if (root.parentNode !== host) host.appendChild(root);
      root.style.display = '';
      pillEl.style.display = 'none';
    } else {
      root.style.display = 'none';
      const host = fs && fs.tagName !== 'VIDEO' ? fs : document.body;
      if (pillEl.parentNode !== host) host.appendChild(pillEl);
      if (toastEl.parentNode !== host) host.appendChild(toastEl);
      pillEl.style.display = curVid() ? 'flex' : 'none';
    }
  }

  function renderHeader() {
    if (!headEl) return;
    clear(headEl);
    clear(pillEl);
    const run = S.study && S.study.running;
    const timerTxt = run ? (run.name + ' ' + fmt((Date.now() - run.start) / 1000)) : ('未计时' + (S.study ? ' · 今日 ' + fmtMin(S.study.todayStudyMin) : ''));
    const toggleTimer = () => run ? studyOp({ op: 'stop' }) : studyOp({ op: 'start' });

    headEl.append(
      el('span', { class: 'sy-dot ' + (run ? 'run' : S.connected ? 'ok' : '') }),
      el('span', { class: 'sy-title' }, '✦ 群星学习'),
      el('span', { class: 'sy-timer', title: run ? '点击结束计时' : '点击开始学习计时', onclick: toggleTimer }, timerTxt),
      el('span', { class: 'sy-sp' }),
      el('button', { class: 'sy-btn gold', title: '猜猜看 (快捷键 G)', onclick: () => addMark('G') }, '猜'),
      el('button', { class: 'sy-btn', title: '查过了 (快捷键 L)', onclick: () => addMark('L') }, '查'),
      el('button', { class: 'sy-btn', title: '折叠成悬浮条', onclick: () => { S.open = false; GM_setValue('panel_open', false); mountRoot(); renderHeader(); } }, '—')
    );

    const vMarks = loadMarks().filter(x => x.videoId === S.vid).length;
    pillEl.append(
      el('span', { class: 'sy-dot ' + (run ? 'run' : S.connected ? 'ok' : '') }),
      el('button', { class: 'sy-btn pri', onclick: () => { S.open = true; GM_setValue('panel_open', true); mountRoot(); render(); } }, '✦ 群星学习' + (run ? ' · ' + fmt((Date.now() - run.start) / 1000) : '')),
      el('button', { class: 'sy-btn gold', onclick: () => addMark('G') }, '猜'),
      el('button', { class: 'sy-btn', onclick: () => addMark('L') }, '查' + (vMarks ? ' ' + vMarks : ''))
    );
  }

  function renderTabs() {
    if (!tabsEl) return;
    clear(tabsEl);
    const vMarks = loadMarks().filter(x => x.videoId === S.vid).length;
    const due = ((S.study && S.study.vocab && S.study.vocab.due) || 0);
    const items = [
      ['sub', '字幕精学' + (S.lines.length ? ' (' + S.lines.length + ')' : '')],
      ['marks', '标记' + (vMarks ? ' (' + vMarks + ')' : '')],
      ['timer', '计时'],
      ['review', '复习' + (due ? ' (' + due + ')' : '')]
    ];
    for (const [id, label] of items) {
      tabsEl.appendChild(el('button', {
        class: 'sy-tab' + (S.tab === id ? ' on' : ''),
        onclick: () => {
          S.tab = id; GM_setValue('panel_tab', id);
          if (id === 'review' && !S.vocabQueue.length) loadVocabQueue();
          render();
        }
      }, label));
    }
  }

  function renderSubTab() {
    const frag = document.createDocumentFragment();
    const bar = el('div', { class: 'sy-bar' },
      el('button', { class: 'sy-btn pri', onclick: () => ensureInNotebook().catch(e => toast(e.message, 'err')) }, S.nbItem ? '✓ 已在笔记本' : '+ 收进笔记本'),
      el('button', { class: 'sy-btn', onclick: summarizeVideo }, S.nbItem && S.nbItem.hasAi ? '重做 AI 总结' : 'AI 总结'),
      el('button', { class: 'sy-btn' + (S.showZh ? ' on' : ''), onclick: () => { S.showZh = !S.showZh; GM_setValue('show_zh', S.showZh); renderBody(); } }, '中英'),
      el('button', { class: 'sy-btn' + (S.subFollow ? ' on' : ''), onclick: () => { S.subFollow = !S.subFollow; renderBody(); } }, '跟随'),
      S.loopIdx >= 0 ? el('button', { class: 'sy-btn gold', onclick: () => { S.loopIdx = -1; renderBody(); } }, '停止复读') : null,
      el('button', { class: 'sy-btn', onclick: () => loadSubsForCurrent(true) }, S.subBusy ? '取字幕中…' : '刷新字幕')
    );
    frag.appendChild(bar);

    if (S.nbItem && S.nbItem.aiSummary) {
      frag.appendChild(el('div', { class: 'sy-sum' }, '✦ AI 总结：' + S.nbItem.aiSummary));
    }
    if (!S.lines.length) {
      frag.appendChild(el('div', { class: 'sy-muted', style: { padding: '20px 6px', textAlign: 'center' } },
        S.subBusy ? '正在读取本视频字幕…' : '还没抓到字幕。点上方「刷新字幕」（会自动临时读取 YouTube 英文字幕再恢复原样）。'));
      return frag;
    }

    const stars = new Set((S.nbItem && S.nbItem.stars) || []);
    S.lines.forEach((line, idx) => {
      const k = String(line.t);
      const isCur = idx === S.curIdx;
      const isStar = stars.has(line.t);
      const isLoop = idx === S.loopIdx;
      const box = el('div', {
        class: 'sy-ln' + (isCur ? ' cur' : '') + (isStar ? ' star' : ''),
        dataset: { idx: String(idx) },
        onclick: () => { const vd = video(); if (vd) { vd.currentTime = line.t; vd.play().catch(() => {}); } }
      },
        el('div', { class: 'sy-ln-top' },
          el('span', { class: 'sy-tm' }, fmt(line.t)),
          el('span', { class: 'sy-en' }, line.text)
        ),
        S.showZh && line.zh ? el('div', { class: 'sy-zh' }, line.zh) : null,
        el('div', { class: 'sy-ln-ops', onclick: e => e.stopPropagation() },
          el('button', { class: 'sy-btn sm' + (isLoop ? ' on' : ''), onclick: () => { S.loopIdx = isLoop ? -1 : idx; const vd = video(); if (!isLoop && vd) { vd.currentTime = line.t; vd.play().catch(() => {}); } renderBody(); } }, isLoop ? '🔁 复读中' : '🔁 复读'),
          el('button', { class: 'sy-btn sm' + (isStar ? ' gold' : ''), onclick: () => toggleStar(line) }, isStar ? '★ 已收藏' : '☆ 收藏'),
          el('button', { class: 'sy-btn sm', onclick: () => askLineAi(line) }, S.lineAiBusy[k] ? 'AI 思考中…' : '问 AI'),
          el('button', { class: 'sy-btn sm', onclick: () => saveExpression(line) }, '+ 表达')
        ),
        S.lineAiOpen[k] ? el('div', { class: 'sy-ai', onclick: e => e.stopPropagation() }, S.lineAiOpen[k]) : null
      );
      frag.appendChild(box);
    });
    return frag;
  }

  function renderMarksTab() {
    const frag = document.createDocumentFragment();
    const all = loadMarks();
    const mine = all.filter(m => m.videoId === S.vid).reverse();
    const pend = all.filter(m => !m.sent || m.dirty).length;
    frag.appendChild(el('div', { class: 'sy-bar' },
      el('button', { class: 'sy-btn gold', onclick: () => addMark('G') }, '+ 猜猜看 (G)'),
      el('button', { class: 'sy-btn', onclick: () => addMark('L') }, '+ 查过了 (L)'),
      el('button', { class: 'sy-btn pri', onclick: () => flushMarks().then(r => { toast(r.n ? '已同步 ' + r.n + ' 条到群星' : '全部已同步', 'ok'); render(); }, e => toast(e.message, 'err')) }, '同步到群星' + (pend ? ' (' + pend + ')' : ''))
    ));
    if (!mine.length) {
      frag.appendChild(el('div', { class: 'sy-muted', style: { padding: '16px 4px', textAlign: 'center' } }, '看视频时直接按键盘 G（猜）或 L（查），视频不暂停，自动记下时间戳和前后字幕。'));
      return frag;
    }
    for (const m of mine) {
      frag.appendChild(el('div', {
        class: 'sy-row',
        style: { cursor: 'pointer', alignItems: 'flex-start' },
        onclick: () => { const vd = video(); if (vd) { vd.currentTime = Math.max(0, (m.t || 0) - 2); vd.play().catch(() => {}); } }
      },
        el('span', { class: 'sy-btn sm ' + (m.kind === 'G' ? 'gold' : 'pri') }, m.kind === 'G' ? '猜' : '查'),
        el('span', { class: 'sy-tm' }, fmt(m.t)),
        el('div', { style: { flex: '1', minWidth: '0' } },
          el('div', { style: { color: '#eef', fontSize: '12.5px' } }, m.text || (m.ctx && m.ctx.find(c => c.hit) && m.ctx.find(c => c.hit).text) || '（无字幕摘录）'),
          el('div', { class: 'sy-muted', style: { fontSize: '11px' } }, m.sent && !m.dirty ? '已同步群星' : '待同步')
        )
      ));
    }
    return frag;
  }

  function renderTimerTab() {
    const frag = document.createDocumentFragment();
    const st = S.study;
    const m = curMeta();
    if (!st) {
      frag.appendChild(el('div', { class: 'sy-muted', style: { padding: '16px 4px' } }, '还没连上群星中台，点右上角刷新或确认中台正在运行。'));
      return frag;
    }
    if (m.creator) {
      const rule = st.creatorRule;
      frag.appendChild(el('div', { class: 'sy-row', style: { flexWrap: 'wrap' } },
        el('span', { style: { flex: '1', minWidth: '120px' } }, '频道：' + m.creator + (rule ? '（当前：' + (rule.kind === 'study' ? '📚 学习' : '🎮 摸鱼') + '）' : '')),
        el('button', { class: 'sy-btn sm' + (rule && rule.kind === 'study' ? ' on' : ''), onclick: () => studyOp({ op: 'judgeCreator', platform: 'yt', creator: m.creator, kind: 'study' }) }, '📚 算学习'),
        el('button', { class: 'sy-btn sm' + (rule && rule.kind === 'fun' ? ' on' : ''), onclick: () => studyOp({ op: 'judgeCreator', platform: 'yt', creator: m.creator, kind: 'fun' }) }, '🎮 算摸鱼')
      ));
    }
    frag.appendChild(el('div', { class: 'sy-bar' },
      el('span', { class: 'sy-muted' }, '今日累计学习：' + fmtMin(st.todayStudyMin)),
      el('span', { class: 'sy-sp' }),
      el('button', { class: 'sy-btn sm', onclick: () => studyOp({ op: 'mode', mode: st.mode === 'auto' ? 'manual' : 'auto' }) }, '模式：' + (st.mode === 'auto' ? '自动识别' : '手动'))
    ));
    for (const sub of st.subjects || []) {
      const isRun = st.running && st.running.sid === sub.id;
      frag.appendChild(el('div', { class: 'sy-row' },
        el('span', { class: 'sy-dot', style: { background: sub.color || '#c9a7ff' } }),
        el('div', { style: { flex: '1' } },
          el('div', { style: { fontWeight: '500' } }, sub.name),
          el('div', { class: 'sy-muted', style: { fontSize: '11px' } }, '今天 ' + fmtMin(sub.today) + ' · 本周 ' + fmtMin(sub.week))
        ),
        isRun
          ? el('button', { class: 'sy-btn gold', onclick: () => studyOp({ op: 'stop' }) }, '■ 结束')
          : el('button', { class: 'sy-btn', onclick: () => studyOp({ op: 'start', sid: sub.id }) }, '▶ 开始')
      ));
    }
    return frag;
  }

  function renderReviewTab() {
    const frag = document.createDocumentFragment();
    const base = hubOk || (Array.isArray(HUBS) && HUBS[0]) || 'http://127.0.0.1:8787';
    frag.appendChild(el('div', { class: 'sy-bar' },
      el('button', { class: 'sy-btn pri', onclick: loadVocabQueue }, S.vocabBusy ? '加载中…' : '刷新待复习词卡'),
      el('span', { class: 'sy-sp' }),
      el('a', { class: 'sy-btn', href: base + '/notebook?k=' + encodeURIComponent(TOKEN), target: '_blank', rel: 'noopener' }, '打开笔记本 ↗'),
      el('a', { class: 'sy-btn', href: base + '/study.html?k=' + encodeURIComponent(TOKEN), target: '_blank', rel: 'noopener' }, '统计 ↗')
    ));
    const c = S.vocabQueue[S.vocabIdx];
    if (!c) {
      frag.appendChild(el('div', { class: 'sy-muted', style: { padding: '18px 6px', textAlign: 'center' } },
        S.vocabBusy ? '正在向群星取今日复习词卡…' : '当前没有待复习的单词卡（或点「刷新待复习词卡」再取一组）。'));
      return frag;
    }
    const cardBox = el('div', { class: 'sy-vcard' },
      el('div', { class: 'sy-muted', style: { marginBottom: '6px' } }, `第 ${S.vocabIdx + 1} / ${S.vocabQueue.length} 词`),
      el('div', { class: 'sy-word' }, c.word || c.key),
      c.phonetic ? el('div', { class: 'sy-muted', style: { marginBottom: '8px' } }, c.phonetic) : null,
      c.context ? el('div', { style: { fontSize: '12.5px', color: '#cfd4ea', marginBottom: '10px' } }, c.context) : null,
      !S.vocabBack
        ? el('button', { class: 'sy-btn pri', style: { padding: '7px 18px' }, onclick: () => { S.vocabBack = true; renderBody(); } }, '看释义')
        : el('div', null,
          el('div', { style: { color: '#7ee8b0', margin: '8px 0 12px', whiteSpace: 'pre-wrap' } }, c.zh || c.def || '（暂无中文释义）'),
          el('div', { class: 'sy-bar', style: { justifyContent: 'center', marginBottom: '0' } },
            el('button', { class: 'sy-btn', style: { borderColor: '#f87171', color: '#fca5a5' }, onclick: () => gradeVocab(1) }, '忘了'),
            el('button', { class: 'sy-btn gold', onclick: () => gradeVocab(2) }, '模糊'),
            el('button', { class: 'sy-btn', style: { borderColor: '#4ade80', color: '#86efac' }, onclick: () => gradeVocab(3) }, '记住'),
            el('button', { class: 'sy-btn pri', onclick: () => gradeVocab(4) }, '太熟了')
          )
        )
    );
    frag.appendChild(cardBox);
    return frag;
  }

  function renderBody() {
    if (!bodyEl || !S.open) return;
    clear(bodyEl);
    if (S.tab === 'sub') bodyEl.appendChild(renderSubTab());
    else if (S.tab === 'marks') bodyEl.appendChild(renderMarksTab());
    else if (S.tab === 'timer') bodyEl.appendChild(renderTimerTab());
    else bodyEl.appendChild(renderReviewTab());
  }

  function render() {
    ensureUI();
    mountRoot();
    renderHeader();
    renderTabs();
    renderBody();
  }

  /* ---------- 8. 播放进度同步（高亮字幕 + 单句复读 + 计时跳动） ---------- */
  function syncPlayback() {
    const vd = video();
    if (S.study && S.study.running) renderHeader();
    if (!vd || !S.lines.length) return;
    const t = vd.currentTime;
    // 单句复读
    if (S.loopIdx >= 0 && S.lines[S.loopIdx]) {
      const cur = S.lines[S.loopIdx];
      const next = S.lines[S.loopIdx + 1];
      const end = cur.d > 0.3 ? cur.t + cur.d : (next ? next.t : cur.t + 4);
      if (t >= end + 0.15 || t < cur.t - 0.5) vd.currentTime = cur.t;
    }
    let hit = -1;
    for (let i = 0; i < S.lines.length; i++) if (S.lines[i].t <= t + 0.25) hit = i; else break;
    if (hit !== S.curIdx) {
      S.curIdx = hit;
      if (S.open && S.tab === 'sub' && bodyEl) {
        for (const n of bodyEl.querySelectorAll('.sy-ln.cur')) n.classList.remove('cur');
        const active = hit >= 0 ? bodyEl.querySelector(`.sy-ln[data-idx="${hit}"]`) : null;
        if (active) {
          active.classList.add('cur');
          if (S.subFollow) {
            const top = active.offsetTop - bodyEl.clientHeight / 2 + active.clientHeight / 2;
            bodyEl.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
          }
        }
      }
    }
  }

  /* ---------- 9. 快捷键：G 猜 / L 查 / [ 上一句 / ] 下一句 / R 单句复读 ---------- */
  window.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target, tag = (t && t.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag) || (t && t.isContentEditable)) return;
    if (!curVid() || !video()) return;
    const k = e.key && e.key.toLowerCase();
    if (k === 'g' || k === 'l') {
      e.preventDefault(); e.stopImmediatePropagation();
      addMark(k.toUpperCase());
    } else if (k === '[' && S.lines.length) {
      e.preventDefault();
      const idx = Math.max(0, (S.curIdx >= 0 ? S.curIdx : 1) - 1);
      video().currentTime = S.lines[idx].t;
    } else if (k === ']' && S.lines.length) {
      e.preventDefault();
      const idx = Math.min(S.lines.length - 1, S.curIdx + 1);
      video().currentTime = S.lines[idx].t;
    } else if (k === 'r' && S.lines.length && S.curIdx >= 0) {
      e.preventDefault();
      S.loopIdx = S.loopIdx === S.curIdx ? -1 : S.curIdx;
      toast(S.loopIdx >= 0 ? '开启单句复读' : '关闭单句复读');
      renderBody();
    }
  }, true);

  /* ---------- 10. 切视频生命周期 ---------- */
  function onVideoChange() {
    const v = curVid();
    if (v === S.vid) { mountRoot(); return; }
    S.vid = v;
    S.lines = [];
    S.curIdx = -1;
    S.loopIdx = -1;
    S.nbItem = null;
    S.lineAiOpen = {};
    render();
    if (v) {
      setTimeout(() => { refreshStudy(); loadSubsForCurrent(false); reportWatch(); }, 1200);
    }
  }

  document.addEventListener('fullscreenchange', mountRoot);
  document.addEventListener('webkitfullscreenchange', mountRoot);
  window.addEventListener('yt-navigate-finish', () => setTimeout(onVideoChange, 300));
  window.addEventListener('popstate', () => setTimeout(onVideoChange, 300));

  setInterval(syncPlayback, 500);
  setInterval(onVideoChange, 2000);
  setInterval(reportWatch, 15000);
  setInterval(() => { if (document.visibilityState === 'visible') refreshStudy(); }, 30000);
  setTimeout(() => { onVideoChange(); flushMarks().catch(() => {}); }, 1500);

  GM_registerMenuCommand('展开 / 折叠「群星学习」面板', () => { S.open = !S.open; GM_setValue('panel_open', S.open); render(); });
  GM_registerMenuCommand('修改本机设备名（当前：' + DEVICE + '）', () => { const v = prompt('设备名（如 mac / pc / pad / x9）', DEVICE); if (v) GM_setValue('device', DEVICE = v.trim()); });
  GM_registerMenuCommand('重新抓取当前视频字幕', () => loadSubsForCurrent(true));
})();
