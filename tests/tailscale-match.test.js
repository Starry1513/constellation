const test = require('node:test');
const assert = require('node:assert/strict');
const TailscaleAdapter = require('../adapters/link/tailscale');
const { sameLan, samePrivateFamily } = require('../lib/probe');
const lanChannel = require('../channels/lan');

test('TailscaleAdapter.match matches d.ts array, reach tailscale name, and live starlink IP', () => {
  const a = new TailscaleAdapter();
  const devices = [
    { id: 'mac', name: 'Mac', self: true, ts: 'mac' },
    { id: 'x9', name: 'X9', reach: [{ via: 'tailscale', name: 'oppo-pma110' }] },
    { id: 'neo8', name: 'Neo8', ts: ['realme-rmx8899', 'neo8'] },
    { id: 'pad', name: 'Pad', reach: [{ via: 'tailscale', name: 'oneplus-pad' }] },
  ];
  a.hub = {
    devices,
    get: (id, ad, k) => (id === 'pad' && ad === 'starlink' && k === 'address' ? '100.78.139.108' : null),
    adapter: () => null,
  };

  assert.equal(a.match({ _self: true, HostName: 'anything' }).id, 'mac');
  assert.equal(a.match({ HostName: 'oppo-pma110', DNSName: 'oppo-pma110.tail.ts.net.' }).id, 'x9');
  assert.equal(a.match({ HostName: 'realme-rmx8899', DNSName: 'realme-rmx8899.tail.ts.net.' }).id, 'neo8');
  assert.equal(a.match({ HostName: '真我Neo8', DNSName: 'neo8.tail.ts.net.' }).id, 'neo8');
  assert.equal(a.match({ HostName: 'OnePlus Pad 2 Pro', DNSName: 'oneplus-pad-2-pro.tail.ts.net.', TailscaleIPs: ['100.78.139.108'] }).id, 'pad');

  // 通过 Tailscale peer 直连 endpoint 的局域网 IP 归并（解决设备重装 Tailscale 后换新名导致旧卡片一直显示关闭）
  a.hub.get = (id, ad, k) => (id === 'neo8' && ad === 'reach' && k === 'host' ? '192.168.101.85' : null);
  assert.equal(a.match({ HostName: 'unknown-new-name', DNSName: 'unknown-new-name.tail.ts.net.', CurAddr: '192.168.101.85:52366', TailscaleIPs: ['100.72.74.86'] }).id, 'neo8');
});

test('samePrivateFamily allows campus cross-subnet 10.x but rejects mismatched families', () => {
  const nets = [{ name: 'en0', address: '10.10.147.111', mask: '255.255.248.0' }];
  assert.equal(sameLan('10.10.132.255', nets), false);
  assert.equal(samePrivateFamily('10.10.132.255', nets), true);
  assert.equal(samePrivateFamily('172.19.0.1', nets), false);
  assert.equal(samePrivateFamily('192.168.1.5', nets), false);
  assert.equal(samePrivateFamily('100.72.74.86', nets), false);
});

test('lan channel filters stale learned cross-subnet IP but permits live same-family candidate', async () => {
  const nets = [{ name: 'en0', address: '10.10.147.111', mask: '255.255.248.0' }];
  const rStale = await lanChannel.probe({ via: 'lan', host: 'auto' }, { id: 'neo8' }, {
    lanNets: nets,
    lanCandidates: () => ['10.124.132.64'],
    liveLanCandidates: () => [],
    learn: () => {},
  });
  assert.equal(rStale.ok, false);
  assert.equal(rStale.err, '不在同一个局域网');

  const rLive = await lanChannel.probe({ via: 'lan', host: 'auto', ports: [] }, { id: 'neo8' }, {
    lanNets: nets,
    lanCandidates: () => ['10.10.132.255'],
    liveLanCandidates: () => ['10.10.132.255'],
    seen: () => true,
    learn: () => {},
  });
  assert.equal(rLive.ok, true);
  assert.equal(rLive.host, '10.10.132.255');
});

test('TailscaleAdapter.runOpts injects TERM and SHLVL for macOS Tailscale.app CLI mode', () => {
  const a = new TailscaleAdapter();
  a.macAppBinary = true;
  const opts = a.runOpts(8000);
  assert.equal(opts.timeoutMs, 8000);
  assert.ok(opts.env && opts.env.TERM);
  assert.ok(opts.env && opts.env.SHLVL);
});

