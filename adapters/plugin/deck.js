// Mod：群星 Stream Deck 快捷面板（独立插件，通过 /v1/ 统一总线驱动设备）
// 把平板（如 OnePlus Pad）或旧手机变成桌面毛玻璃大按钮控制台，支持自定义布局与一键恢复默认。
const Adapter = require('../../lib/adapter');
const fs = require('fs');
const path = require('path');

const DEFAULT_TILES = [
  { id: 'play_pause', label: '播放 / 暂停', sub: '手机媒体控制', icon: 'play', color: '#FB7299', cap: 'media.control', args: { cmd: 'play_pause' } },
  { id: 'next_track', label: '下一首 / 下一个', sub: '切歌 · 切视频', icon: 'next', color: '#A78BFA', cap: 'media.control', args: { cmd: 'next' } },
  { id: 'vol_up', label: '音量 +', sub: '调高媒体音量', icon: 'vol_up', color: '#60A5FA', cap: 'media.control', args: { cmd: 'vol_up' } },
  { id: 'vol_down', label: '音量 -', sub: '降低媒体音量', icon: 'vol_down', color: '#38BDF8', cap: 'media.control', args: { cmd: 'vol_down' } },
  { id: 'ho_to_pc', label: '手机 → 电脑', sub: '接力视频 / 网页', icon: 'laptop', color: '#34D399', cap: 'raw:handoff.toPc', args: {} },
  { id: 'ho_to_phone', label: '电脑 → 手机', sub: '推当前标签页', icon: 'phone', color: '#2DD4BF', cap: 'raw:handoff.toPhone', args: {} },
  { id: 'pull_shot', label: '最新截图进剪贴板', sub: process.platform === 'darwin' ? '直接 ⌘V 粘贴' : '直接 Ctrl+V 粘贴', icon: 'image', color: '#F59E0B', cap: 'raw:clip.pullLatestShot', args: {} },
  { id: 'test_clip', label: '测剪贴板同步', sub: '双向写入校验', icon: 'clip', color: '#FBBF24', cap: 'raw:clip.testSync', args: {} },
  { id: 'win_wx', label: '独立窗 · 微信', sub: '不抢占手机屏', icon: 'app:com.tencent.mm', color: '#07C160', cap: 'app.mirror', args: { pkg: 'com.tencent.mm', name: '微信' } },
  { id: 'win_xhs', label: '独立窗 · 小红书', sub: '不抢占手机屏', icon: 'app:com.xingin.xhs', color: '#FF2442', cap: 'app.mirror', args: { pkg: 'com.xingin.xhs', name: '小红书' } },
  { id: 'win_bili', label: '独立窗 · B站', sub: '不抢占手机屏', icon: 'app:tv.danmaku.bili', color: '#FB7299', cap: 'app.mirror', args: { pkg: 'tv.danmaku.bili', name: 'B站' } },
  { id: 'ring_dev', label: '找手机响铃', sub: '星链一键响铃', icon: 'bell', color: '#C084FC', cap: 'device.ring', args: {} },
];

const PRESETS = [
  { name: '播放 / 暂停', icon: 'play', color: '#FB7299', cap: 'media.control', args: { cmd: 'play_pause' } },
  { name: '上一首', icon: 'prev', color: '#A78BFA', cap: 'media.control', args: { cmd: 'prev' } },
  { name: '下一首', icon: 'next', color: '#A78BFA', cap: 'media.control', args: { cmd: 'next' } },
  { name: '音量 +', icon: 'vol_up', color: '#60A5FA', cap: 'media.control', args: { cmd: 'vol_up' } },
  { name: '音量 -', icon: 'vol_down', color: '#38BDF8', cap: 'media.control', args: { cmd: 'vol_down' } },
  { name: '手机静音', icon: 'mute', color: '#94A3B8', cap: 'media.control', args: { cmd: 'mute' } },
  { name: '手机 → 电脑接力', icon: 'laptop', color: '#34D399', cap: 'raw:handoff.toPc', args: {} },
  { name: '电脑 → 手机接力', icon: 'phone', color: '#2DD4BF', cap: 'raw:handoff.toPhone', args: {} },
  { name: '最新截图进剪贴板', icon: 'image', color: '#F59E0B', cap: 'raw:clip.pullLatestShot', args: {} },
  { name: '测剪贴板同步', icon: 'clip', color: '#FBBF24', cap: 'raw:clip.testSync', args: {} },
  { name: '整机投屏', icon: 'cast', color: '#818CF8', cap: 'device.mirror', args: {} },
  { name: '独立窗 · 微信', icon: 'app:com.tencent.mm', color: '#07C160', cap: 'app.mirror', args: { pkg: 'com.tencent.mm', name: '微信' } },
  { name: '独立窗 · 小红书', icon: 'app:com.xingin.xhs', color: '#FF2442', cap: 'app.mirror', args: { pkg: 'com.xingin.xhs', name: '小红书' } },
  { name: '独立窗 · B站', icon: 'app:tv.danmaku.bili', color: '#FB7299', cap: 'app.mirror', args: { pkg: 'tv.danmaku.bili', name: 'B站' } },
  { name: '独立窗 · 抖音', icon: 'app:com.ss.android.ugc.aweme', color: '#FE2C55', cap: 'app.mirror', args: { pkg: 'com.ss.android.ugc.aweme', name: '抖音' } },
  { name: '找手机响铃', icon: 'bell', color: '#C084FC', cap: 'device.ring', args: {} },
  { name: '手机锁屏', icon: 'lock', color: '#F87171', cap: 'ui.key', args: { key: 'lock' } },
  { name: '返回主屏', icon: 'home', color: '#60A5FA', cap: 'ui.key', args: { key: 'home' } },
];

function sanitizeTile(t, idx) {
  if (!t || typeof t !== 'object') return null;
  const label = String(t.label || '').trim().slice(0, 32);
  const cap = String(t.cap || '').trim().slice(0, 64);
  if (!label || !cap) return null;
  const color = /^#[0-9a-fA-F]{6}$/.test(String(t.color || '')) ? String(t.color) : '#8B5CF6';
  const args = (t.args && typeof t.args === 'object' && !Array.isArray(t.args)) ? t.args : {};
  return {
    id: String(t.id || ('tile_' + (idx + 1))).replace(/[^\w\-]/g, '').slice(0, 32) || ('tile_' + (idx + 1)),
    label,
    sub: String(t.sub || '').trim().slice(0, 48),
    icon: String(t.icon || 'bolt').trim().slice(0, 64),
    color,
    cap,
    device: String(t.device || '').trim().slice(0, 40),
    args,
  };
}

class DeckAdapter extends Adapter {
  constructor() {
    super('deck', ['deck']);
    this.config = { cols: 4, device: '', tiles: DEFAULT_TILES.map(x => Object.assign({}, x)) };
  }

  async init(hub) {
    this.hub = hub;
    this.file = path.join(hub.root, 'data', 'deck.json');
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const tiles = Array.isArray(raw.tiles) ? raw.tiles.map(sanitizeTile).filter(Boolean) : [];
      this.config = {
        cols: Math.max(2, Math.min(6, Number(raw.cols) || 4)),
        device: String(raw.device || '').trim(),
        tiles: tiles.length ? tiles : DEFAULT_TILES.map(x => Object.assign({}, x)),
      };
    } catch (e) {
      this.config = { cols: 4, device: '', tiles: DEFAULT_TILES.map(x => Object.assign({}, x)) };
    }
  }

  save(next) {
    const tiles = Array.isArray(next.tiles) ? next.tiles.map(sanitizeTile).filter(Boolean) : this.config.tiles;
    if (!tiles.length) throw new Error('至少保留一个快捷按键');
    this.config = {
      cols: Math.max(2, Math.min(6, Number(next.cols) || this.config.cols || 4)),
      device: next.device != null ? String(next.device).trim() : (this.config.device || ''),
      tiles: tiles.slice(0, 36),
    };
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.config, null, 2));
    }
    return this.config;
  }

  reset() {
    this.config = { cols: 4, device: '', tiles: DEFAULT_TILES.map(x => Object.assign({}, x)) };
    if (this.file) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.config, null, 2));
    }
    return this.config;
  }

  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/deck') return { config: this.config, presets: PRESETS, source: 'v1 接口接入' };
    if (p === '/api/deck/save') return { config: this.save(body || {}) };
    if (p === '/api/deck/reset') return { config: this.reset() };
    throw new Error('没有这个接口');
  }

  actions() {
    return {
      get: async () => ({ config: this.config, presets: PRESETS }),
      save: async (args) => ({ config: this.save(args || {}) }),
      reset: async () => ({ config: this.reset() }),
    };
  }

  async probe() {
    return {
      _note: {
        tiles: this.config.tiles.length,
        cols: this.config.cols,
        url: '/deck',
        badge: 'v1 接口接入',
      },
    };
  }
}

DeckAdapter.DEFAULT_TILES = DEFAULT_TILES;
DeckAdapter.PRESETS = PRESETS;
DeckAdapter.sanitizeTile = sanitizeTile;
module.exports = DeckAdapter;
