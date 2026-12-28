const test = require('node:test');
const assert = require('node:assert/strict');
const StarlinkAdapter = require('../adapters/link/starlink');

test('发现新的未配对可连接星链设备时发一次通知，不重复骚扰', () => {
  const slAdapter = new StarlinkAdapter();
  slAdapter.hub = { cfg: { port: 8787 }, state: {} };
  const toasts = [];
  slAdapter.toast = (title, body, url) => toasts.push({ title, body, url });

  const devMap = new Map([
    ['win1', { id: 'win1', name: '群星·MSI', pair: 'none', via: 'lan', address: '10.110.146.119', link: { closed: false } }],
    ['phone1', { id: 'phone1', name: 'OPPO', pair: 'paired', via: 'lan', address: '10.110.146.20', link: { closed: false } }],
    ['offline1', { id: 'offline1', name: 'Pad', pair: 'none', via: 'lan', address: '10.110.146.30', link: null }]
  ]);
  slAdapter.sl = {
    devices: devMap,
    connected: d => !!(d && d.link && !d.link.closed)
  };

  slAdapter.checkNewConnectable();
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /发现新的可连接设备：群星·MSI/);
  assert.match(toasts[0].body, /同局域网.*10\.110\.146\.119/);
  assert.equal(toasts[0].url, 'http://127.0.0.1:8787/#starlink');

  // 再次触发 changed 不应重复通知
  slAdapter.checkNewConnectable();
  assert.equal(toasts.length, 1);
});

test('收到微信私信通知时正常同步到电脑并分类展示，不附带桌面回复动作', () => {
  const slAdapter = new StarlinkAdapter();
  slAdapter.hub = { cfg: { port: 8787 }, state: {} };
  slAdapter.push = () => {};
  const toasts = [];
  slAdapter.toast = (title, body, url, opts) => toasts.push({ title, body, url, opts });

  slAdapter.onNotif(
    { id: 'x9sl', name: 'OPPO Find X9 Ultra' },
    {
      id: 'wx-1',
      appName: '微信',
      package: 'com.tencent.mm',
      title: '张三',
      text: '在吗',
      time: Date.now(),
      requestReplyId: 'rid-123'
    }
  );

  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /OPPO Find X9 Ultra.*微信/);
  assert.equal(toasts[0].opts, undefined);
  assert.equal(slAdapter.actions().notifReply, undefined);
});
