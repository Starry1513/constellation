const test = require('node:test');
const assert = require('node:assert/strict');
const IslandAdapter = require('../adapters/plugin/island');

test('island: parseSessions 正确解析 B站 PLAYING 与网易云 PAUSED，且播放中优先', () => {
  const sample = `
      package=com.netease.cloudmusic
      state=PlaybackState {state=PAUSED(2), position=45000, speed=0.0}
      metadata: size=6, description=晴天, 周杰伦, 叶惠美
      package=tv.danmaku.bili
      state=PlaybackState {state=PLAYING(3), position=61821, speed=1.0}
      metadata: size=9, description=【三无xHanser】惊鹊, 列表循环(2/50), null
  `;
  const ss = IslandAdapter.parseSessions(sample);
  assert.equal(ss.length, 2);
  assert.equal(ss[0].pkg, 'tv.danmaku.bili');
  assert.equal(ss[0].playing, true);
  assert.equal(ss[0].title, '【三无xHanser】惊鹊');
  assert.equal(ss[0].artist, '列表循环(2/50)');
  assert.equal(ss[0].positionMs, 61821);
  assert.equal(ss[1].pkg, 'com.netease.cloudmusic');
  assert.equal(ss[1].playing, false);
  assert.equal(ss[1].artist, '周杰伦');
});

test('island: parseVolume 正确解析 STREAM_MUSIC 音量与上限', () => {
  const vol = IslandAdapter.parseVolume('[V] volume is 110 in range [0..160]');
  assert.deepEqual(vol, { volume: 110, volumeMax: 160 });
  assert.deepEqual(IslandAdapter.parseVolume(''), { volume: null, volumeMax: null });
});
