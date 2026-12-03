// 能力：遥控 DLNA 播放器（CA1000T 等）、同步歌词、曲库与歌单管理、听歌统计。
const Base = require('../../../starry_music/integrations/constellation.js');

class DesktopMusicAdapter extends Base {
  async init(hub) {
    const r = await super.init(hub);
    const V = () => this.hub && this.hub.adapter && this.hub.adapter('vocab');
    this.wordHooks = {
      lookup: w => { const v = V(); return v && v.lookup(w); },
      add: o => { const v = V(); if (!v || !v.addMine) throw new Error('单词复习没开'); return v.addMine(o); }
    };
    return r;
  }

  _hubDeepseek() {
    const k = this.hub && this.hub.adapter && this.hub.adapter('keys');
    return (k && k.get && k.get('deepseek')) || {};
  }

  aiConfig(b) {
    const r = super.aiConfig(b);
    if (!r.hasKey) {
      const ds = this._hubDeepseek();
      if (ds.key) {
        r.hasKey = true;
        r.keyTail = ds.key.slice(-4);
        if (!b || !Object.keys(b).length) r.model = r.model || ds.model || 'deepseek-chat';
      }
    }
    return r;
  }

  aiLoad() {
    const c = super.aiLoad();
    if (!c.key && !this._writingAi) {
      const ds = this._hubDeepseek();
      if (ds.key) return Object.assign({}, c, { key: ds.key, model: c.model || ds.model || 'deepseek-chat' });
    }
    return c;
  }
}

// 写 music_ai.json 时不把中台共享的密钥落盘进去
const origAiConfig = DesktopMusicAdapter.prototype.aiConfig;
DesktopMusicAdapter.prototype.aiConfig = function (b) {
  this._writingAi = !!(b && Object.keys(b).length);
  try { return origAiConfig.call(this, b); } finally { this._writingAi = false; }
};

module.exports = DesktopMusicAdapter;
