const test = require('node:test');
const assert = require('node:assert/strict');
const StarlinkAdapter = require('../adapters/link/starlink');

test('starlink.bleReport 记录蓝牙状态并把解密出的 IP 加入 unicast 立即拨号', async () => {
  const sl = new StarlinkAdapter();
  sl.me = { deviceId: 'mac1', name: 'Mac' };
  sl.hub = { cfg: { port: 8787 }, state: {} };
  const dialed = [];
  sl.staticUnicast = new Set();
  sl.sl = {
    tcpPort: 1716,
    devices: new Map(),
    unicast: new Set(),
    connected: () => false,
    connectTo: async (ip, port) => { dialed.push({ ip, port }); return true; }
  };
  sl.push = () => {};
  sl.onlineSync = () => {};

  const r = await sl.actions().bleReport({
    state: 'poweredOn',
    scanning: true,
    peers: [{ ip: '10.10.149.55', port: 1716, tag: 'a1b2', at: 1000 }]
  });

  assert.equal(r.ok, true);
  assert.equal(r.state, 'poweredOn');
  assert.equal(r.count, 1);
  assert.equal(sl.sl.unicast.has('10.10.149.55'), true);
  assert.deepEqual(dialed, [{ ip: '10.10.149.55', port: 1716 }]);
  const n = sl.note();
  assert.equal(n.ble.state, 'poweredOn');
  assert.equal(n.ble.scanning, true);
  assert.equal(n.ble.peers.length, 1);
});
