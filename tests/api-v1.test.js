const test = require('node:test');
const assert = require('node:assert/strict');
const apiV1 = require('../lib/api-v1');

test('api-v1: normalizeDevice 统一合并 starlink / adb / tailscale / reach 路由与能力', () => {
  const d = apiV1.normalizeDevice({
    id: 'neo8',
    name: '真我 Neo8',
    starlink: { online: true, via: 'lan', viaLabel: '同局域网', address: '10.98.34.71' },
    adb: { state: 'connected', via: 'usb', usb: '3B161F00WM100000', wifi: '10.98.34.71:5555', battery: 34, charging: true, screen: 'on', app: 'tv.danmaku.bili' },
    tailscale: { online: true, ip: '100.72.74.86', os: 'android', path: 'direct' },
    reach: { online: true, via: 'lan', host: '10.98.34.71', ms: 5, channels: [{ via: 'usb', ok: false }, { via: 'lan', ok: true }] },
  });
  assert.equal(d.id, 'neo8');
  assert.equal(d.online, true);
  assert.equal(d.routes.usb.ok, true);
  assert.equal(d.routes.lan.ok, true);
  assert.equal(d.routes.wadb.ok, true);
  assert.equal(d.routes.tailscale.ok, true);
  assert.equal(d.bestRoute.via, 'lan');
  assert.equal(d.bestRoute.latencyMs, 5);
  assert.deepEqual(d.battery, { level: 34, charging: true });
  assert.ok(d.capabilities.includes('media.control'));
  assert.ok(d.capabilities.includes('clip.set'));
  assert.ok(d.capabilities.includes('screen.capture'));
});

test('api-v1: EventBus 按 topic 过滤并正确触发增量事件', () => {
  const bus = new apiV1.EventBus();
  const got = [];
  let onClose = null;
  const fakeRes = {
    writeHead() {},
    write(chunk) { got.push(String(chunk)); },
    on(ev, fn) { if (ev === 'close') onClose = fn; },
  };
  bus.subscribe(fakeRes, ['media', 'device']);
  assert.ok(got[0].includes('event: ready'));

  bus.onState({
    devices: { neo8: { id: 'neo8', name: 'Neo8', adb: { state: 'connected', app: 'a.app', media: null } } },
    adapters: {},
  });
  bus.onState({
    devices: { neo8: { id: 'neo8', name: 'Neo8', adb: { state: 'connected', app: 'tv.danmaku.bili', media: { title: '惊鹊' } } } },
    adapters: { clip: { note: { lastText: 'should-be-filtered' } } },
  });
  if (onClose) onClose();

  const joined = got.join('');
  assert.ok(joined.includes('event: device.app_changed'));
  assert.ok(joined.includes('event: media.changed'));
  assert.ok(!joined.includes('event: clip.changed'));
});

test('api-v1: invokeCapability 正确路由标准能力与 raw 透传', async () => {
  const calls = [];
  const mockHub = {
    state: { devices: { neo8: { id: 'neo8' } } },
    adapter: () => ({ cur: { text: 'abc', at: 123 } }),
    action: async (ad, act, args) => { calls.push({ ad, act, args }); return { ok: true }; },
  };
  const clip = await apiV1.invokeCapability(mockHub, 'neo8', 'clip.get', {});
  assert.equal(clip.text, 'abc');

  await apiV1.invokeCapability(mockHub, 'neo8', 'media.control', { cmd: 'play_pause' });
  await apiV1.invokeCapability(mockHub, 'neo8', 'raw:starlink.ring', {});
  assert.equal(calls[0].ad, 'island');
  assert.equal(calls[0].act, 'control');
  assert.equal(calls[0].args.device, 'neo8');
  assert.equal(calls[1].ad, 'starlink');
  assert.equal(calls[1].act, 'ring');
});
