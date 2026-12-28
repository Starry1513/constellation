const test = require('node:test');
const assert = require('node:assert/strict');
const HandoffAdapter = require('../adapters/plugin/handoff');
const IslandAdapter = require('../adapters/plugin/island');

test('HandoffAdapter.appendTimestamp 正确为 B站 / YouTube 注入精确秒数', () => {
  assert.equal(
    HandoffAdapter.appendTimestamp('https://www.bilibili.com/video/BV1V5yJz6E5C/', 125),
    'https://www.bilibili.com/video/BV1V5yJz6E5C/?t=125'
  );
  assert.equal(
    HandoffAdapter.appendTimestamp('https://www.youtube.com/watch?v=dQw4w9WgXcQ', 83),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=83s'
  );
  assert.equal(
    HandoffAdapter.appendTimestamp('https://youtu.be/dQw4w9WgXcQ', 42),
    'https://youtu.be/dQw4w9WgXcQ?t=42'
  );
  assert.equal(HandoffAdapter.appendTimestamp('https://example.com/page', 50), 'https://example.com/page');
  assert.equal(HandoffAdapter.formatTime(52), '00:52');
  assert.equal(HandoffAdapter.formatTime(3665), '1:01:05');
});

test('HandoffAdapter.matchBiliResult 严格匹配标题并忽略无关搜索结果', () => {
  const list = [
    { bvid: 'BV1WRONG00001', title: '完全不相关的视频标题' },
    { bvid: 'BV1RIGHT00002', title: '<em>用老外说中文的思路</em>反其道而行之就会说英语了' },
  ];
  const hit = HandoffAdapter.matchBiliResult('用老外说中文的思路反其道而行之就会说英语了', list);
  assert.equal(hit && hit.bvid, 'BV1RIGHT00002');
  assert.equal(HandoffAdapter.matchBiliResult('完全不存在的标题ABCDEFG', list), null);
});

test('HandoffAdapter.extractUrlFromNodes 优先提取手机浏览器地址栏 URL', () => {
  const nodes = [
    { id: 'title', text: 'GitHub' },
    { id: 'com.android.chrome:id/url_bar', text: 'github.com/thtbee/nectarlink' },
  ];
  assert.equal(HandoffAdapter.extractUrlFromNodes(nodes), 'https://github.com/thtbee/nectarlink');
});

test('IslandAdapter.parseForegroundPkg 与 control 支持 Handoff 与单应用独立窗口', async () => {
  const fg = IslandAdapter.parseForegroundPkg(
    '  mCurrentFocus=Window{3453a5d u0 NotificationShade}\n  mFocusedApp=ActivityRecord{199408503 u0 com.xingin.xhs/.index.v2.IndexActivityV2 t9520}'
  );
  assert.equal(fg, 'com.xingin.xhs');

  const island = new IslandAdapter();
  let mirrored = null;
  let handoffCalled = null;
  const mockAdb = {
    serial: { neo8: '10.10.132.255:5555' },
    adb: async () => ({
      code: 0,
      out: '@@VOL@@\nvolume is 80 in range [0..160]\n@@FG@@\n  mFocusedApp=ActivityRecord{1 u0 com.xingin.xhs/.Main t1}',
    }),
    actions: () => ({
      mirrorApp: async (args) => { mirrored = args; return `已为 ${args.name} 打开独立窗口`; },
    }),
  };
  const mockHandoff = {
    currentPcTab: async () => ({ url: 'https://www.bilibili.com/video/BV1V5yJz6E5C?t=30', title: 'B站实测', positionSec: 30, positionText: '00:30' }),
    toPhone: async (args) => { handoffCalled = { dir: 'to_phone', args }; return { ok: true, message: '已在设备上打开（00:30）' }; },
    toPc: async (args) => { handoffCalled = { dir: 'to_pc', args }; return { ok: true, message: '已在电脑打开' }; },
  };
  island.hub = {
    cfg: { devices: [{ id: 'neo8', name: '真我 Neo8' }] },
    adapter: (name) => (name === 'adb' ? mockAdb : name === 'handoff' ? mockHandoff : null),
  };

  const snap = await island.snapshot(true);
  assert.equal(snap.active, null);
  assert.equal(snap.primaryDevice.fgPkg, 'com.xingin.xhs');
  assert.equal(snap.primaryDevice.fgAppName, '小红书');
  assert.equal(snap.handoff.pcTab.positionText, '00:30');

  const rMirror = await island.control({ device: 'neo8', cmd: 'mirror_app' });
  assert.deepEqual(mirrored, { device: 'neo8', pkg: 'com.xingin.xhs', name: '小红书' });
  assert.match(rMirror.toast, /小红书/);

  const rToPhone = await island.control({ device: 'neo8', cmd: 'handoff_to_phone' });
  assert.equal(handoffCalled.dir, 'to_phone');
  assert.match(rToPhone.toast, /00:30/);

  const rToPc = await island.control({ device: 'neo8', cmd: 'handoff_to_pc' });
  assert.equal(handoffCalled.dir, 'to_pc');
  assert.match(rToPc.toast, /已在电脑打开/);
});
