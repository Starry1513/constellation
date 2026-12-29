const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const ROOT = path.join(__dirname, '..');
const hostMode = require('../lib/host-mode');
const { SharedRemote } = require('../lib/shared');
const core = require('../lib/starlink/core');
const { loadOrCreate } = require('../lib/starlink/cert');

function mkTmp(prefix = 'starry-host-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('lib/host-mode 配置校验、双地址优先级、凭证留空保留与重置', () => {
  const tmp = mkTmp();
  try {
    const def = hostMode.readPublicCfg(tmp);
    assert.equal(def.role, 'standalone');
    assert.equal(def.hasToken, false);

    // 校验非法协议与卫星模式必填地址
    assert.throws(() => hostMode.saveCfg(tmp, { role: 'host', publicUrl: 'ftp://bad.host' }), /http:\/\/ 或 https:\/\//);
    assert.throws(() => hostMode.saveCfg(tmp, { role: 'satellite', publicUrl: '', internalUrl: '' }), /至少填写一个主机地址/);

    // 保存卫星模式双地址（内网优先 + 公网常驻 HTTPS 兜底）
    const p1 = hostMode.saveCfg(tmp, {
      role: 'satellite',
      internalUrl: '192.168.0.229:8787',
      publicUrl: 'https://starry.example.com/',
      starlinkHost: 'starry.example.com',
      starlinkPort: 1716,
      token: 'sdt_demo_secret_token_123456',
      shareScopes: ['music', 'notebook', 'study'],
    });
    assert.equal(p1.role, 'satellite');
    assert.equal(p1.hasToken, true);
    assert.equal('token' in p1, false, '脱敏配置不能暴露明文 token');
    assert.deepEqual(p1.urls, ['http://192.168.0.229:8787', 'https://starry.example.com']);
    assert.equal(p1.effectiveStarlinkHost, 'starry.example.com');
    assert.deepEqual(p1.shareScopes, ['music', 'notebook', 'study']);

    // 更新其它字段且 token 留空时，应保留原 token
    const p2 = hostMode.saveCfg(tmp, { starlinkPort: 21716, token: '' });
    assert.equal(p2.hasToken, true);
    assert.equal(p2.starlinkPort, 21716);
    assert.equal(hostMode.readRawCfg(tmp).token, 'sdt_demo_secret_token_123456');

    // 恢复独立模式
    const p3 = hostMode.saveCfg(tmp, { clear: true });
    assert.equal(p3.role, 'standalone');
    assert.equal(fs.existsSync(hostMode.hostFile(tmp)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/host-mode 独立可吊销设备凭证：仅落 SHA-256 哈希、支持作用域与即时吊销', () => {
  const tmp = mkTmp();
  try {
    const c1 = hostMode.createDeviceToken(tmp, { name: 'Find X9', scope: 'device' });
    const c2 = hostMode.createDeviceToken(tmp, { name: '云端 Claude', scope: 'mcp' });
    assert.ok(c1.token.startsWith('sdt_'));
    assert.ok(c2.token.startsWith('sdt_'));

    // 磁盘文件绝不能包含明文凭证
    const rawDisk = fs.readFileSync(hostMode.tokensFile(tmp), 'utf8');
    assert.equal(rawDisk.includes(c1.token), false);
    assert.equal(rawDisk.includes(c2.token), false);

    // 作用域校验
    assert.ok(hostMode.verifyDeviceToken(tmp, c1.token, 'device'));
    assert.ok(hostMode.verifyDeviceToken(tmp, c1.token, 'readonly'));
    assert.equal(hostMode.verifyDeviceToken(tmp, c1.token, 'mcp'), null, 'device 凭证不应越权调用 mcp');
    assert.ok(hostMode.verifyDeviceToken(tmp, c2.token, 'mcp'));
    assert.equal(hostMode.verifyDeviceToken(tmp, c2.token, 'satellite'), null, 'mcp 凭证不应越权充当 satellite');

    // 即时吊销
    hostMode.revokeDeviceToken(tmp, c1.record.id);
    assert.equal(hostMode.verifyDeviceToken(tmp, c1.token, 'device'), null);
    assert.ok(hostMode.verifyDeviceToken(tmp, c2.token, 'mcp'), '吊销 c1 不影响 c2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/host-mode 登录防爆破限流与反代真实来源安全校验', () => {
  const lim = hostMode.createRateLimiter({ maxAttempts: 3, windowMs: 60000, blockMs: 60000 });
  assert.equal(lim.check('203.0.113.9').ok, true);
  lim.fail('203.0.113.9');
  lim.fail('203.0.113.9');
  const st3 = lim.fail('203.0.113.9');
  assert.equal(st3.blocked, true);
  assert.equal(lim.check('203.0.113.9').ok, false);
  lim.reset('203.0.113.9');
  assert.equal(lim.check('203.0.113.9').ok, true);

  // 仅当物理 socket 来自本机/内网代理且 trustProxy=true 时，才采信 X-Forwarded-For/Proto
  const fromLocalProxy = {
    socket: { remoteAddress: '::ffff:127.0.0.1', encrypted: false },
    headers: { 'x-forwarded-for': '203.0.113.5, 10.0.0.1', 'x-forwarded-proto': 'https' },
  };
  assert.equal(hostMode.clientIpOf(fromLocalProxy, true), '203.0.113.5');
  assert.equal(hostMode.isSecureReq(fromLocalProxy, true), true);
  assert.equal(hostMode.clientIpOf(fromLocalProxy, false), '127.0.0.1');

  // 公网直连伪造 X-Forwarded-For: 127.0.0.1 必须被忽略（防权限绕过！）
  const spoofedPublic = {
    socket: { remoteAddress: '::ffff:198.51.100.88', encrypted: false },
    headers: { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https' },
  };
  assert.equal(hostMode.clientIpOf(spoofedPublic, true), '198.51.100.88');
  assert.equal(hostMode.isSecureReq(spoofedPublic, true), false);
});

test('lib/host-mode testHostConnection 同时验证 HTTP 面板与星链 TCP 端口', async () => {
  const tmp = mkTmp();
  const httpSrv = http.createServer((req, res) => {
    if (req.url === '/api/shared/_host') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, hostRole: 'host', instance: 'abc123' }));
    }
    res.writeHead(404); res.end();
  });
  const tcpSrv = net.createServer(s => s.end());
  await new Promise(r => httpSrv.listen(0, '127.0.0.1', r));
  await new Promise(r => tcpSrv.listen(0, '127.0.0.1', r));
  try {
    const hp = httpSrv.address().port;
    const tp = tcpSrv.address().port;
    const res = await hostMode.testHostConnection(tmp, {
      publicUrl: `http://127.0.0.1:${hp}`,
      starlinkHost: '127.0.0.1',
      starlinkPort: tp,
    });
    assert.equal(res.ok, true);
    assert.equal(res.http[0].ok, true);
    assert.equal(res.http[0].hostRole, 'host');
    assert.equal(res.starlink.ok, true);
  } finally {
    httpSrv.close();
    tcpSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/shared SharedRemote 集成主机模式卫星双地址与自定义共享范围', async () => {
  const tmp = mkTmp();
  const httpSrv = http.createServer((req, res) => {
    if (req.url === '/api/shared/_host') {
      assert.equal(req.headers.authorization, 'Bearer sdt_sat_token_999999999');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, hostRole: 'host', instance: 'remote-host' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, forwarded: req.url }));
  });
  await new Promise(r => httpSrv.listen(0, '127.0.0.1', r));
  try {
    const port = httpSrv.address().port;
    hostMode.saveCfg(tmp, {
      role: 'satellite',
      internalUrl: `http://127.0.0.1:${port}`,
      publicUrl: 'https://starry.example.com',
      token: 'sdt_sat_token_999999999',
      shareScopes: ['notebook', 'study', 'voice'],
    });
    const fakeHub = { root: tmp, cfg: {}, devices: [] };
    const sr = new SharedRemote(fakeHub, 8787);
    assert.equal(sr.enabled(), true);
    assert.deepEqual(sr.candidates(), [`http://127.0.0.1:${port}`, 'https://starry.example.com']);
    assert.equal(sr.handles('/study'), true);
    assert.equal(sr.handles('/api/notebook/list'), true);
    assert.equal(sr.handles('/music'), false);
    const chosen = await sr.target();
    assert.equal(chosen, `http://127.0.0.1:${port}`);
  } finally {
    httpSrv.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('lib/starlink/core 主机模式：公网分级、直连升级保护、固定端口与打破 deviceId 限制出站直连', async () => {
  // 1. classifyAddr 对公网 IP/域名归类为 host，私网为 lan，100.64+ 为 tailscale
  assert.equal(core.classifyAddr('47.98.12.34'), 'host');
  assert.equal(core.classifyAddr('starry.example.com'), 'host');
  assert.equal(core.classifyAddr('192.168.1.10'), 'lan');
  assert.equal(core.classifyAddr('100.88.1.2'), 'tailscale');

  // 2. rankDialAddrs 默认过滤 26.x 虚拟地址，但允许显式 fixedHost 作为 tier 4 兜底
  const nets = [{ name: 'WLAN', address: '192.168.1.50', mask: '255.255.255.0' }];
  const ranked = core.rankDialAddrs(['26.51.61.91', '192.168.1.60', '100.70.1.2'], nets, { fixedHost: 'starry.example.com' });
  assert.deepEqual(ranked.map(x => x.ip), ['192.168.1.60', '100.70.1.2', 'starry.example.com']);
  assert.equal(ranked[2].tier, 4);
  assert.equal(ranked[2].isHost, true);

  // 3. Syncthing 式直连升级保护：host -> lan 允许升级；fresh lan -> host 拒绝降级
  const now = 200000;
  assert.equal(core.shouldKeepNewLink({
    myId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', peerId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    prev: { closed: false, via: 'host', weDialed: true, establishedAt: now - 500 },
    newVia: 'lan', newWeDialed: false, now,
  }), true);
  assert.equal(core.shouldKeepNewLink({
    myId: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', peerId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    prev: { closed: false, via: 'lan', weDialed: true, establishedAt: now - 500 },
    newVia: 'host', newWeDialed: true, now,
  }), false);

  // 4. 真实双节点 TLS 握手：即使客户端 deviceId > 主机 deviceId，客户端也无条件主动出站连固定端口主机
  const tmpHost = mkTmp('starry-sl-host-');
  const tmpSat = mkTmp('starry-sl-sat-');
  let hostSl, satSl;
  try {
    const idHost = loadOrCreate(path.join(tmpHost, 'id'), '群星·常驻主机', 'desktop');
    const idSat = loadOrCreate(path.join(tmpSat, 'id'), '群星·卫星机', 'laptop');
    // 找一个空闲高端口作为固定星链端口
    const probeSrv = net.createServer();
    await new Promise(r => probeSrv.listen(0, '127.0.0.1', r));
    const fixedPort = probeSrv.address().port;
    probeSrv.close();

    hostSl = new core.StarLink({
      identity: idHost,
      trustDir: path.join(tmpHost, 'trusted'),
      incoming: [core.PRESENCE, core.PEERS],
      outgoing: [core.PRESENCE, core.PEERS],
      disableMdns: true,
      enableLanScan: false,
      fixedPort,
      nodeRole: 'host',
      fixedHost: '127.0.0.1',
    });
    await hostSl.start();
    assert.equal(hostSl.tcpPort, fixedPort, '主机模式应优先绑定 fixedPort');

    // 预写入双端互信（模拟已配对状态），验证客户端拨入后立即交换 PRESENCE 并记录 role=host
    hostSl.trust.trust(idSat.deviceId, idSat.name, idSat.type, idSat.certDer);
    satSl = new core.StarLink({
      identity: idSat,
      trustDir: path.join(tmpSat, 'trusted'),
      incoming: [core.PRESENCE, core.PEERS],
      outgoing: [core.PRESENCE, core.PEERS],
      disableMdns: true,
      enableLanScan: false,
      nodeRole: 'satellite',
      hostTargets: [{ host: '127.0.0.1', port: fixedPort }],
    });
    satSl.trust.trust(idHost.deviceId, idHost.name, idHost.type, idHost.certDer);

    const ok = await satSl.connectTo('127.0.0.1', fixedPort, null, { via: 'host' });
    assert.equal(ok, true);
    // 等待 PRESENCE 交换完成
    await new Promise(r => setTimeout(r, 150));
    const tr = satSl.trust.get(idHost.deviceId);
    assert.equal(tr.role, 'host');
    assert.equal(tr.fixedHost, '127.0.0.1');
    assert.equal(tr.tcpPort, fixedPort);
  } finally {
    if (satSl) satSl.stop();
    if (hostSl) hostSl.stop();
    fs.rmSync(tmpHost, { recursive: true, force: true });
    fs.rmSync(tmpSat, { recursive: true, force: true });
  }
});

test('hub.js、ui/index.html、部署文档与安卓端均完整接入主机模式且安卓源码无 dx 禁用语法', () => {
  const hubSrc = fs.readFileSync(path.join(ROOT, 'hub.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  const docSrc = fs.readFileSync(path.join(ROOT, 'docs', 'HOST-MODE.md'), 'utf8');

  assert.match(hubSrc, /\/api\/host/);
  assert.match(hubSrc, /\/api\/host\/test/);
  assert.match(hubSrc, /\/api\/host\/tokens/);
  assert.match(hubSrc, /\/api\/node\/fg/);
  assert.match(hubSrc, /STARRY_NO_WATCH/);
  assert.doesNotMatch(hubSrc, /String\(n \|\| '\/'\)\.startsWith\('\/'\).*\?\s*String\(n\)/, 'safeNext(null) 不得返回字面量 "null" 导致安卓 /login 302 跳 404');

  assert.match(htmlSrc, /id="host-mode-card"/);
  assert.match(htmlSrc, /id="host-pill"/);
  assert.match(htmlSrc, /id="hm-cap-list"/);
  assert.match(htmlSrc, /id="hm-scopes"/);
  assert.match(htmlSrc, /id="hm-onboard-box"/);
  assert.match(htmlSrc, /id="slhostbar"/);
  assert.match(htmlSrc, /id="wd-host-note"/);
  assert.match(htmlSrc, /function hostInfoOf\(/);
  assert.match(htmlSrc, /function drawHeaderHost\(/);
  assert.match(htmlSrc, /function drawHostContexts\(/);
  assert.match(htmlSrc, /function openHostSettings\(/);
  assert.match(htmlSrc, /function openHostTokens\(/);
  assert.match(htmlSrc, /function hmRenderCaps\(/);
  assert.match(htmlSrc, /function hmRenderOnboard\(/);
  assert.match(htmlSrc, /chip host-chip/);
  assert.match(htmlSrc, /dev \$\{on\?'':'off'\}\$\{hRole==='host'\?' is-host':''\}/);
  assert.match(htmlSrc, /✦ 主恒星 常驻主机/);
  assert.match(htmlSrc, /哪些功能因「主机模式」而存在/);
  assert.match(htmlSrc, /function loadHostMode\(/);
  assert.match(htmlSrc, /function hmCreateToken\(/);

  assert.match(docSrc, /RustDesk/);
  assert.match(docSrc, /Syncthing/);
  assert.match(docSrc, /Home Assistant/);
  assert.match(docSrc, /ADR-1/);

  assert.equal(fs.existsSync(path.join(ROOT, 'scripts', 'setup-host.js')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'deploy', 'starry-hub.service')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'docs', 'deploy', 'Caddyfile.example')), true);

  const javaFiles = [
    path.join(ROOT, '..', 'starry_link', 'starry_link_v052', 'src', 'com', 'starry', 'link', 'core', 'TrustStore.java'),
    path.join(ROOT, '..', 'starry_link', 'starry_link_v052', 'src', 'com', 'starry', 'link', 'core', 'LinkManager.java'),
    path.join(ROOT, '..', 'starry_link', 'starry_link_v052', 'src', 'com', 'starry', 'link', 'android', 'LinkService.java'),
    path.join(ROOT, '..', 'starry_link', 'starry_link_v052', 'src', 'com', 'starry', 'hub', 'Beacon.java'),
    path.join(ROOT, '..', 'starry_link', 'starry_link_v052', 'src', 'com', 'starry', 'hub', 'MainActivity.java'),
    path.join(ROOT, '..', 'starry_hub_android', 'src', 'com', 'starry', 'hub', 'Beacon.java'),
    path.join(ROOT, '..', 'starry_hub_android', 'src', 'com', 'starry', 'hub', 'MainActivity.java'),
  ];
  for (const jf of javaFiles) {
    if (!fs.existsSync(jf)) continue;
    const src = fs.readFileSync(jf, 'utf8');
    // 剔除注释后校验不含 Java 8 lambda (->) 与方法引用 (::)
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.doesNotMatch(stripped, /\)\s*->/, `${path.basename(jf)} 不允许使用 Lambda 表达式`);
    assert.doesNotMatch(stripped, /\b[A-Za-z0-9_]+::[A-Za-z0-9_]+/, `${path.basename(jf)} 不允许使用方法引用`);
  }
  const linkMgr = fs.readFileSync(javaFiles[1], 'utf8');
  assert.match(linkMgr, /addHostTarget/);
  assert.match(linkMgr, /starry\.peers/);
  const hubMain = fs.readFileSync(javaFiles[4], 'utf8');
  assert.match(hubMain, /Beacon\.baseUrl/);
  assert.match(hubMain, /sameOrigin/);
});
