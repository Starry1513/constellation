const test = require('node:test');
const assert = require('node:assert');
const AdbAdapter = require('../adapters/link/adb');
const usbCh = require('../channels/usb');
const wadbCh = require('../channels/wadb');
const { classifyAddr, VIA_LABEL } = require('../lib/starlink/core');
const phoneClipd = require('../lib/phone-clipd');
const StarlinkAdapter = require('../adapters/link/starlink');

test('ADB 同时识别有线 USB 与无线局域网 :5555 双路，优先走有线并暴露双路 serial', async () => {
  const a = new AdbAdapter();
  a.hub = {
    devices: [{ id: 'x9', name: 'X9', adb: { serial: '3B164B00A7C00000', lan: 'auto', tailscale: ':5555', auto: false } }],
    routes: () => [{ via: 'lan', host: '192.168.110.24', label: '同局域网' }],
    adapter: () => ({}),
    hint: () => {}
  };
  a.w = { tick: async () => {}, status: () => ({}) };
  a.apps = { status: () => ({}) };
  a.adb = async (args) => {
    if (args[0] === 'devices') {
      return {
        code: 0,
        out: [
          'List of devices attached',
          '3B164B00A7C00000       device usb:2097152X product:PMA110 model:PMA110',
          '192.168.110.24:5555    device product:PMA110 model:PMA110'
        ].join('\n')
      };
    }
    if (args[0] === 'mdns') return { code: 0, out: '' };
    if (args.includes('shell') && args.some(x => x.includes('wlan0'))) return { code: 0, out: 'inet 192.168.110.24/24' };
    if (args.includes('shell')) return { code: 0, out: '  level: 91\n  status: 2\nmWakefulness=Awake\n@@MS@@' };
    return { code: 0, out: '' };
  };

  const r = await a.probe();
  assert.strictEqual(r.x9.state, 'connected');
  assert.strictEqual(r.x9.via, 'usb');
  assert.strictEqual(r.x9.viaLabel, '有线 ADB');
  assert.strictEqual(r.x9.usb, '3B164B00A7C00000');
  assert.strictEqual(r.x9.wifi, '192.168.110.24:5555');
  assert.strictEqual(r.x9.wifiVia, 'lan');
  assert.strictEqual(a.usbFor('x9'), '3B164B00A7C00000');
  assert.strictEqual(a.wifiFor('x9'), '192.168.110.24:5555');

  const ctx = { hub: { adapter: (k) => (k === 'adb' ? a : null), get: () => null } };
  const u = await usbCh.probe({}, { id: 'x9' }, ctx);
  assert.strictEqual(u.ok, true);
  assert.strictEqual(u.serial, '3B164B00A7C00000');
  const w = await wadbCh.probe({}, { id: 'x9' }, ctx);
  assert.strictEqual(w.ok, true);
  assert.strictEqual(w.serial, '192.168.110.24:5555');
  assert.strictEqual(w.label, '无线 ADB（局域网）');
});

test('StarLink 地址与途径分类覆盖四条路', () => {
  assert.strictEqual(classifyAddr('127.0.0.1', { via: 'usb' }), 'usb');
  assert.strictEqual(classifyAddr('127.0.0.1', { via: 'wadb' }), 'wadb');
  assert.strictEqual(classifyAddr('192.168.110.24'), 'lan');
  assert.strictEqual(classifyAddr('100.65.130.50'), 'tailscale');
  assert.strictEqual(VIA_LABEL.usb, '有线 ADB');
  assert.strictEqual(VIA_LABEL.wadb, '无线 ADB');
  assert.strictEqual(VIA_LABEL.lan, '同局域网');
  assert.strictEqual(VIA_LABEL.tailscale, 'Tailscale 内网穿透');
});

test('phone-clipd 自动检测未运行并部署启动，已运行且版本一致则跳过重复启动', async () => {
  const cmds = [];
  let running = false;
  const fakeAdb = {
    adb: async (args) => {
      const cmd = args.join(' ');
      cmds.push(cmd);
      if (cmd.includes('base64 -d')) { running = true; return { code: 0, out: 'STARTED:4321\n' }; }
      return {
        code: 0,
        out: (running ? `RUNNING:4321:${phoneClipd.SCRIPT_VER}\n` : 'STOPPED::\n') + 'package:/data/app/com.starry.link/base.apk\n'
      };
    }
  };
  const r1 = await phoneClipd.ensureDevice(fakeAdb, '3B164B00A7C00000');
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.status, 'started');
  assert.strictEqual(r1.pid, 4321);
  const r2 = await phoneClipd.ensureDevice(fakeAdb, '3B164B00A7C00000');
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.status, 'running');
  assert.strictEqual(cmds.filter(c => c.includes('base64 -d')).length, 1);
});

test('starlink.peerDirectory 汇总各设备最新局域网与 Tailscale 地址供 P2P 互连', () => {
  const sl = new StarlinkAdapter();
  sl.hub = {
    get: (id, a, k) => {
      if (id === 'x9' && a === 'reach' && k === 'host') return '192.168.110.24';
      if (id === 'x9' && a === 'tailscale' && k === 'ip') return '100.65.130.50';
      if (id === 'pad' && a === 'reach' && k === 'host') return '192.168.110.7';
      return null;
    }
  };
  sl.hubMap = { x9: 'id-x9', pad: 'id-pad' };
  sl.sl = {
    devices: new Map([
      ['id-x9', { id: 'id-x9', name: 'X9', address: '192.168.110.24' }],
      ['id-pad', { id: 'id-pad', name: 'Pad', address: '192.168.110.7' }]
    ]),
    trust: { get: () => ({ addrs: ['192.168.0.25'], tcpPort: 1716 }) }
  };
  const dir = sl.peerDirectory();
  assert.strictEqual(dir.peers.length, 2);
  assert.ok(dir.allIps.includes('192.168.110.24'));
  assert.ok(dir.allIps.includes('100.65.130.50'));
  assert.ok(dir.allIps.includes('192.168.110.7'));
});

test('Wadb.resolveAddr 与 AdbAdapter.wadbLink 支持仅填端口并一键通过无线 ADB 隧道建立群星 Link', async () => {
  const { Wadb } = require('../lib/wadb');
  const a = new AdbAdapter();
  let connectedVia = null;
  const dev = { id: 'neo8', name: '真我 Neo8', adb: { serial: '3B161F00WM100000', lan: 'auto', tailscale: ':5555' } };
  a.hub = {
    root: require('os').tmpdir(),
    devices: [dev],
    device: (id) => (id === 'neo8' ? dev : null),
    routes: () => [{ via: 'lan', host: '10.10.132.255', label: '同局域网' }],
    adapter: (name) => name === 'starlink' ? {
      connectVia: async (id, via) => { connectedVia = { id, via }; return `已通过 无线 ADB 连上 ${id}`; }
    } : null,
    get: (id, ad, k) => (id === 'neo8' && ad === 'reach' && k === 'host' ? '10.10.132.255' : null),
    hint: () => {},
    poll: async () => {},
  };
  a.w = new Wadb(a);
  a.adb = async (args) => {
    if (args[0] === 'connect' && args[1] === '10.10.132.255:41235') return { code: 0, out: 'connected to 10.10.132.255:41235' };
    return { code: 0, out: '' };
  };

  assert.strictEqual(a.w.resolveAddr('neo8', '41235'), '10.10.132.255:41235');
  assert.strictEqual(a.w.resolveAddr('neo8', '10.10.132.255:38888'), '10.10.132.255:38888');

  const res = await a.actions().wadbLink({ device: 'neo8', addr: '41235' });
  assert.ok(/无线 ADB 已连接 10\.10\.132\.255:41235/.test(res));
  assert.deepStrictEqual(connectedVia, { id: 'neo8', via: 'wadb' });
});
