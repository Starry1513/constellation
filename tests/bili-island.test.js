const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const biliLink = require('../lib/bili-link');
const IslandAdapter = require('../adapters/plugin/island');
const ClipAdapter = require('../adapters/service/clip');

describe('复制 B站链接弹出手机灵动岛', () => {
  it('parseBiliClip 识别 BV 视频、av 号、b23.tv 短链、直播间、番剧与纯 BV 号', () => {
    const v = biliLink.parseBiliClip('看看这个 https://www.bilibili.com/video/BV1GJ411x7h7/?t=42');
    assert.equal(v.kind, 'video');
    assert.equal(v.bvid, 'BV1GJ411x7h7');
    assert.equal(v.deepUrl, 'bilibili://video/BV1GJ411x7h7');
    assert.equal(v.pkg, 'tv.danmaku.bili');

    const s = biliLink.parseBiliClip('【超好看的视频】 https://b23.tv/abc1234');
    assert.equal(s.kind, 'short');
    assert.equal(s.title, '超好看的视频');
    assert.equal(s.url, 'https://b23.tv/abc1234');

    const live = biliLink.parseBiliClip('https://live.bilibili.com/21452505');
    assert.equal(live.kind, 'live');
    assert.equal(live.deepUrl, 'bilibili://live/21452505');

    const bare = biliLink.parseBiliClip('BV1V5yJz6E5C');
    assert.equal(bare.kind, 'video');
    assert.equal(bare.deepUrl, 'bilibili://video/BV1V5yJz6E5C');

    assert.equal(biliLink.parseBiliClip('https://example.com/hello'), null);
    assert.equal(biliLink.parseBiliClip('普通中文文字'), null);
  });

  it('resolveBiliClip 能展开 b23.tv 短链并补全视频标题与 UP 主', async () => {
    const fakeFetch = async (url) => {
      if (url.startsWith('https://b23.tv/')) {
        return {
          status: 302,
          headers: new Map([['location', 'https://www.bilibili.com/video/BV1GJ411x7h7?share_source=copy_web']])
        };
      }
      if (url.includes('api.bilibili.com/x/web-interface/view')) {
        return {
          status: 200,
          json: async () => ({ code: 0, data: { bvid: 'BV1GJ411x7h7', title: '官方 MV', owner: { name: '测试UP主' } } })
        };
      }
      throw new Error('unexpected url ' + url);
    };

    const res = await biliLink.resolveBiliClip('https://b23.tv/short123', { fetchImpl: fakeFetch });
    assert.equal(res.bvid, 'BV1GJ411x7h7');
    assert.equal(res.deepUrl, 'bilibili://video/BV1GJ411x7h7');
    assert.equal(res.title, '官方 MV');
    assert.equal(res.author, '测试UP主');
    assert.ok(res.sub.includes('测试UP主'));
  });

  it('ClipAdapter.set 收到 B站链接时自动调用 island.onClipboard 并弹出手机灵动岛', async () => {
    const calls = [];
    const adbStub = {
      serial: { neo8: 'SERIAL_NEO8' },
      adb: async (args) => {
        calls.push(args);
        const cmd = String(args[args.length - 1] || '');
        if (cmd.includes('pm path com.starry.island')) return { code: 0, out: 'package:/data/app/com.starry.island/base.apk' };
        if (cmd.includes('am start-foreground-service')) return { code: 0, out: 'Starting service: Intent { cmp=com.starry.island/.IslandService }' };
        return { code: 0, out: 'ok' };
      }
    };

    const island = new IslandAdapter();
    const clip = new ClipAdapter();
    clip.notify = false;
    const hub = {
      cfg: { devices: [{ id: 'neo8', name: '真我 Neo8', type: 'phone' }] },
      devices: [{ id: 'neo8', name: '真我 Neo8', type: 'phone' }],
      adapter: name => (name === 'adb' ? adbStub : name === 'island' ? island : null),
      poll: async () => {}
    };
    await island.init(hub);
    clip.hub = hub;
    // 离线单测：拦截 onClipboard 的 fetchImpl 避免外部网络延迟
    const origOnClip = island.onClipboard.bind(island);
    let doneP = null;
    island.onClipboard = (text, from) => {
      doneP = origOnClip(text, from, {
        fetchImpl: async () => ({ status: 200, json: async () => ({ code: 0, data: { bvid: 'BV1GJ411x7h7', title: '实测视频', owner: { name: '群星UP' } } }) })
      });
      return doneP;
    };

    // 模拟电脑复制一个带标题的 B站链接
    const ok = clip.set('【实测视频】 https://www.bilibili.com/video/BV1GJ411x7h7', 'pc');
    assert.equal(ok, true);
    assert.ok(doneP, '应触发 island.onClipboard');
    await doneP;

    assert.ok(island.clipLink, 'island.clipLink 应已更新');
    assert.equal(island.clipLink.bvid, 'BV1GJ411x7h7');
    assert.equal(island.clipLink.author, '群星UP');
    const fgsCall = calls.find(a => String(a[a.length - 1] || '').includes('com.starry.island/.IslandService'));
    assert.ok(fgsCall, '应已触发 com.starry.island/.IslandService 弹出原生灵动岛');
  });

  it('已打包手机端灵动岛组件 APK 且 ui/index.html 包含 #clip-island 胶囊', () => {
    const apk = path.join(__dirname, '..', 'lib', 'android', 'starry_island.apk');
    assert.ok(fs.existsSync(apk), 'starry_island.apk 应已编译就绪');
    const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
    assert.ok(html.includes('id="clip-island"'), 'ui/index.html 应包含 #clip-island 跳转胶囊');
    assert.ok(html.includes('islOpenClipLink'), 'ui/index.html 应包含 B站灵动岛点击跳转函数');
  });
});
