const test = require('node:test');
const assert = require('node:assert/strict');
const ClipAdapter = require('../adapters/service/clip');
const StarlinkAdapter = require('../adapters/link/starlink');

function makeHarness() {
  const clip = new ClipAdapter();
  const slAdapter = new StarlinkAdapter();
  const pcWrites = [];
  const agentWrites = [];
  const sentPackets = [];

  clip.setPc = async (text) => { pcWrites.push(text); };
  clip.send = (id, line) => { agentWrites.push({ id, line }); return true; };
  clip.agents.set('mac', { res: {}, ip: '192.168.0.50', since: 0, at: 0 });

  const x9 = { id: 'sl-x9', name: '群星·OPPO Find X9 Ultra', pair: 'paired' };
  const neo8 = { id: 'sl-neo8', name: '群星·真我Neo8', pair: 'paired' };
  const pad = { id: 'sl-pad', name: '群星·OnePlus Pad 2 Pro', pair: 'paired' };
  const offline = { id: 'sl-gt5', name: '群星·realme GT5 Pro', pair: 'paired' };

  const onlineIds = new Set([x9.id, neo8.id, pad.id]);
  const devices = new Map([
    [x9.id, x9],
    [neo8.id, neo8],
    [pad.id, pad],
    [offline.id, offline],
  ]);

  slAdapter.sl = {
    devices,
    connected: (d) => onlineIds.has(d.id),
    supports: (_d, cap) => cap === 'kdeconnect.clipboard',
    send: (d, pkt) => { sentPackets.push({ to: d.id, pkt }); return true; },
  };
  slAdapter.hubMap = { x9: x9.id, phone: neo8.id, pad: pad.id };
  slAdapter.toast = () => {};
  slAdapter.push = () => {};

  const hub = {
    adapter: (name) => (name === 'clip' ? clip : name === 'starlink' ? slAdapter : null),
    poll: async () => {},
  };
  clip.hub = hub;
  slAdapter.hub = hub;
  slAdapter.hookClip();

  return { clip, slAdapter, x9, neo8, pad, pcWrites, agentWrites, sentPackets };
}

test('x9 复制后中台自动转发给 neo8、pad、PC 和 Mac，且不回发给 x9', async () => {
  const { clip, slAdapter, x9, neo8, pad, pcWrites, agentWrites, sentPackets } = makeHarness();

  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'hello-from-x9' } });

  assert.deepEqual(pcWrites, ['hello-from-x9']);
  assert.equal(agentWrites.length, 1);
  assert.equal(agentWrites[0].id, 'mac');
  assert.deepEqual(
    sentPackets.map((x) => x.to),
    [neo8.id, pad.id],
  );
  assert.equal(sentPackets[0].pkt.type, 'kdeconnect.clipboard');
  assert.equal(sentPackets[0].pkt.body.content, 'hello-from-x9');
  assert.equal(clip.cur.from, 'x9');

  // PC 轮询读回刚写入的同一段内容：不应重复转发
  const changed = clip.set('hello-from-x9', 'pc');
  assert.equal(changed, false);
  assert.equal(sentPackets.length, 2);
});

test('neo8 回复新剪贴板后转发给 x9 和 pad，且支持来回切换', async () => {
  const { slAdapter, x9, neo8, pad, sentPackets } = makeHarness();

  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'msg-1' } });
  sentPackets.length = 0;

  await slAdapter.onPacket(neo8, { type: 'kdeconnect.clipboard', body: { content: 'msg-2' } });
  assert.deepEqual(sentPackets.map((x) => x.to), [x9.id, pad.id]);
  assert.equal(sentPackets[0].pkt.body.content, 'msg-2');
  sentPackets.length = 0;

  // x9 再次复制 msg-1：仍能正常转发给 neo8 和 pad
  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'msg-1' } });
  assert.deepEqual(sentPackets.map((x) => x.to), [neo8.id, pad.id]);
  assert.equal(sentPackets[0].pkt.body.content, 'msg-1');
});

test('共享剪贴板暂停时不中继转发，reuse 可重新分发给全部在线星链设备', async () => {
  const { clip, slAdapter, x9, neo8, pad, sentPackets } = makeHarness();

  clip.paused = true;
  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'paused-text' } });
  assert.equal(sentPackets.length, 0);

  clip.paused = false;
  await clip.actions().reuse({ index: 0 });
  assert.deepEqual(sentPackets.map((x) => x.to), [x9.id, neo8.id, pad.id]);
  assert.equal(sentPackets[0].pkt.body.content, 'paused-text');
});

test('点对点 SHARE 发文字给电脑只写 PC 剪贴板，不广播给其它星链设备', async () => {
  const { slAdapter, x9, pcWrites, sentPackets } = makeHarness();

  await slAdapter.onPacket(x9, { type: 'kdeconnect.share.request', body: { text: 'only-for-pc' } });
  assert.deepEqual(pcWrites, ['only-for-pc']);
  assert.equal(sentPackets.length, 0);
});

test('剪贴板同步通知开关：开启时弹通知并同步给代理，关闭后不弹通知', async () => {
  const { clip, slAdapter, x9, agentWrites } = makeHarness();
  const toasts = [];
  slAdapter.toast = (title, body) => toasts.push({ title, body });

  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'notify-on-text' } });
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].title, /剪贴板 ←/);

  await clip.actions().notify({ on: false });
  assert.equal(clip.notify, false);
  assert.ok(agentWrites.some((w) => w.line === 'clipnotify 0'));

  toasts.length = 0;
  await slAdapter.onPacket(x9, { type: 'kdeconnect.clipboard', body: { content: 'notify-off-text' } });
  assert.equal(toasts.length, 0);
});
