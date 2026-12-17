const test = require('node:test');
const assert = require('node:assert/strict');
const StarlinkAdapter = require('../adapters/link/starlink');

test('单设备通知开关：开启时同步到电脑及全部其他在线设备，关闭后彻底屏蔽', async () => {
  const sl = new StarlinkAdapter();
  const toasts = [];
  const relayed = [];
  const x9 = { id: 'sl-x9', name: 'OPPO Find X9 Ultra', pair: 'paired' };
  const neo8 = { id: 'sl-neo8', name: '真我 Neo8', pair: 'paired' };
  const mac = { id: 'sl-mac', name: '群星·Mac', pair: 'paired' };

  sl.sl = {
    devices: new Map([[x9.id, x9], [neo8.id, neo8], [mac.id, mac]]),
    connected: () => true,
    supports: (_d, cap) => cap === 'kdeconnect.ping',
    send: (d, pkt) => { relayed.push({ to: d.id, pkt }); return true; },
  };
  sl.hubMap = { x9: x9.id, phone: neo8.id, mac: mac.id };
  sl.hub = {
    device: (id) => ({ x9: { id: 'x9', name: 'OPPO Find X9 Ultra' } }[id]),
    poll: async () => {},
  };
  sl.toast = (t, b) => toasts.push({ t, b });
  sl.push = () => {};

  // 开启状态：x9 来通知 → 电脑弹 Toast + 同步给 neo8 和 mac，不回发给 x9
  sl.onNotif(x9, { id: 'n1', appName: '微信', title: '张三', text: '晚上吃啥', time: Date.now() });
  assert.equal(toasts.length, 1);
  assert.deepEqual(relayed.map((r) => r.to), [neo8.id, mac.id]);
  assert.match(relayed[0].pkt.body.message, /微信 — 张三：晚上吃啥/);

  // 关闭 x9 通知同步
  await sl.actions().setNotifSync({ device: 'x9', on: false });
  assert.equal(sl.notifSyncEnabled('x9'), false);

  toasts.length = 0;
  relayed.length = 0;
  sl.onNotif(x9, { id: 'n2', appName: '微信', title: '李四', text: '别同步', time: Date.now() });
  assert.equal(toasts.length, 0);
  assert.equal(relayed.length, 0);
});
