const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const probe = require('../lib/probe');
const core = require('../lib/starlink/core');
const mdns = require('../lib/starlink/mdns');
const presence = require('../lib/starlink/presence');
const win = require('../lib/win');

const MOCK_IFACES = {
  'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '172.21.144.1', netmask: '255.255.240.0' }],
  'Radmin VPN': [{ family: 'IPv4', internal: false, address: '26.51.61.91', netmask: '255.0.0.0' }],
  'vgate0': [{ family: 'IPv4', internal: false, address: '172.30.205.110', netmask: '255.255.255.255' }],
  'utun4': [{ family: 'IPv4', internal: false, address: '198.18.0.1', netmask: '255.254.0.0' }],
  '以太网': [{ family: 'IPv4', internal: false, address: '169.254.89.119', netmask: '255.255.0.0' }],
  'Tailscale': [{ family: 'IPv4', internal: false, address: '100.79.92.113', netmask: '255.192.0.0' }],
  'WLAN': [{ family: 'IPv4', internal: false, address: '192.168.101.84', netmask: '255.255.255.0' }],
  'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }]
};

test('probe.lanNets 与 core.localAddrs 过滤所有虚拟/VPN/APIPA/Fake-IP，优先真实局域网', () => {
  const nets = probe.lanNets(MOCK_IFACES);
  assert.deepEqual(nets, [{ name: 'WLAN', address: '192.168.101.84', mask: '255.255.255.0' }]);

  const addrs = core.localAddrs(MOCK_IFACES);
  assert.deepEqual(addrs, ['192.168.101.84', '100.79.92.113']);

  const bTargets = core.broadcastTargets(MOCK_IFACES);
  assert.deepEqual(bTargets, [{ bindIp: '192.168.101.84', bcastIp: '192.168.101.255' }]);
});

test('probe.subnetHosts 仅枚举 /24 及以下小型局域网（跳过本机与广播），拒绝 /16 企业大网', () => {
  const hosts24 = probe.subnetHosts({ address: '192.168.101.84', mask: '255.255.255.0' });
  assert.equal(hosts24.length, 253);
  assert.ok(hosts24.includes('192.168.101.1'));
  assert.ok(hosts24.includes('192.168.101.85'));
  assert.ok(!hosts24.includes('192.168.101.84'));
  assert.ok(!hosts24.includes('192.168.101.0'));
  assert.ok(!hosts24.includes('192.168.101.255'));

  const hosts16 = probe.subnetHosts({ address: '10.10.1.5', mask: '255.255.0.0' });
  assert.deepEqual(hosts16, []);
});

test('core.rankDialAddrs 按 Happy Eyeballs 优先级排序并过滤垃圾地址', () => {
  const nets = [{ name: 'WLAN', address: '192.168.101.84', mask: '255.255.255.0' }];
  const ranked = core.rankDialAddrs([
    '26.51.61.91',
    '198.18.0.1',
    '169.254.83.107',
    '10.42.140.36',
    '100.115.61.20',
    '192.168.0.25',
    '192.168.101.85',
    '127.0.0.1'
  ], nets);
  assert.deepEqual(ranked.map(x => x.ip), [
    '192.168.101.85', // tier 0: 同网段 LAN
    '192.168.0.25',   // tier 1: 同 192.168 家族
    '100.115.61.20',  // tier 2: Tailscale
    '10.42.140.36'    // tier 3: 其他私有历史地址
  ]);
});

test('core.shouldKeepNewLink 在双向并发碰撞时双端裁决完全一致，且允许跨通道升级与断线重连', () => {
  const now = 100000;
  const idSmall = '11fbebb060fd48ab8d79cee9630daa65'; // Mac
  const idBig = '1aa18f56a6d14fd98cdc51db0caad604';   // MSI

  // 场景 1：同时双向建连（age = 200ms < 3000ms），两台设备都必须保留“由小 ID 发起”的那条链路
  // Small 侧已持有自己发起的连接，此时收到 Big 发起的新连接 → 应拒绝新连接（保留小 ID 发起）
  assert.equal(core.shouldKeepNewLink({
    myId: idSmall, peerId: idBig,
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 200 },
    newVia: 'lan', newWeDialed: false, now
  }), false);
  // Big 侧先建好了自己发起的连接，200ms 后收到 Small 发起的新连接 → 应接受新连接（替换为小 ID 发起）
  assert.equal(core.shouldKeepNewLink({
    myId: idBig, peerId: idSmall,
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 200 },
    newVia: 'lan', newWeDialed: false, now
  }), true);

  // 场景 2：从 Tailscale 升级到 LAN → 无论时间多近，始终接受新链路
  assert.equal(core.shouldKeepNewLink({
    myId: idSmall, peerId: idBig,
    prev: { closed: false, via: 'tailscale', weDialed: true, establishedAt: now - 100 },
    newVia: 'lan', newWeDialed: false, now
  }), true);

  // 场景 3：旧链路已存在 >= 3 秒（可能是旧 socket 半开失效后的重连）→ 始终接受新链路
  assert.equal(core.shouldKeepNewLink({
    myId: idSmall, peerId: idBig,
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 5000 },
    newVia: 'lan', newWeDialed: false, now
  }), true);

  // 场景 4：活跃 LAN 链路绝不允许被我方主动发起的 Tailscale 拨号降级顶掉（防 30s 乒乓互踢）
  assert.equal(core.shouldKeepNewLink({
    myId: idBig, peerId: idSmall,
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 30000 },
    newVia: 'tailscale', newWeDialed: true, now
  }), false);

  // 场景 5：手机离开 Wi-Fi 切 5G 后主动经 Tailscale 连入（age >= 15s, newWeDialed=false）→ 允许接管
  assert.equal(core.shouldKeepNewLink({
    myId: idBig, peerId: idSmall,
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 30000 },
    newVia: 'tailscale', newWeDialed: false, now
  }), true);
});

test('mDNS 查询包与宣告包编解码完整（支持 PTR/SRV/TXT/A）', () => {
  const q = mdns.buildQueryPacket();
  const parsedQ = mdns.parseMdnsPacket(q);
  assert.equal(parsedQ.isStarryQuery, true);
  assert.deepEqual(parsedQ.peers, []);

  const ann = mdns.buildAnnouncePacket({
    id: '93e7ccb4e6fd491cb424a3d250b29846',
    name: '群星·真我Neo8',
    type: 'phone',
    port: 1716,
    ip: '192.168.101.85',
    v: 8
  });
  const parsedA = mdns.parseMdnsPacket(ann);
  assert.equal(parsedA.isStarryQuery, false);
  assert.equal(parsedA.peers.length, 1);
  assert.deepEqual(parsedA.peers[0], {
    id: '93e7ccb4e6fd491cb424a3d250b29846',
    name: '群星·真我Neo8',
    type: 'phone',
    v: 8,
    port: 1716,
    ip: '192.168.101.85'
  });
});

test('PresenceBook 端到端 AES-256-GCM 加解密、防篡改、发布去重与过期过滤', async () => {
  const key = presence.deriveKey('test-secret-01');
  const rec = { v: 1, id: 'devA', name: 'MSI', tcpPort: 1716, addrs: ['192.168.101.84'], ts: Date.now() };
  const enc = presence.encryptRecord(rec, key);
  assert.equal(enc.subarray(0, 3).toString('ascii'), 'SP1');
  assert.deepEqual(presence.decryptRecord(enc, key), rec);

  // 篡改密文或用错密钥必须报错
  const tampered = Buffer.from(enc);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => presence.decryptRecord(tampered, key));
  assert.throws(() => presence.decryptRecord(enc, presence.deriveKey('wrong-secret')));

  // 模拟内存 WebDAV 存储测试 publish / pullPeers
  const store = new Map();
  let putCount = 0;
  const fakeDav = {
    readCfg: () => ({ enabled: true, url: 'https://dav.example', user: 'u', pass: 'p' }),
    ensureDirs: async () => {},
    dav: async (_root, method, rel, body) => {
      if (method === 'PUT') { putCount++; store.set(rel, body); return { status: 201 }; }
      if (method === 'GET') {
        const b = store.get(rel);
        return b ? { status: 200, body: b } : { status: 404, body: Buffer.alloc(0) };
      }
      return { status: 405 };
    }
  };

  const bookA = new presence.PresenceBook({ webdav: fakeDav, root: '/tmp', getSecret: () => 'shared-sec' });
  const r1 = await bookA.publish({ id: '93e7ccb4e6fd491cb424a3d250b29846', name: 'Neo8', tcpPort: 1716, addrs: ['192.168.101.85', '169.254.1.2', '127.0.0.1'] });
  assert.equal(r1.ok, true);
  assert.deepEqual(r1.addrs, ['192.168.101.85']);
  // 地址未变且在冷却期内 → 跳过重复上传
  const r2 = await bookA.publish({ id: '93e7ccb4e6fd491cb424a3d250b29846', name: 'Neo8', tcpPort: 1716, addrs: ['192.168.101.85'] });
  assert.equal(r2.skipped, true);
  assert.equal(putCount, 1);

  // 写入一条 48 小时前的过期记录验证会被自动忽略
  const staleKey = presence.deriveKey('shared-sec');
  store.set(presence.recordPath('stale000000000000000000000000001'), presence.encryptRecord({
    v: 1, id: 'stale000000000000000000000000001', name: 'Old', tcpPort: 1716, addrs: ['10.0.0.5'], ts: Date.now() - 48 * 3600 * 1000
  }, staleKey));

  const bookB = new presence.PresenceBook({ webdav: fakeDav, root: '/tmp', getSecret: () => 'shared-sec' });
  const hits = await bookB.pullPeers(['93e7ccb4e6fd491cb424a3d250b29846', 'stale000000000000000000000000001'], { force: true });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].id, '93e7ccb4e6fd491cb424a3d250b29846');
  assert.deepEqual(hits[0].addrs, ['192.168.101.85']);
});

test('StarLink.raceDialDevice 并发竞速：遇到死地址不会串行卡死，直连成功立刻完成', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-race-'));
  try {
    const sl = new core.StarLink({
      identity: { deviceId: '1aa18f56a6d14fd98cdc51db0caad604', name: 'MSI', type: 'desktop' },
      trustDir: tmpDir,
      incoming: [],
      outgoing: [],
      disableMdns: true,
      enableLanScan: false
    });
    const dialed = [];
    sl.connectTo = async (ip) => {
      dialed.push(ip);
      if (ip === '192.168.101.85') {
        await new Promise(r => setTimeout(r, 20));
        sl.devices.set('peer1', sl.newDev('peer1', { link: { closed: false } }));
        return true;
      }
      await new Promise(r => setTimeout(r, 150));
      return false;
    };
    const t0 = Date.now();
    const ok = await sl.raceDialDevice('peer1', ['10.42.140.36', '100.115.61.20', '192.168.101.85'], 1716);
    assert.equal(ok, true);
    assert.ok(dialed.includes('192.168.101.85'));
    assert.ok(Date.now() - t0 < 500, '并发竞速不应串行等待多次超时');

    // connectedPeerIps 必须同时包含已连接设备的当前 IP 与信任库中的其他网卡 IP（如 Tailscale），防止 announce 去重复拨号互踢
    sl.trust.trust('peer1', 'X9U', 'phone', Buffer.from('cert'));
    sl.trust.remember('peer1', ['192.168.101.88', '100.96.70.87'], 1716);
    sl.devices.set('peer1', sl.newDev('peer1', { address: '192.168.101.88', via: 'lan', link: { closed: false } }));
    const ips = sl.connectedPeerIps();
    assert.equal(ips.has('192.168.101.88'), true);
    assert.equal(ips.has('100.96.70.87'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('lib/win.parseFirewallCheckOutput 准确识别公用网络下的 Node.js 入站拦截', () => {
  const blockedRaw = JSON.stringify({
    profiles: [
      { Name: 'xedTun', InterfaceAlias: 'Tailscale', NetworkCategory: 'Private' },
      { Name: 'SZKK_5G', InterfaceAlias: 'WLAN', NetworkCategory: 'Public' }
    ],
    fwProfiles: [
      { Name: 'Private', Enabled: false },
      { Name: 'Public', Enabled: true }
    ],
    rules: [
      { DisplayName: 'Node.js JavaScript Runtime', Action: 'Block', Direction: 'Inbound', Enabled: 'True', Profile: 'Public', Program: 'C:\\Program Files\\nodejs\\node.exe' },
      { DisplayName: 'Node.js JavaScript Runtime', Action: 'Block', Direction: 'Inbound', Enabled: 'True', Profile: 'Public', Program: 'C:\\Program Files\\nodejs\\node.exe' }
    ]
  });
  const res = win.parseFirewallCheckOutput(blockedRaw);
  assert.equal(res.blocked, true);
  assert.equal(res.netName, 'SZKK_5G');
  assert.equal(res.category, 'Public');
  assert.equal(res.blockCount, 2);

  // 切到 Private（防火墙关闭或规则不命中）→ 恢复正常
  const okRaw = JSON.stringify({
    profiles: [{ Name: 'SZKK_5G', InterfaceAlias: 'WLAN', NetworkCategory: 'Private' }],
    fwProfiles: [{ Name: 'Private', Enabled: false }, { Name: 'Public', Enabled: true }],
    rules: [{ DisplayName: 'Node.js JavaScript Runtime', Action: 'Block', Direction: 'Inbound', Enabled: 'True', Profile: 'Public' }]
  });
  const resOk = win.parseFirewallCheckOutput(okRaw);
  assert.equal(resOk.blocked, false);
  assert.equal(resOk.ok, true);
});

test('lib/koofr.ensureDirs 在默认 baseDir=群星 下不会把顶层目录「群星」剥掉', async () => {
  const http = require('node:http');
  const webdav = require('../lib/koofr');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-ensure-'));
  const mkcols = [];
  const srv = http.createServer((req, res) => {
    if (req.method === 'MKCOL') {
      mkcols.push(decodeURIComponent(req.url));
      res.writeHead(201);
      return res.end();
    }
    res.writeHead(200);
    res.end();
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const { port } = srv.address();
    webdav.saveCfg(tmp, { url: `http://127.0.0.1:${port}/dav/`, user: 'u', pass: 'p', baseDir: '群星' });
    await webdav.ensureDirs(tmp, ['群星', '群星/节点']);
    assert.ok(mkcols.includes('/dav/群星'), '应创建 /dav/群星');
    assert.ok(mkcols.includes('/dav/群星/节点'), '应创建 /dav/群星/节点 而非 /dav/节点');
    assert.ok(!mkcols.includes('/dav/节点'), '绝不能误创建根目录 /dav/节点');
  } finally {
    srv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
