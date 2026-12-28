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

test('手机验证码自动共享到电脑与其他已配对设备剪贴板，且支持同 ID 短信更新', async () => {
  const sl = new StarlinkAdapter();
  const toasts = [];
  const relayed = [];
  const clipCalls = [];
  const x9 = { id: 'sl-x9', name: 'OPPO Find X9 Ultra', pair: 'paired' };
  const neo8 = { id: 'sl-neo8', name: '真我 Neo8', pair: 'paired' };
  const mac = { id: 'sl-mac', name: '群星·Mac', pair: 'paired' };

  const clip = {
    paused: false,
    cur: null,
    set(text, from, opts) {
      clipCalls.push({ text, from, opts });
      this.cur = { text, from };
      if (!this.paused && !(opts && opts.noRelay)) {
        sl.sendClip(text, opts && opts.skipStarlinkId ? opts.skipStarlinkId : null);
      }
      return true;
    },
  };

  sl.sl = {
    devices: new Map([[x9.id, x9], [neo8.id, neo8], [mac.id, mac]]),
    connected: () => true,
    supports: (_d, cap) => cap === 'kdeconnect.ping' || cap === 'kdeconnect.clipboard',
    send: (d, pkt) => { relayed.push({ to: d.id, pkt }); return true; },
  };
  sl.hubMap = { x9: x9.id, neo8: neo8.id, mac: mac.id };
  sl.hub = {
    adapter: (name) => (name === 'clip' ? clip : null),
    device: (id) => ({ x9: { id: 'x9', name: 'OPPO Find X9 Ultra' } }[id]),
    poll: async () => {},
  };
  sl.toast = (t, b) => toasts.push({ t, b });
  sl.push = () => {};

  // 1) 首条验证码短信：写入本机剪贴板，并经 kdeconnect.clipboard 共享给 neo8 与 mac（不回发 x9）
  sl.onNotif(x9, { id: 'sms-1', package: 'com.oplus.mms', appName: '信息', title: '10698800', text: '【群星】您的验证码为 849206，5分钟内有效', time: Date.now() });
  assert.equal(clipCalls.length, 1);
  assert.equal(clipCalls[0].text, '849206');
  assert.equal(clipCalls[0].opts.skipStarlinkId, x9.id);
  const clipPkts1 = relayed.filter((r) => r.pkt.type === 'kdeconnect.clipboard');
  assert.deepEqual(clipPkts1.map((r) => r.to), [neo8.id, mac.id]);
  assert.equal(clipPkts1[0].pkt.body.content, '849206');

  // 2) 同一个通知 ID 收到第二条新验证码短信（如短信会话原地更新，且被系统标 silent）→ 仍应触发提取与共享
  relayed.length = 0;
  sl.onNotif(x9, { id: 'sms-1', package: 'com.oplus.mms', appName: '信息', title: '10698800', text: '【群星】您的验证码为 314159，5分钟内有效', time: Date.now(), silent: true });
  assert.equal(clipCalls.length, 2);
  assert.equal(clipCalls[1].text, '314159');
  const clipPkts2 = relayed.filter((r) => r.pkt.type === 'kdeconnect.clipboard');
  assert.deepEqual(clipPkts2.map((r) => r.to), [neo8.id, mac.id]);
  assert.equal(clipPkts2[0].pkt.body.content, '314159');

  // 3) 手动点击「复制验证码」：即使和当前剪贴板相同，也能重新共享到全部在线设备
  relayed.length = 0;
  const msg = sl.actions().notifCopyOtp({ code: '314159' });
  assert.match(msg, /314159/);
  const clipPkts3 = relayed.filter((r) => r.pkt.type === 'kdeconnect.clipboard');
  assert.deepEqual(clipPkts3.map((r) => r.to), [x9.id, neo8.id, mac.id]);
});

test('maintainRoutes 跳过本机 self 设备不抛 ReferenceError', async () => {
  const sl = new StarlinkAdapter();
  sl.sl = { devices: new Map(), unicast: new Set(), connected: () => false };
  sl.hub = {
    cfg: { http: { port: 8787 } },
    devices: [{ id: 'mac', self: true }],
    adapter: () => null,
    get: () => null,
  };
  await sl.maintainRoutes();
});

