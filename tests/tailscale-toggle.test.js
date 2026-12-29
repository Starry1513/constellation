const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const TailscaleAdapter = require('../adapters/link/tailscale');

test('Tailscale toggle 支持通过 ADB 开关安卓设备，未连 ADB 时给出明确报错', async () => {
  const ts = new TailscaleAdapter();
  const adbCalls = [];
  const devices = [
    { id: 'pc', name: 'MSI 电脑', self: true, type: 'pc' },
    { id: 'x9', name: 'OPPO Find X9 Ultra', type: 'phone' },
    { id: 'pad', name: 'OnePlus Pad', type: 'pad' },
  ];
  const onlineState = { pc: true, x9: false, pad: true };
  let serial = '10.110.146.20:40181';

  ts.hub = {
    devices,
    device: (id) => devices.find((d) => d.id === id),
    get: (id, a, k) => (a === 'tailscale' && k === 'online' ? onlineState[id] : null),
    adapter: (name) => (name === 'adb' ? {
      serialFor: (id) => (id === 'x9' ? serial : null),
      adb: async (args) => { adbCalls.push(args); return { code: 0, out: 'ok' }; },
    } : null),
    poll: async () => {},
  };

  const msg1 = await ts.actions().toggle({ device: 'x9' });
  assert.equal(msg1, '已让 OPPO Find X9 Ultra 开启 Tailscale');
  assert.equal(adbCalls.length, 1);
  assert.match(adbCalls[0][3], /tailscale.*up|CONNECT_VPN/);

  const msg2 = await ts.actions().toggle({ device: 'x9', on: false });
  assert.equal(msg2, '已让 OPPO Find X9 Ultra 关闭 Tailscale');
  assert.match(adbCalls[1][3], /tailscale.*down|DISCONNECT_VPN/);

  serial = null;
  await assert.rejects(() => ts.actions().toggle({ device: 'x9', on: true }), /ADB 未连接/);
});

test('Tailscale toggle 支持通过局域网远程开关 Mac，附带 Cookie 兼容并触发缓存失效与延迟补查', async () => {
  const received = [];
  const receivedHeaders = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    receivedHeaders.push(req.headers);
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: '已开启本机 Tailscale' }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const ts = new TailscaleAdapter();
    ts.macAppBinary = true;
    ts.lastProbeAt = Date.now();
    ts.nextProbeAt = Date.now() + 60000;
    ts.toggleRefreshDelays = [25, 60];
    let polls = 0;
    let remoteOnline = false;
    const mac = { id: 'mac', name: 'MacBook Pro', type: 'pc', agent: true };
    ts.hub = {
      cfg: { http: { port }, beacon: { secret: 'sec' } },
      devices: [mac],
      device: (id) => (id === 'mac' ? mac : null),
      get: (id, a, k) => {
        if (id === 'mac' && a === 'reach' && k === 'host') return '127.0.0.1';
        if (id === 'mac' && a === 'tailscale' && k === 'online') return remoteOnline;
        return null;
      },
      poll: async () => {
        polls += 1;
        if (polls >= 2) remoteOnline = true;
      },
    };
    const msg = await ts.actions().toggle({ device: 'mac', on: true });
    assert.equal(msg, '已让 MacBook Pro 开启 Tailscale');
    assert.equal(ts.lastProbeAt, 0, '远程切换后必须立即失效 Mac 探测缓存');
    assert.equal(received[0].adapter, 'tailscale');
    assert.equal(received[0].action, 'toggle');
    assert.equal(received[0].args.on, true);
    assert.equal(receivedHeaders[0].authorization, 'Bearer sec');
    assert.equal(receivedHeaders[0].cookie, 'starry_key=sec');

    await new Promise((r) => setTimeout(r, 110));
    assert.equal(polls, 2, '在状态对齐（remoteOnline=true）后应自动停止后续补查');
  } finally {
    srv.close();
  }
});
