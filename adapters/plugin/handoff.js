// 能力：handoff（跨端接力 + 单应用独立窗口）。
// · 电脑 → 手机：读取电脑当前浏览器标签页 URL（B站/YouTube 自动附带精确播放时间戳），一键在手机打开；
// · 手机 → 电脑：自动识别手机浏览器地址栏（经 ctl 控件树）、正在播放的 B站/YouTube 视频（附带精确时间戳）或跨端剪贴板链接，一键在电脑打开；
// · 单应用独立窗口：通过 scrcpy --new-display --start-app=<pkg> 独立弹窗打开微信/小红书/B站/抖音，不抢占手机主屏幕。
const Adapter = require('../../lib/adapter');
const fs = require('fs');
const path = require('path');
const mac = process.platform === 'darwin' ? require('../../lib/mac') : null;
const win = process.platform === 'win32' ? require('../../lib/win') : null;

const APP_ICONS_DIR = path.join(__dirname, '..', '..', 'ui', 'icons', 'apps');
function iconUrlOf(pkg) {
  const k = String(pkg || '').trim();
  if (!k || !/^[a-zA-Z0-9._-]+$/.test(k)) return null;
  try { if (fs.existsSync(path.join(APP_ICONS_DIR, k + '.png'))) return '/icons/apps/' + k + '.png'; } catch (e) {}
  return null;
}

const QUICK_APPS = [
  { name: '微信', pkg: 'com.tencent.mm', icon: '💬' },
  { name: '小红书', pkg: 'com.xingin.xhs', icon: '📕' },
  { name: 'B站', pkg: 'tv.danmaku.bili', icon: '📺' },
  { name: '抖音', pkg: 'com.ss.android.ugc.aweme', icon: '🎵' },
  { name: '知乎', pkg: 'com.zhihu.android', icon: '🧠' },
  { name: '欧路词典', pkg: 'com.eusoft.eudic', icon: '📖' },
];

const BROWSER_PKGS = new Set([
  'com.android.chrome', 'com.chrome.beta', 'com.chrome.canary', 'org.chromium.chrome',
  'org.mozilla.firefox', 'com.microsoft.emmx', 'com.brave.browser', 'com.opera.browser',
  'com.heytap.browser', 'com.coloros.browser', 'com.quark.browser', 'mark.via', 'mark.via.gp', 'com.UCMobile',
]);

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

function appendTimestamp(rawUrl, sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (!rawUrl || s <= 0) return rawUrl;
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.toLowerCase();
    if (host.includes('bilibili.com') && u.pathname.includes('/video/')) {
      u.searchParams.set('t', String(s));
      return u.toString();
    }
    if (host.includes('youtube.com') && (u.pathname === '/watch' || u.pathname.startsWith('/live/'))) {
      u.searchParams.set('t', `${s}s`);
      return u.toString();
    }
    if (host === 'youtu.be') {
      u.searchParams.set('t', String(s));
      return u.toString();
    }
  } catch (e) {}
  return rawUrl;
}

function normTitle(s) {
  return String(s || '').replace(/<[^>]+>/g, '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function matchBiliResult(queryTitle, list) {
  const q = normTitle(queryTitle);
  if (!q || !Array.isArray(list) || !list.length) return null;
  let best = null, bestScore = 0;
  for (const item of list.slice(0, 10)) {
    if (!item || !item.bvid) continue;
    const t = normTitle(item.title);
    if (!t) continue;
    let score = 0;
    if (t === q) score = 1;
    else if (t.includes(q) || q.includes(t)) score = Math.min(t.length, q.length) / Math.max(t.length, q.length);
    else {
      // 字符重合比例（兼容中英文标题略微截断）
      const qChars = new Set(q);
      let hit = 0;
      for (const ch of qChars) if (t.includes(ch)) hit++;
      score = hit / Math.max(1, qChars.size);
      if (score < 0.72) score = 0;
    }
    if (score > bestScore) { bestScore = score; best = item; }
  }
  return bestScore >= 0.72 ? best : null;
}

function extractUrlFromNodes(nodes) {
  if (!Array.isArray(nodes)) return null;
  // 优先找带地址栏 id（url_bar / omnibox / address / url）的节点
  const ranked = [...nodes].sort((a, b) => {
    const score = n => /url_bar|omnibox|address|url/i.test(String(n.id || '')) ? 2 : (/^https?:\/\//i.test(String(n.text || '').trim()) ? 1 : 0);
    return score(b) - score(a);
  });
  for (const n of ranked) {
    const raw = String(n.text || '').trim();
    if (!raw || raw.length > 2048 || /\s/.test(raw)) continue;
    if (/^https?:\/\/[^\s"'<>]+$/i.test(raw)) return raw;
    if (/url_bar|omnibox|address/i.test(String(n.id || '')) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(raw)) {
      return 'https://' + raw;
    }
  }
  return null;
}

class HandoffAdapter extends Adapter {
  constructor() {
    super('handoff', ['handoff']);
    this.history = [];
    this.buvid3 = null;
    this.buvidAt = 0;
  }

  async init(hub) { this.hub = hub; }

  defaultPhone(dev) {
    if (dev) return dev;
    const adb = this.hub.adapter('adb');
    const online = this.hub.devices.find(d => !d.self && d.type !== 'pc' && adb && adb.serialFor && adb.serialFor(d.id));
    if (online) return online.id;
    const sl = this.hub.adapter('starlink');
    const slOnline = this.hub.devices.find(d => !d.self && d.type !== 'pc' && this.hub.get(d.id, 'starlink', 'online'));
    return (slOnline && slOnline.id) || (this.hub.devices.find(d => !d.self && d.type !== 'pc') || {}).id;
  }

  pushHist(item) {
    this.history.unshift(Object.assign({ at: Date.now() }, item));
    if (this.history.length > 20) this.history.length = 20;
  }

  async currentPcTab() {
    const reader = (mac && mac.frontBrowserTab) ? mac.frontBrowserTab : (win && win.frontBrowserTab ? win.frontBrowserTab : null);
    if (reader) {
      const tab = await reader();
      if (tab && tab.url) {
        const positionSec = Math.max(0, Math.floor(Number(tab.positionSec) || 0));
        return {
          url: appendTimestamp(tab.url, positionSec),
          rawUrl: tab.url,
          title: tab.title || '',
          positionSec,
          positionText: positionSec > 0 ? formatTime(positionSec) : '',
        };
      }
    }
    const clipAdapter = this.hub && this.hub.adapter ? this.hub.adapter('clip') : null;
    const cachedClip = String((clipAdapter && (clipAdapter.lastText || clipAdapter.last || (clipAdapter.cur && clipAdapter.cur.text))) || '').trim();
    if (/^https?:\/\//i.test(cachedClip)) {
      return { url: cachedClip, rawUrl: cachedClip, title: '来自电脑剪贴板', positionSec: 0, positionText: '' };
    }
    const clipReader = (mac && mac.readClip) ? mac.readClip : (win && win.readClip ? win.readClip : null);
    if (clipReader) {
      const clip = String((await clipReader().catch(() => '')) || '').trim();
      if (/^https?:\/\//i.test(clip)) return { url: clip, rawUrl: clip, title: '来自电脑剪贴板', positionSec: 0, positionText: '' };
    }
    return null;
  }

  async resolveBiliUrl(title, positionSec) {
    const clean = String(title || '').trim();
    if (!clean) return null;
    const fallbackUrl = `https://search.bilibili.com/all?keyword=${encodeURIComponent(clean)}`;
    try {
      if (!this.buvid3 || Date.now() - this.buvidAt > 3600e3) {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), 3500);
        try {
          const spi = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
            headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
            signal: ctrl.signal,
          }).then(r => r.json());
          if (spi && spi.data && spi.data.b_3) { this.buvid3 = spi.data.b_3; this.buvidAt = Date.now(); }
        } finally { clearTimeout(tm); }
      }
      if (this.buvid3) {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), 4000);
        try {
          const res = await fetch(`https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(clean)}`, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
              'Referer': 'https://www.bilibili.com/',
              'Cookie': `buvid3=${this.buvid3}`,
            },
            signal: ctrl.signal,
          }).then(r => r.json());
          const hit = matchBiliResult(clean, res && res.data && res.data.result);
          if (hit && hit.bvid) {
            return {
              url: appendTimestamp(`https://www.bilibili.com/video/${hit.bvid}`, positionSec),
              exact: true,
              bvid: hit.bvid,
            };
          }
        } finally { clearTimeout(tm); }
      }
    } catch (e) {}
    return { url: fallbackUrl, exact: false };
  }

  async readClipboardUrl() {
    const clip = this.hub.adapter('clip');
    const clipReader = (mac && mac.readClip) ? mac.readClip : (win && win.readClip ? win.readClip : null);
    const candidates = [
      clip && (clip.lastText || clip.last || (clip.cur && clip.cur.text)),
      clipReader ? await clipReader().catch(() => '') : '',
    ];
    for (const raw of candidates) {
      const m = String(raw || '').match(/https?:\/\/[^\s"'<>]+/i);
      if (m) return m[0].replace(/[),.;!?]+$/, '');
    }
    return null;
  }

  async readPhoneBrowserUrl(dev) {
    const ctl = this.hub.adapter('ctl');
    if (!ctl || !ctl.exec) return null;
    try {
      const r = await ctl.exec(dev, 'ui', { all: false });
      const ui = (r && r.result) || r;
      if (!ui || !BROWSER_PKGS.has(String(ui.pkg || ''))) return null;
      const url = extractUrlFromNodes(ui.nodes);
      return url ? { url, pkg: ui.pkg } : null;
    } catch (e) {
      return null;
    }
  }

  async toPhone({ device, url, positionSec } = {}) {
    const dev = this.defaultPhone(device);
    if (!dev) throw new Error('没有可用的手机/平板设备');
    let targetUrl = String(url || '').trim();
    let title = '';
    let sec = Math.max(0, Math.floor(Number(positionSec) || 0));
    if (!targetUrl) {
      const tab = await this.currentPcTab();
      if (!tab) throw new Error('未检测到电脑前台浏览器链接或剪贴板 URL');
      targetUrl = tab.url;
      title = tab.title || '';
      sec = tab.positionSec || 0;
    } else if (sec > 0) {
      targetUrl = appendTimestamp(targetUrl, sec);
    }
    if (!/^https?:\/\//i.test(targetUrl)) throw new Error('仅支持 http(s) 链接');
    let msg = '';
    try {
      msg = await this.hub.action('adb', 'openUrl', { device: dev, url: targetUrl });
    } catch (adbErr) {
      // ADB 未连接时降级走星链发送链接到手机
      const sl = this.hub.adapter('starlink');
      if (sl && this.hub.get(dev, 'starlink', 'online')) {
        await this.hub.action('starlink', 'shareText', { device: dev, text: targetUrl });
        msg = '已通过星链推送链接到手机剪贴板';
      } else {
        throw adbErr;
      }
    }
    const tsTag = sec > 0 ? `（${formatTime(sec)}）` : '';
    this.pushHist({ dir: 'to_phone', device: dev, url: targetUrl, title, positionSec: sec });
    return {
      ok: true,
      direction: 'to_phone',
      device: dev,
      url: targetUrl,
      title,
      positionSec: sec,
      message: `${msg}${tsTag}`,
    };
  }

  async toPc({ device, url } = {}) {
    const dev = this.defaultPhone(device);
    let targetUrl = String(url || '').trim();
    let title = '';
    let positionSec = 0;
    let source = 'manual';

    // 1) 若手机当前前台是浏览器，优先从 ctl 控件树直读地址栏 URL
    if (!targetUrl && dev) {
      const browser = await this.readPhoneBrowserUrl(dev);
      if (browser && browser.url) {
        targetUrl = browser.url;
        title = '来自手机浏览器';
        source = 'phone_browser';
      }
    }

    // 2) 检查手机正在播放/暂停的媒体（B站 / YouTube，带精确时间戳）
    if (!targetUrl) {
      const island = this.hub.adapter('island');
      const snap = island && island.snapshot ? await island.snapshot(false).catch(() => null) : null;
      const media = snap && ((dev && (snap.items || []).find(i => i.device === dev)) || snap.active);
      if (media && media.title && /bili|youtube/i.test(String(media.pkg || ''))) {
        positionSec = Math.max(0, Math.floor((Number(media.positionMs) || 0) / 1000));
        title = media.title;
        source = 'phone_media';
        // 若剪贴板已有对应平台的直链，直接叠加精确时间戳
        const clipUrl = await this.readClipboardUrl();
        const isBili = /bili/i.test(media.pkg);
        if (clipUrl && ((isBili && /bilibili\.com|b23\.tv/i.test(clipUrl)) || (!isBili && /youtube\.com|youtu\.be/i.test(clipUrl)))) {
          targetUrl = appendTimestamp(clipUrl, positionSec);
        } else if (isBili) {
          const resolved = await this.resolveBiliUrl(media.title, positionSec);
          if (resolved && resolved.url) targetUrl = resolved.url;
        } else {
          targetUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(media.title)}`;
        }
      }
    }

    // 3) 回退：跨端剪贴板 / Mac 剪贴板中的链接（网页、小红书、地图等）
    if (!targetUrl) {
      const clipUrl = await this.readClipboardUrl();
      if (clipUrl) {
        targetUrl = clipUrl;
        title = '来自跨端剪贴板';
        source = 'clipboard';
      }
    }

    if (!targetUrl) throw new Error('未在手机浏览器、正在看的视频或跨端剪贴板中找到可接力内容');
    if (mac && mac.openFront) mac.openFront(targetUrl);
    else if (mac && mac.open) mac.open(targetUrl);
    else if (win && win.openFront) win.openFront(targetUrl);
    else if (process.platform === 'win32') require('child_process').spawn('rundll32.exe', ['url.dll,FileProtocolHandler', targetUrl], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    const tsTag = positionSec > 0 ? `（${formatTime(positionSec)}）` : '';
    this.pushHist({ dir: 'to_pc', device: dev || null, url: targetUrl, title, positionSec, source });
    return {
      ok: true,
      direction: 'to_pc',
      device: dev || null,
      url: targetUrl,
      title,
      positionSec,
      source,
      message: `已在电脑打开${title ? '：' + title.slice(0, 28) : ''}${tsTag}`,
    };
  }

  async view() {
    const tab = await this.currentPcTab().catch(() => null);
    const phones = this.hub.devices.filter(d => !d.self && d.type !== 'pc').map(d => ({ id: d.id, name: d.name }));
    return { currentTab: tab, phones, quickApps: QUICK_APPS.map(a => Object.assign({}, a, { iconUrl: iconUrlOf(a.pkg) })), history: this.history };
  }

  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/handoff') return this.view();
    if (p === '/api/handoff/to-phone') return Object.assign(await this.view(), { result: await this.toPhone(body || {}) });
    if (p === '/api/handoff/to-pc') return Object.assign(await this.view(), { result: await this.toPc(body || {}) });
    if (p === '/api/handoff/mirror-app') {
      const dev = this.defaultPhone((body || {}).device);
      const app = QUICK_APPS.find(a => a.pkg === (body || {}).pkg);
      const msg = await this.hub.action('adb', 'mirrorApp', {
        device: dev,
        pkg: (body || {}).pkg,
        size: (body || {}).size,
        name: (body || {}).name || (app && app.name),
      });
      return Object.assign(await this.view(), { result: { ok: true, message: msg } });
    }
    throw new Error('没有这个接口');
  }

  actions() {
    return {
      toPhone: (args) => this.toPhone(args || {}),
      toPc: (args) => this.toPc(args || {}),
      view: () => this.view(),
    };
  }

  async probe() {
    return { _note: { history: this.history.length } };
  }
}

HandoffAdapter.QUICK_APPS = QUICK_APPS;
HandoffAdapter.formatTime = formatTime;
HandoffAdapter.appendTimestamp = appendTimestamp;
HandoffAdapter.matchBiliResult = matchBiliResult;
HandoffAdapter.extractUrlFromNodes = extractUrlFromNodes;
module.exports = HandoffAdapter;
