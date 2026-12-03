// ==UserScript==
// @name         群星 · 在看什么
// @namespace    starry.constellation.watch
// @version      1.0.0
// @description  看 B站 / YouTube / 小红书时，每 15 秒把「平台、UP 主、视频标题」告诉家里的群星，用来判断是在学习还是在摸鱼。只发这三样，不发浏览记录。
// @match        https://www.bilibili.com/*
// @match        https://m.bilibili.com/*
// @match        https://www.youtube.com/*
// @match        https://m.youtube.com/*
// @match        https://www.xiaohongshu.com/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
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
  const guess = /Android|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Linux/i.test(navigator.platform)) ? 'pad' : 'pc';
  let DEVICE = GM_getValue('device', guess);
  GM_registerMenuCommand('这台设备是：' + DEVICE + '（点这里改）', () => {
    const v = prompt('这台设备在群星里的 id（pc / pad / phone / x9 / mac …）', DEVICE);
    if (v) { GM_setValue('device', DEVICE = v.trim()); }
  });
  const txt = sel => { for (const s of sel) { const e = document.querySelector(s); const t = e && (e.getAttribute('title') || e.textContent || '').replace(/\s+/g, ' ').trim(); if (t) return t; } return ''; };

  function read() {
    const h = location.hostname, p = location.pathname;
    if (/bilibili\.com$/.test(h)) {
      const st = W.__INITIAL_STATE__ || {}, vd = st.videoData || {};
      if (!/^\/(video|bangumi|list)\//.test(p)) return { platform: 'bili', creator: '', title: '' };
      const staff = (vd.staff || []).map(x => x.name).filter(Boolean);
      return { platform: 'bili', creator: (vd.owner && vd.owner.name) || staff[0] || txt(['.up-detail-top .up-name', 'a.up-name', '.up-name', '.staff-name']),
        title: vd.title || txt(['h1.video-title', '.video-title', '.media-title']) };
    }
    if (/youtube\.com$/.test(h)) {
      if (!/^\/(watch|shorts)/.test(p)) return { platform: 'yt', creator: '', title: '' };
      return { platform: 'yt',
        creator: txt(['ytd-watch-metadata #owner #channel-name a', '#owner #channel-name a', 'ytd-video-owner-renderer #channel-name a', 'ytd-reel-player-overlay-renderer #channel-name a', '.slim-owner-channel-name', 'ytm-slim-owner-renderer .slim-owner-channel-name']),
        title: txt(['ytd-watch-metadata h1', 'h1.ytd-watch-metadata', '.slim-video-information-title', 'h2.slim-video-metadata-title']) || document.title.replace(/^\(\d+\)\s*/, '').replace(/ - YouTube$/, '') };
    }
    if (/xiaohongshu\.com$/.test(h)) {
      if (!/\/(explore|discovery\/item)\/\w+/.test(p) && !document.querySelector('#noteContainer, .note-container')) return { platform: 'xhs', creator: '', title: '' };
      return { platform: 'xhs', creator: txt(['.note-container .author-wrapper .username', '.author-wrapper .username', '.author-container .username', '.author .name']),
        title: txt(['#detail-title', '.note-content .title', '.note-container .title']) || document.title.replace(/\s*-\s*小红书.*$/, '') };
    }
    return null;
  }

  let hubOk = GM_getValue('hub', '');
  function post(hub, data) {
    return new Promise((ok, no) => GM_xmlhttpRequest({ method: 'POST', url: hub + '/api/marks/watch', timeout: 4000, data: JSON.stringify(data),
      headers: { 'Content-Type': 'application/json', 'X-Starry-Token': TOKEN },
      onload: r => r.status === 200 ? ok() : no(), onerror: no, ontimeout: no }));
  }
  async function tick() {
    if (document.visibilityState !== 'visible') return;
    const r = read(); if (!r) return;
    const v = document.querySelector('video');
    r.playing = !!(v && !v.paused && !v.ended);
    r.url = location.origin + location.pathname; r.device = DEVICE;
    for (const h of [...new Set([hubOk, ...HUBS].filter(Boolean))]) {
      try { await post(h, r); if (h !== hubOk) GM_setValue('hub', hubOk = h); return; } catch (e) {}
    }
  }
  setTimeout(tick, 3000);
  setInterval(tick, 15000);
  document.addEventListener('visibilitychange', () => setTimeout(tick, 1500));
})();
