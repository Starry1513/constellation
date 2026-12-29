// 能力：island（安卓灵动岛 · 媒体控制 + 跨端接力 Handoff + 单应用独立窗口）。
// 实时读取已连接安卓手机/平板的媒体会话、前台 App 与媒体音量，
// 并支持电脑端（Web 浮岛 + Mac 顶栏原生灵动岛）远程控制：媒体播控、音量调节、双向 Handoff 接力（带视频时间戳）、一键单窗投屏。
const Adapter = require('../../lib/adapter');
const fs = require('fs');
const path = require('path');
const biliLink = require('../../lib/bili-link');

const APP_ICONS_DIR = path.join(__dirname, '..', '..', 'ui', 'icons', 'apps');
const ISLAND_APK = path.join(__dirname, '..', '..', 'lib', 'android', 'starry_island.apk');
const shQuote = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
const b64 = s => Buffer.from(String(s || ''), 'utf8').toString('base64');
function iconUrlOf(pkg) {
  const k = String(pkg || '').trim();
  if (!k || !/^[a-zA-Z0-9._-]+$/.test(k)) return null;
  try {
    if (fs.existsSync(path.join(APP_ICONS_DIR, k + '.png'))) return '/icons/apps/' + k + '.png';
  } catch (e) {}
  return null;
}

const APP_META = {
  'tv.danmaku.bili': { name: '哔哩哔哩', icon: '📺', color: '#FB7299' },
  'tv.danmaku.bilibilihd': { name: 'B站 HD', icon: '📺', color: '#FB7299' },
  'com.netease.cloudmusic': { name: '网易云音乐', icon: '🎵', color: '#E60026' },
  'com.tencent.qqmusic': { name: 'QQ音乐', icon: '🎵', color: '#31C27C' },
  'com.kugou.android': { name: '酷狗音乐', icon: '🎵', color: '#2CA2F9' },
  'com.luna.music': { name: '汽水音乐', icon: '🎵', color: '#00E5A0' },
  'com.apple.android.music': { name: 'Apple Music', icon: '🍎', color: '#FA243C' },
  'com.spotify.music': { name: 'Spotify', icon: '🎧', color: '#1DB954' },
  'com.google.android.youtube': { name: 'YouTube', icon: '▶️', color: '#FF0000' },
  'com.google.android.apps.youtube.music': { name: 'YT Music', icon: '🎵', color: '#FF0000' },
  'com.ss.android.ugc.aweme': { name: '抖音', icon: '🎬', color: '#FE2C55' },
  'com.xingin.xhs': { name: '小红书', icon: '📕', color: '#FF2442' },
  'io.iftech.android.box': { name: '小宇宙', icon: '🎙️', color: '#5B9BF8' },
  'com.ximalaya.ting.android': { name: '喜马拉雅', icon: '🎙️', color: '#F86442' },
  'com.tencent.mm': { name: '微信', icon: '💬', color: '#07C160' },
  'com.tencent.mobileqq': { name: 'QQ', icon: '🐧', color: '#12B7F5' },
  'com.zhihu.android': { name: '知乎', icon: '🧠', color: '#0066FF' },
  'com.eusoft.eudic': { name: '欧路词典', icon: '📖', color: '#4F7DF3' },
  'com.android.chrome': { name: 'Chrome', icon: '🌐', color: '#4285F4' },
  'org.mozilla.firefox': { name: 'Firefox', icon: '🦊', color: '#FF7139' },
  'com.microsoft.emmx': { name: 'Edge', icon: '🌐', color: '#0078D7' },
  'com.heytap.browser': { name: '浏览器', icon: '🌐', color: '#4B8BF5' },
  'com.autonavi.minimap': { name: '高德地图', icon: '🗺️', color: '#1677FF' },
  'com.baidu.BaiduMap': { name: '百度地图', icon: '🗺️', color: '#2932E1' },
  'com.google.android.apps.maps': { name: 'Google Maps', icon: '🗺️', color: '#34A853' },
  'com.maxmpz.audioplayer': { name: 'Poweramp', icon: '🎵', color: '#F59E0B' },
  'com.starry.music': { name: '群星音乐', icon: '🎵', color: '#C9A7FF' },
  'com.starry.link': { name: '群星链接', icon: '✦', color: '#8FD3FF' },
  'com.tencent.wework': { name: '企业微信', icon: '💼', color: '#2B79D7' },
  'com.ss.android.lark': { name: '飞书', icon: '🕊️', color: '#00D6B9' },
  'com.taobao.taobao': { name: '淘宝', icon: '🛍️', color: '#FF5000' },
  'com.jingdong.app.mall': { name: '京东', icon: '🛍️', color: '#E1251B' },
  'com.eg.android.AlipayGphone': { name: '支付宝', icon: '💳', color: '#1677FF' },
  'com.sankuai.meituan': { name: '美团', icon: '🛵', color: '#FFD100' },
  'com.microsoft.office.outlook': { name: 'Outlook', icon: '📧', color: '#0078D4' },
  'com.wudaokou.hippo': { name: '盒马', icon: '🦛', color: '#00A0E9' },
  'com.android.settings': { name: '设置', icon: '⚙️', color: '#64748B' },
};

// 桌面 / 系统界面 / 权限弹窗 / 辅助层包名：不可用于「单窗当前 App」
const IGNORED_FG_PKGS = new Set([
  'android',
  'com.android.systemui',
  'com.android.launcher',
  'com.android.launcher3',
  'com.oppo.launcher',
  'com.oneplus.launcher',
  'com.oplus.launcher',
  'com.miui.home',
  'com.huawei.android.launcher',
  'com.hihonor.android.launcher',
  'com.sec.android.app.launcher',
  'com.google.android.apps.nexuslauncher',
  'com.vivo.launcher',
  'com.bbk.launcher2',
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.oplus.exserviceui',
  'com.coloros.smartsidebar',
  'com.oplus.gesture',
  'com.oplus.wirelesssettings',
  'com.android.shell',
]);

function isIgnoredFgPkg(pkg, line = '') {
  const k = String(pkg || '').trim();
  if (!k || IGNORED_FG_PKGS.has(k)) return true;
  if (/^android\.task\./i.test(k)) return true;
  if (k === 'com.starry.link' && /ClipReadActivity/.test(String(line || ''))) return true;
  return false;
}

const QUICK_APPS = [
  { name: '微信', pkg: 'com.tencent.mm', icon: '💬' },
  { name: '小红书', pkg: 'com.xingin.xhs', icon: '📕' },
  { name: 'B站', pkg: 'tv.danmaku.bili', icon: '📺' },
  { name: '抖音', pkg: 'com.ss.android.ugc.aweme', icon: '🎵' },
  { name: '知乎', pkg: 'com.zhihu.android', icon: '🧠' },
];

function appInfo(pkg) {
  const k = String(pkg || '').trim();
  const base = APP_META[k] || { name: k.split('.').pop() || k || '应用', icon: '', color: '#8ad1ff' };
  return Object.assign({}, base, { iconUrl: iconUrlOf(k) });
}

function fmtPos(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s <= 0) return '';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const pad = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

// 解析 dumpsys media_session：提取所有带标题的 PLAYING / PAUSED / BUFFERING 会话
function parseSessions(txt) {
  const ss = [];
  let cur = null;
  for (const line of String(txt || '').split('\n')) {
    let m;
    if ((m = line.match(/^\s+package=(\S+)/))) {
      cur = { pkg: m[1], state: '', playing: false, positionMs: 0, speed: 1, title: '', artist: '' };
      ss.push(cur);
    } else if (cur && (m = line.match(/state=PlaybackState \{state=(\w+)/))) {
      cur.state = m[1];
      cur.playing = m[1] === 'PLAYING' || m[1] === 'BUFFERING';
      const pm = line.match(/position=(-?\d+)/);
      const sm = line.match(/speed=([0-9.]+)/);
      if (pm) cur.positionMs = Math.max(0, Number(pm[1]) || 0);
      if (sm) cur.speed = Number(sm[1]) || 1;
    } else if (cur && (m = line.match(/description=(.*)$/))) {
      const raw = m[1].trim();
      if (raw && raw !== 'null') {
        const parts = raw.split(', ').map(x => x === 'null' ? '' : x.trim());
        const title = parts.length >= 3 ? parts.slice(0, -2).join(', ') : parts[0];
        const artist = parts.length >= 3 ? parts[parts.length - 2] : (parts[1] || '');
        cur.title = (title || '').slice(0, 200);
        cur.artist = (artist || '').slice(0, 100);
      }
    }
  }
  const active = ss.filter(x => x.title && (x.state === 'PLAYING' || x.state === 'PAUSED' || x.state === 'BUFFERING'));
  active.sort((a, b) => (b.playing ? 1 : 0) - (a.playing ? 1 : 0));
  return active;
}

function parseVolume(txt) {
  const m = String(txt || '').match(/volume is (\d+) in range \[(\d+)\.\.(\d+)\]/i);
  if (!m) return { volume: null, volumeMax: null };
  return { volume: Number(m[1]), volumeMax: Number(m[3]) };
}

function parseForegroundPkg(txt, actTxt = '') {
  const scan = (raw) => {
    for (const line of String(raw || '').split('\n')) {
      const m = line.match(/[ {]([a-zA-Z][\w.]*)\/[\w.$]+[ }]/);
      if (m && m[1] && !isIgnoredFgPkg(m[1], line)) return m[1];
    }
    return null;
  };
  return scan(txt) || scan(actTxt) || null;
}

function parseRecentPkg(recTxt) {
  const lines = String(recTxt || '').split('\n');
  for (const line of lines) {
    let m = line.match(/realActivity=\{([a-zA-Z][\w.]*)\/[\w.$]+\}/);
    if (m && m[1] && !isIgnoredFgPkg(m[1], line)) return m[1];
  }
  for (const line of lines) {
    let m = line.match(/\bI=([a-zA-Z][\w.]*)\/[\w.$]+/) || line.match(/\bA=\d+:([a-zA-Z][\w.]*)\b/);
    if (m && m[1] && !isIgnoredFgPkg(m[1], line)) return m[1];
  }
  return null;
}

class IslandAdapter extends Adapter {
  constructor() {
    super('island', ['island']);
    this.cache = null;
    this.cacheAt = 0;
    this.inflight = null;
    this.pcTabCache = null;
    this.pcTabAt = 0;
    this.clipLink = null;
    this.lastClipPopKey = '';
    this.lastClipPopAt = 0;
    this.islandReady = {};
  }

  _activeClipLink() {
    if (!this.clipLink) return null;
    if (Date.now() > (this.clipLink.expiresAt || 0)) {
      this.clipLink = null;
      return null;
    }
    return this.clipLink;
  }

  async ensurePhoneIsland(adb, serial, { autoInstall = false } = {}) {
    if (!adb || !serial) return false;
    if (this.islandReady[serial] && !autoInstall) return true;
    const chk = await adb.adb(['-s', serial, 'shell', 'pm path com.starry.island 2>/dev/null'], { timeoutMs: 5000 }).catch(() => ({ out: '' }));
    let installed = /package:/.test(String(chk.out || ''));
    if (!installed && autoInstall && fs.existsSync(ISLAND_APK)) {
      const ins = await adb.adb(['-s', serial, 'install', '-r', ISLAND_APK], { timeoutMs: 30000 }).catch(() => ({ out: '' }));
      installed = /Success/i.test(String(ins.out || ''));
    }
    if (!installed) return false;
    await adb.adb(['-s', serial, 'shell', 'appops set com.starry.island SYSTEM_ALERT_WINDOW allow 2>/dev/null; dumpsys deviceidle whitelist +com.starry.island >/dev/null 2>&1; echo ok'], { timeoutMs: 6000 }).catch(() => {});
    this.islandReady[serial] = true;
    return true;
  }

  async showPhoneCapsule(adb, serial, info, { timeoutMs = 10000 } = {}) {
    const ready = await this.ensurePhoneIsland(adb, serial, { autoInstall: false });
    if (ready) {
      const parts = [
        'am start-foreground-service -n com.starry.island/.IslandService',
        `--es url_b64 ${shQuote(b64(info.url))}`,
        info.deepUrl ? `--es deep_url_b64 ${shQuote(b64(info.deepUrl))}` : '',
        `--es title_b64 ${shQuote(b64(info.title || '检测到 B站链接'))}`,
        `--es sub_b64 ${shQuote(b64(info.sub || '点击直接跳转哔哩哔哩'))}`,
        info.pkg ? `--es pkg ${shQuote(info.pkg)}` : '',
        `--es cta_b64 ${shQuote(b64(info.cta || '打开 B站'))}`,
        `--es accent ${shQuote(info.accent || '#FB7299')}`,
        `--ei timeout_ms ${Math.max(3000, Math.min(30000, Number(timeoutMs) || 10000))}`
      ].filter(Boolean).join(' ');
      const r = await adb.adb(['-s', serial, 'shell', parts], { timeoutMs: 6000 }).catch(() => ({ code: 1, out: '' }));
      if (!r.timeout && /Starting service/i.test(String(r.out || ''))) {
        return { ok: true, via: 'overlay' };
      }
    }
    // 兜底：若该设备尚未安装 com.starry.island，退回系统通知直接拉起 B站
    const openTarget = info.deepUrl || info.url;
    const notifCmd = `cmd notification post -t ${shQuote(info.title || '打开 B站')} -c activity -a android.intent.action.VIEW -d ${shQuote(openTarget)} ${info.pkg ? '-p ' + shQuote(info.pkg) : ''} starry_bili ${shQuote(info.sub || '点击跳转哔哩哔哩')}`;
    await adb.adb(['-s', serial, 'shell', notifCmd], { timeoutMs: 6000 }).catch(() => {});
    return { ok: true, via: 'notification' };
  }

  /** 监听剪贴板：发现 B站链接后解析标题，并自动弹出手机原生灵动岛胶囊 */
  async onClipboard(text, from = 'pc', { force = false, device, timeoutMs = 10000, fetchImpl } = {}) {
    const parsed = biliLink.parseBiliClip(text);
    if (!parsed) return null;
    const key = parsed.id || parsed.url;
    if (!force && this.lastClipPopKey === key && Date.now() - this.lastClipPopAt < 8000) {
      return this.clipLink;
    }
    this.lastClipPopKey = key;
    this.lastClipPopAt = Date.now();

    const info = (await biliLink.resolveBiliClip(text, { fetchImpl }).catch(() => null)) || parsed;
    this.clipLink = Object.assign({}, info, {
      from,
      at: Date.now(),
      expiresAt: Date.now() + 60000
    });
    this.cacheAt = 0;

    const adb = this._adb();
    const devs = this._phoneDevices();
    let targets = [];
    if (device) {
      const hit = devs.find(d => d.id === device);
      if (hit) targets = [hit];
    } else if (from && from !== 'pc' && from !== 'hub' && from !== 'manual') {
      const same = devs.find(d => d.id === from);
      targets = same ? [same] : devs;
    } else {
      targets = devs;
    }

    const popped = [];
    if (adb && targets.length) {
      await Promise.all(targets.map(async d => {
        const res = await this.showPhoneCapsule(adb, d.serial, info, { timeoutMs }).catch(e => ({ ok: false, error: e.message }));
        popped.push(Object.assign({ device: d.id, name: d.name }, res));
      }));
    }
    this.clipLink.popped = popped;
    return this.clipLink;
  }

  async init(hub) { this.hub = hub; }

  _adb() { return this.hub && this.hub.adapter('adb'); }

  _phoneDevices() {
    const adb = this._adb();
    if (!adb || !adb.serial) return [];
    const out = [];
    for (const [id, serial] of Object.entries(adb.serial)) {
      if (!serial) continue;
      const dev = (this.hub.cfg.devices || []).find(d => d.id === id);
      out.push({ id, name: (dev && dev.name) || id, serial });
    }
    return out;
  }

  async _readDevice(dev) {
    const adb = this._adb();
    const cmd = 'dumpsys media_session | grep -E "^ +package=|state=PlaybackState|description="; echo @@VOL@@; cmd media_session volume --stream 3 --get 2>/dev/null || true; echo @@FG@@; dumpsys window | grep -E "mFocusedApp|mCurrentFocus" | head -n 6; echo @@ACT@@; dumpsys activity activities | grep -E "topResumedActivity|mResumedActivity|ResumedActivity" | head -n 6; echo @@REC@@; dumpsys activity recents | grep -E "realActivity=|Recent #[0-6]:" | head -n 14';
    const r = await adb.adb(['-s', dev.serial, 'shell', cmd], { timeoutMs: 5000 });
    if (r.timeout || (r.code !== 0 && !String(r.out || '').trim())) return null;
    const raw = String(r.out || '');
    const [ms, rest1 = ''] = raw.split('@@VOL@@');
    const [volTxt, rest2 = ''] = rest1.split('@@FG@@');
    const [fgTxt, rest3 = ''] = rest2.split('@@ACT@@');
    const [actTxt, recTxt = ''] = rest3.split('@@REC@@');
    const sessions = parseSessions(ms);
    const vol = parseVolume(volTxt);
    const fgPkg = parseForegroundPkg(fgTxt, actTxt);
    const fgMeta = fgPkg ? appInfo(fgPkg) : null;
    const recentPkg = parseRecentPkg(recTxt);
    const recentMeta = recentPkg ? appInfo(recentPkg) : null;
    const devInfo = {
      id: dev.id,
      name: dev.name,
      fgPkg: fgPkg || null,
      fgAppName: fgMeta ? fgMeta.name : null,
      fgAppIcon: fgMeta ? fgMeta.icon : '',
      fgAppIconUrl: fgMeta ? fgMeta.iconUrl : null,
      recentPkg: recentPkg || null,
      recentAppName: recentMeta ? recentMeta.name : null,
      volume: vol.volume,
      volumeMax: vol.volumeMax,
    };
    if (!sessions.length) return { devInfo, media: null };
    const top = sessions[0];
    const meta = appInfo(top.pkg);
    const positionSec = Math.max(0, Math.floor((Number(top.positionMs) || 0) / 1000));
    return {
      devInfo,
      media: {
        device: dev.id,
        deviceName: dev.name,
        pkg: top.pkg,
        appName: meta.name,
        appIcon: meta.icon,
        appIconUrl: meta.iconUrl,
        appColor: meta.color,
        state: top.state,
        playing: top.playing,
        positionMs: top.positionMs,
        positionSec,
        positionText: fmtPos(top.positionMs),
        speed: top.speed,
        title: top.title,
        artist: top.artist,
        volume: vol.volume,
        volumeMax: vol.volumeMax,
        fgPkg: fgPkg || null,
        fgAppName: fgMeta ? fgMeta.name : null,
        updatedAt: Date.now(),
        sessionsCount: sessions.length,
      },
    };
  }

  async _pcTab() {
    if (this.pcTabAt && Date.now() - this.pcTabAt < 6000) return this.pcTabCache;
    this.pcTabAt = Date.now();
    const ho = this.hub && this.hub.adapter('handoff');
    if (ho && ho.currentPcTab) {
      this.pcTabCache = await ho.currentPcTab().catch(() => null);
    } else {
      this.pcTabCache = null;
    }
    return this.pcTabCache;
  }

  async snapshot(force = false) {
    if (!force && this.cache && Date.now() - this.cacheAt < 2200) return this.cache;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const devs = this._phoneDevices();
        const [rawList, pcTab] = await Promise.all([
          Promise.all(devs.map(d => this._readDevice(d).catch(() => null))),
          this._pcTab(),
        ]);
        const valid = rawList.filter(Boolean);
        const results = valid.map(x => x.media).filter(Boolean);
        results.sort((a, b) => (b.playing ? 1 : 0) - (a.playing ? 1 : 0));
        const active = results[0] || null;
        const primaryDevice = (active && valid.find(x => x.devInfo.id === active.device)?.devInfo)
          || (valid[0] && valid[0].devInfo)
          || (devs[0] ? { id: devs[0].id, name: devs[0].name, fgPkg: null, fgAppName: null, fgAppIcon: '📱' } : null);
        const voiceAd = this.hub && this.hub.adapter('voice');
        const voiceSnap = (voiceAd && typeof voiceAd.hudSnapshot === 'function') ? voiceAd.hudSnapshot() : null;
        const data = {
          items: results,
          active,
          primaryDevice,
          clipLink: this._activeClipLink(),
          voice: voiceSnap,
          handoff: {
            pcTab: pcTab ? { url: pcTab.url, title: pcTab.title, positionSec: pcTab.positionSec || 0, positionText: pcTab.positionText || '' } : null,
            phoneTarget: active
              ? `${active.appName} · ${active.title}${active.positionText ? ' (' + active.positionText + ')' : ''}`
              : (primaryDevice && primaryDevice.fgAppName ? `手机当前：${primaryDevice.fgAppName}` : ''),
          },
          quickApps: QUICK_APPS.map(a => Object.assign({}, a, { iconUrl: iconUrlOf(a.pkg) })),
          devices: devs.map(d => ({ id: d.id, name: d.name })),
          ts: Date.now(),
        };
        this.cache = data;
        this.cacheAt = Date.now();
        return data;
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  async control({ device, cmd, value, pkg, name, url } = {}) {
    // 录音转写灵动岛指令不依赖手机 ADB，单电脑即可直接响应
    if (cmd === 'voice_dismiss' || cmd === 'voice_cancel' || cmd === 'voice_open_dir' || cmd === 'voice_open_se') {
      const voiceAd = this.hub && this.hub.adapter('voice');
      if (!voiceAd) throw new Error('录音转写适配器未启用');
      let toast = '';
      if (cmd === 'voice_dismiss') {
        voiceAd.dismissDone(value);
        toast = '已收起转写完成提示';
      } else if (cmd === 'voice_cancel') {
        await voiceAd.api({ pathname: '/api/voice/cancel' }, { id: value });
        toast = '已取消当前转写';
      } else if (cmd === 'voice_open_dir') {
        const target = value ? voiceAd.itemDirOf(voiceAd.getItem(value)) : voiceAd.settings.storageDir;
        voiceAd.openPathOnHost(target);
        toast = '已打开录音目录';
      } else if (cmd === 'voice_open_se') {
        voiceAd.openInSubtitleEdit(value);
        toast = '已启动 Subtitle Edit 校对';
      }
      this.cacheAt = 0;
      const snap = await this.snapshot(false);
      return Object.assign({}, snap, { toast });
    }

    const adb = this._adb();
    if (!adb) throw new Error('ADB 适配器未启用');
    const devs = this._phoneDevices();
    let target = devs.find(d => d.id === device) || devs[0];
    if (!target) {
      const snap = await this.snapshot(true);
      if (snap.active) target = devs.find(d => d.id === snap.active.device);
    }

    if (cmd === 'dismiss_clip_link') {
      this.clipLink = null;
      this.cacheAt = 0;
      if (adb && devs.length) {
        await Promise.all(devs.map(d => adb.adb(['-s', d.serial, 'shell', 'am start-foreground-service -n com.starry.island/.IslandService --es cmd dismiss'], { timeoutMs: 3000 }).catch(() => {})));
      }
      const snap = await this.snapshot(false);
      return Object.assign({}, snap, { toast: '已收起灵动岛' });
    }
    if (cmd === 'pop_link') {
      const raw = String(url || value || '').trim();
      const res = await this.onClipboard(raw, 'manual', { force: true, device: (target && target.id) || device });
      if (!res) throw new Error('未识别到 B站链接');
      const snap = await this.snapshot(false);
      return Object.assign({}, snap, { toast: `已弹出 B站灵动岛：${res.title}`, clipLink: res });
    }
    if (cmd === 'open_clip_link') {
      const link = this._activeClipLink();
      const targetUrl = String(url || (link && link.url) || '').trim();
      const targetDeep = String((link && link.deepUrl) || '').trim();
      const targetPkg = String(pkg || (link && link.pkg) || 'tv.danmaku.bili').trim();
      if (!targetUrl && !targetDeep) throw new Error('没有可打开的 B站链接');
      this.clipLink = null;
      this.cacheAt = 0;
      if (target && adb) {
        const openCmd = [
          targetDeep && targetPkg ? `am start --user 0 -a android.intent.action.VIEW -d ${shQuote(targetDeep)} -p ${shQuote(targetPkg)} >/dev/null 2>&1` : '',
          targetUrl && targetPkg ? `am start --user 0 -a android.intent.action.VIEW -d ${shQuote(targetUrl)} -p ${shQuote(targetPkg)} >/dev/null 2>&1` : '',
          targetUrl ? `am start --user 0 -a android.intent.action.VIEW -d ${shQuote(targetUrl)} >/dev/null 2>&1` : ''
        ].filter(Boolean).join(' || ');
        await adb.adb(['-s', target.serial, 'shell', openCmd], { timeoutMs: 6000 });
        await adb.adb(['-s', target.serial, 'shell', 'am start-foreground-service -n com.starry.island/.IslandService --es cmd dismiss'], { timeoutMs: 3000 }).catch(() => {});
        const snap = await this.snapshot(false);
        return Object.assign({}, snap, { toast: `已在 ${target.name} 打开 B站` });
      }
      throw new Error('没有已连接的安卓设备');
    }

    // 跨端接力：电脑 → 手机 / 手机 → 电脑
    if (cmd === 'handoff_to_phone') {
      const ho = this.hub.adapter('handoff');
      if (!ho) throw new Error('跨端接力适配器未启用');
      const r = await ho.toPhone({ device: (target && target.id) || device, url });
      const snap = await this.snapshot(false);
      return Object.assign({}, snap, { toast: r.message || '已推送到手机打开', handoffResult: r });
    }
    if (cmd === 'handoff_to_pc') {
      const ho = this.hub.adapter('handoff');
      if (!ho) throw new Error('跨端接力适配器未启用');
      const r = await ho.toPc({ device: (target && target.id) || device, url });
      const snap = await this.snapshot(false);
      return Object.assign({}, snap, { toast: r.message || '已在电脑打开', handoffResult: r });
    }

    if (!target) throw new Error('没有已连接的安卓设备');

    const dispatchMap = {
      play_pause: ['play-pause', 'KEYCODE_MEDIA_PLAY_PAUSE'],
      play: ['play', 'KEYCODE_MEDIA_PLAY'],
      pause: ['pause', 'KEYCODE_MEDIA_PAUSE'],
      prev: ['previous', 'KEYCODE_MEDIA_PREVIOUS'],
      next: ['next', 'KEYCODE_MEDIA_NEXT'],
      rewind: ['rewind', 'KEYCODE_MEDIA_REWIND'],
      forward: ['fast-forward', 'KEYCODE_MEDIA_FAST_FORWARD'],
    };

    let toast = '';
    if (dispatchMap[cmd]) {
      const [mKey, kCode] = dispatchMap[cmd];
      // ColorOS / Realme UI 等系统在非 root shell 下可能拦截 input keyevent，优先走 su + media_session dispatch，自动回退普通 shell / keyevent
      const sh = `su -c "cmd media_session dispatch ${mKey}" 2>/dev/null || cmd media_session dispatch ${mKey} 2>/dev/null || input keyevent ${kCode}`;
      await adb.adb(['-s', target.serial, 'shell', sh], { timeoutMs: 5000 });
    } else if (cmd === 'vol_up' || cmd === 'vol_down') {
      const adj = cmd === 'vol_up' ? 'raise' : 'lower';
      const kCode = cmd === 'vol_up' ? 'KEYCODE_VOLUME_UP' : 'KEYCODE_VOLUME_DOWN';
      const sh = `su -c "cmd media_session volume --show --stream 3 --adj ${adj}" 2>/dev/null || cmd media_session volume --show --stream 3 --adj ${adj} 2>/dev/null || input keyevent ${kCode}`;
      await adb.adb(['-s', target.serial, 'shell', sh], { timeoutMs: 5000 });
    } else if (cmd === 'mute') {
      const sh = `su -c "input keyevent KEYCODE_VOLUME_MUTE" 2>/dev/null || input keyevent KEYCODE_VOLUME_MUTE`;
      await adb.adb(['-s', target.serial, 'shell', sh], { timeoutMs: 5000 });
    } else if (cmd === 'set_volume') {
      const v = Math.max(0, Math.round(Number(value)));
      if (!Number.isFinite(v)) throw new Error('音量参数无效');
      const sh = `su -c "cmd media_session volume --show --stream 3 --set ${v}" 2>/dev/null || cmd media_session volume --show --stream 3 --set ${v}`;
      await adb.adb(['-s', target.serial, 'shell', sh], { timeoutMs: 5000 });
    } else if (cmd === 'open_app') {
      const p = String(pkg || '').trim();
      if (!p) throw new Error('缺少包名');
      await adb.adb(['-s', target.serial, 'shell', 'monkey', '-p', p, '-c', 'android.intent.category.LAUNCHER', '1'], { timeoutMs: 5000 });
      toast = `已在手机切到 ${appInfo(p).name}`;
    } else if (cmd === 'mirror_app') {
      let p = String(pkg || '').trim();
      if (!p || isIgnoredFgPkg(p)) {
        // 实时重读当前设备：优先真前台 App（不被后台音乐抢占），其次正在播放的媒体 / 最近使用的用户 App
        const fresh = await this._readDevice(target).catch(() => null);
        const fg = fresh && fresh.devInfo && fresh.devInfo.fgPkg;
        const recent = fresh && fresh.devInfo && fresh.devInfo.recentPkg;
        const media = fresh && fresh.media;
        p = fg
          || (media && media.playing && !isIgnoredFgPkg(media.pkg) ? media.pkg : '')
          || recent
          || (media && !isIgnoredFgPkg(media.pkg) ? media.pkg : '')
          || '';
        if (!p) {
          const snap = await this.snapshot(true);
          p = (snap.primaryDevice && snap.primaryDevice.fgPkg)
            || (snap.primaryDevice && snap.primaryDevice.recentPkg)
            || (snap.active && !isIgnoredFgPkg(snap.active.pkg) ? snap.active.pkg : '')
            || '';
        }
      }
      if (!p) throw new Error('未识别到当前可单窗打开的应用（手机在桌面或锁屏），请先打开目标 App 或点下方快捷图标');
      const label = String(name || '').trim() || appInfo(p).name;
      const acts = adb.actions();
      if (!acts.mirrorApp) throw new Error('当前 ADB 适配器不支持单应用独立窗口');
      toast = await acts.mirrorApp({ device: target.id, pkg: p, name: label });
    } else {
      throw new Error('不支持的控制指令：' + cmd);
    }

    await new Promise(r => setTimeout(r, 220));
    const snap = await this.snapshot(true);
    if (!toast && (cmd === 'vol_up' || cmd === 'vol_down' || cmd === 'set_volume')) {
      const v = (snap.active && snap.active.volume != null) ? snap.active : snap.primaryDevice;
      if (v && v.volume != null && v.volumeMax) toast = `音量 ${Math.round(v.volume / v.volumeMax * 100)}%`;
    }
    return toast ? Object.assign({}, snap, { toast }) : snap;
  }

  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/island') return await this.snapshot(u.searchParams.get('force') === '1');
    if (p === '/api/island/control') return await this.control(body || {});
    throw new Error('没有这个接口');
  }

  actions() {
    return {
      status: () => this.snapshot(true),
      control: (args) => this.control(args || {}),
      popLink: async ({ device, url, text, timeoutMs } = {}) => {
        const res = await this.onClipboard(text || url || '', 'manual', { force: true, device, timeoutMs });
        if (!res) throw new Error('未识别到 B站链接（支持 bilibili.com / b23.tv / BV号）');
        const names = (res.popped || []).filter(x => x.ok).map(x => `${x.name}(${x.via === 'overlay' ? '灵动岛' : '通知'})`);
        return names.length ? `已弹出「${res.title}」→ ${names.join('、')}` : `已准备灵动岛胶囊「${res.title}」（未检测到在线 ADB 设备）`;
      },
      dismissLink: () => this.control({ cmd: 'dismiss_clip_link' }),
      installPhoneIsland: async ({ device } = {}) => {
        const adb = this._adb();
        const devs = this._phoneDevices();
        const target = devs.find(d => d.id === device) || devs[0];
        if (!adb || !target) throw new Error('没有已连接的 ADB 手机');
        const ok = await this.ensurePhoneIsland(adb, target.serial, { autoInstall: true });
        if (!ok) throw new Error('安装群星灵动岛组件失败（请确认手机允许 ADB 安装）');
        return `已在 ${target.name} 安装并授权群星灵动岛组件`;
      }
    };
  }

  async probe() {
    const snap = await this.snapshot(false);
    return { _note: { active: snap.active ? `${snap.active.appName}: ${snap.active.title}` : null, count: snap.items.length, device: snap.primaryDevice ? snap.primaryDevice.name : null } };
  }
}

IslandAdapter.parseSessions = parseSessions;
IslandAdapter.parseVolume = parseVolume;
IslandAdapter.parseForegroundPkg = parseForegroundPkg;
IslandAdapter.parseRecentPkg = parseRecentPkg;
IslandAdapter.IGNORED_FG_PKGS = IGNORED_FG_PKGS;
IslandAdapter.appInfo = appInfo;
IslandAdapter.fmtPos = fmtPos;
module.exports = IslandAdapter;
