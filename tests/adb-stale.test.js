// adb devices 里显示 device、但命令全部超时（半开连接）时：不能再报「已连接」，连续两次就断开让它重连
const test = require('node:test');
const assert = require('node:assert');
const AdbAdapter = require('../adapters/link/adb');

function make(shellTimesOut) {
  const a = new AdbAdapter();
  const calls = [];
  a.hub = { devices: [{ id: 'pad', adb: { lan: 'auto', auto: false } }], routes: () => [{ via: 'lan', host: '192.168.0.93', label: '内网' }], adapter: () => ({}), hint: () => {} };
  a.w = { tick: async () => {}, status: () => ({}) };
  a.apps = { status: () => ({}) };
  a.adb = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'devices') return { code: 0, out: 'List of devices attached\n192.168.0.93:40001 device product:x\n' };
    if (args[0] === 'mdns') return { code: 0, out: '' };
    if (args.includes('shell')) return shellTimesOut ? { code: -1, out: '', timeout: true } : { code: 0, out: '  level: 80\n  status: 2\nmWakefulness=Awake\n@@MS@@' };
    return { code: 0, out: '' };
  };
  return { a, calls };
}

test('连接正常：已连接，带电量', async () => {
  const { a } = make(false);
  const r = await a.probe();
  assert.strictEqual(r.pad.state, 'connected');
  assert.strictEqual(r.pad.battery, 80);
  assert.strictEqual(a.serialFor('pad'), '192.168.0.93:40001');
});

test('半开连接：标成 stale、不交出 serial，第二次断开重连', async () => {
  const { a, calls } = make(true);
  const r1 = await a.probe();
  assert.strictEqual(r1.pad.state, 'stale');
  assert.strictEqual(a.serialFor('pad'), null);
  assert.ok(!calls.some((c) => c.startsWith('disconnect')));
  await a.probe();
  assert.ok(calls.includes('disconnect 192.168.0.93:40001'));
});

test('adb_shell 遇到超时会报错，不再返回空字符串', async () => {
  const { a } = make(true);
  a.serial.pad = '192.168.0.93:40001';
  a.need = () => '192.168.0.93:40001';
  await assert.rejects(a.actions().shell({ device: 'pad', cmd: 'echo hi' }), /超时/);
});
