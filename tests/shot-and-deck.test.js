const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ClipAdapter = require('../adapters/service/clip');
const DeckAdapter = require('../adapters/plugin/deck');

describe('手机截图自动进剪贴板 + Stream Deck 快捷面板 Mod', () => {
  it('ClipAdapter.parseLatestShot 正确解析截图并过滤临时/过小文件', () => {
    const ok = ClipAdapter.parseLatestShot('1798116242|1124179|/sdcard/Pictures/Screenshots/Screenshot_2026.jpg\n');
    assert.deepEqual(ok, {
      mtime: 1798116242,
      size: 1124179,
      path: '/sdcard/Pictures/Screenshots/Screenshot_2026.jpg',
      name: 'Screenshot_2026.jpg',
    });
    assert.equal(ClipAdapter.parseLatestShot('1798116242|100|/sdcard/Pictures/Screenshots/tiny.png'), null);
    assert.equal(ClipAdapter.parseLatestShot('1798116242|50000|/sdcard/Pictures/Screenshots/.pending-123.jpg'), null);
    assert.equal(ClipAdapter.parseLatestShot('1798116242|50000|/sdcard/Pictures/Screenshots/note.txt'), null);
  });

  it('ClipAdapter.syncDeviceShot 首轮仅记录基线，检测到新截图自动拉取并写入电脑图片剪贴板', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-shot-'));
    try {
      let currentOut = '1000|50000|/sdcard/Pictures/Screenshots/old.png';
      const written = [];
      const toasts = [];
      const adbStub = {
        serialFor: () => 'SERIAL_NEO8',
        adb: async (args) => {
          if (args[2] === 'shell') return { code: 0, out: currentOut };
          if (args[2] === 'pull') {
            fs.writeFileSync(args[4], Buffer.from('FAKE_PNG_DATA'));
            return { code: 0, out: '1 file pulled' };
          }
          return { code: 0, out: '' };
        },
      };
      const clip = new ClipAdapter();
      clip.hub = { root: tmpRoot, adapter: n => (n === 'adb' ? adbStub : null), poll: async () => {} };
      clip.setPcImage = async (p) => { written.push(p); return true; };
      clip.pcToast = (t, b) => toasts.push({ t, b });

      const dev = { id: 'neo8', name: '真我 Neo8', adb: {} };
      // 首轮：只记录旧图基线，不污染剪贴板
      const r1 = await clip.syncDeviceShot(dev);
      assert.equal(r1, null);
      assert.equal(written.length, 0);

      // 第二轮：手机出现新截图
      currentOut = '2000|98304|/sdcard/Pictures/Screenshots/new_shot.jpg';
      const r2 = await clip.syncDeviceShot(dev);
      assert.ok(r2);
      assert.equal(r2.name, 'new_shot.jpg');
      assert.equal(written.length, 1);
      assert.ok(written[0].endsWith('neo8_new_shot.jpg'));
      assert.equal(toasts.length, 1);
      assert.ok(toasts[0].t.includes('截图已进剪贴板'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('DeckAdapter 支持默认布局、保存自定义按键与恢复默认', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-deck-'));
    try {
      const deck = new DeckAdapter();
      await deck.init({ root: tmpRoot });
      assert.ok(deck.config.tiles.length >= 10);

      const saved = deck.save({
        cols: 3,
        device: 'neo8',
        tiles: [{ label: '测试按钮', sub: '说明', icon: 'play', color: '#FB7299', cap: 'media.control', args: { cmd: 'play_pause' } }],
      });
      assert.equal(saved.cols, 3);
      assert.equal(saved.device, 'neo8');
      assert.equal(saved.tiles.length, 1);

      // 重新加载验证持久化
      const deck2 = new DeckAdapter();
      await deck2.init({ root: tmpRoot });
      assert.equal(deck2.config.tiles.length, 1);
      assert.equal(deck2.config.tiles[0].label, '测试按钮');

      // 恢复默认
      const rst = deck2.reset();
      assert.equal(rst.tiles.length, DeckAdapter.DEFAULT_TILES.length);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ui/deck.html 内嵌脚本语法合法且通过 /v1/ 统一总线工作', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'deck.html'), 'utf8');
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m && m[1], 'deck.html 应包含内嵌脚本');
    assert.doesNotThrow(() => new Function(m[1]), 'deck.html 脚本语法应合法');
    assert.ok(html.includes('/v1/devices'), '应通过 /v1/devices 拉取设备');
    assert.ok(html.includes('/v1/events'), '应通过 /v1/events 订阅实时事件');
    assert.ok(html.includes('/invoke'), '应通过 /v1/devices/:id/invoke 调用设备能力');
  });
});
