const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const webdav = require('../lib/koofr');

function mkTmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'starry-webdav-test-'));
}

test('lib/koofr 通用 WebDAV 配置保存、密码留空保留、脱敏读取与暂停开关', () => {
  const tmp = mkTmpRoot();
  try {
    const pub0 = webdav.readPublicCfg(tmp);
    assert.equal(pub0.configured, false);
    assert.equal(pub0.hasPass, false);
    assert.ok(Array.isArray(pub0.presets) && pub0.presets.length >= 5);

    // 校验非法地址
    assert.throws(() => webdav.saveCfg(tmp, { url: 'ftp://bad.host/dav' }), /http:\/\/ 或 https:\/\//);

    // 首次保存坚果云配置
    const pub1 = webdav.saveCfg(tmp, {
      provider: 'nutstore',
      url: 'https://dav.jianguoyun.com/dav/',
      user: 'demo@example.com',
      pass: 'app-secret-123',
      baseDir: '我的群星',
      autoPullOnBg: true,
      autoSyncMin: 15,
      enabled: true
    });
    assert.equal(pub1.configured, true);
    assert.equal(pub1.hasPass, true);
    assert.equal('pass' in pub1, false, '脱敏配置绝不能返回明文密码');
    assert.equal(pub1.provider, 'nutstore');
    assert.equal(pub1.baseDir, '我的群星');
    assert.equal(pub1.autoSyncMin, 15);

    // 更新其它字段但密码留空时，自动保留原密码
    const pub2 = webdav.saveCfg(tmp, {
      url: 'https://dav.jianguoyun.com/dav/',
      user: 'demo@example.com',
      pass: '',
      baseDir: '群星同步',
      autoPullOnBg: false
    });
    assert.equal(pub2.hasPass, true);
    assert.equal(pub2.autoPullOnBg, false);
    const eff = webdav.readCfg(tmp);
    assert.equal(eff.pass, 'app-secret-123');
    assert.equal(eff.baseDir, '群星同步');

    // 关闭总开关后 readCfg 返回 null，但凭据仍保留
    webdav.saveCfg(tmp, { enabled: false });
    assert.equal(webdav.readCfg(tmp), null);
    assert.equal(webdav.readPublicCfg(tmp).configured, true);
    assert.equal(webdav.readPublicCfg(tmp).enabled, false);

    // 清除凭据
    const pub3 = webdav.saveCfg(tmp, { clear: true });
    assert.equal(pub3.configured, false);
    assert.equal(fs.existsSync(webdav.webdavFile(tmp)), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('mapRelPath 支持将默认前缀「群星」映射到任意自定义远端根目录', () => {
  assert.deepEqual(webdav.mapRelPath('群星/学习/study.json', '群星'), ['群星', '学习', 'study.json']);
  assert.deepEqual(webdav.mapRelPath('群星/学习/study.json', '/backup/starry/'), ['backup', 'starry', '学习', 'study.json']);
  assert.deepEqual(webdav.mapRelPath('群星/聊天/2026-12/2026-12-28.jsonl.enc', ''), ['聊天', '2026-12', '2026-12-28.jsonl.enc']);
});

test('通用 WebDAV 客户端支持本地 http://（如 Alist / NAS）的 PROPFIND 测试、MKCOL、PUT、GET', async () => {
  const tmp = mkTmpRoot();
  const store = new Map();
  const mkcols = [];
  const srv = http.createServer((req, res) => {
    const expected = 'Basic ' + Buffer.from('alice:s3cr3t').toString('base64');
    if (req.headers.authorization !== expected) {
      res.writeHead(401);
      return res.end('Unauthorized');
    }
    const p = decodeURIComponent(req.url);
    if (req.method === 'PROPFIND') {
      res.writeHead(207, { 'Content-Type': 'application/xml' });
      return res.end('<multistatus/>');
    }
    if (req.method === 'MKCOL') {
      mkcols.push(p);
      res.writeHead(201);
      return res.end();
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        store.set(p, Buffer.concat(chunks));
        res.writeHead(201);
        res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      if (!store.has(p)) { res.writeHead(404); return res.end(); }
      res.writeHead(200);
      return res.end(store.get(p));
    }
    res.writeHead(405);
    res.end();
  });

  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const baseUrl = `http://127.0.0.1:${port}/dav/`;

  try {
    // 1. 认证失败诊断
    const bad = await webdav.testConnection(tmp, { url: baseUrl, user: 'alice', pass: 'wrong' });
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);
    assert.match(bad.msg, /认证失败/);

    // 2. 草稿态测试连接成功
    const good = await webdav.testConnection(tmp, { url: baseUrl, user: 'alice', pass: 's3cr3t' });
    assert.equal(good.ok, true);
    assert.equal(good.status, 207);
    assert.match(good.msg, /连接成功/);

    // 3. 保存配置并测试 MKCOL / PUT / GET 映射到自定义根目录
    webdav.saveCfg(tmp, { provider: 'alist', url: baseUrl, user: 'alice', pass: 's3cr3t', baseDir: 'my-hub' });
    await webdav.ensureDirs(tmp, ['群星', '群星/学习']);
    assert.ok(mkcols.includes('/dav/my-hub'));
    assert.ok(mkcols.includes('/dav/my-hub/学习'));

    const putRes = await webdav.dav(tmp, 'PUT', '群星/学习/ping.json', JSON.stringify({ hello: 'webdav' }));
    assert.equal(putRes.status, 201);
    const getRes = await webdav.dav(tmp, 'GET', '群星/学习/ping.json');
    assert.equal(getRes.status, 200);
    assert.deepEqual(JSON.parse(getRes.body.toString('utf8')), { hello: 'webdav' });
  } finally {
    await new Promise(resolve => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('hub.js、设置页与学习页完整暴露通用 WebDAV 设置接口与 UI/UX', () => {
  const hubSrc = fs.readFileSync(path.join(ROOT, 'hub.js'), 'utf8');
  assert.match(hubSrc, /u\.pathname === '\/api\/webdav'/);
  assert.match(hubSrc, /u\.pathname === '\/api\/webdav\/test'/);
  assert.match(hubSrc, /u\.pathname === '\/api\/webdav\/sync'/);
  assert.match(hubSrc, /\/api\/webdav\/pull/);
  assert.match(hubSrc, /autoPullOnBg === false/);

  const idxHtml = fs.readFileSync(path.join(ROOT, 'ui', 'index.html'), 'utf8');
  assert.match(idxHtml, /id="webdav-card"/);
  assert.match(idxHtml, /id="wd-presets"/);
  assert.match(idxHtml, /id="wd-url"/);
  assert.match(idxHtml, /id="wd-enabled"/);
  assert.match(idxHtml, /id="wd-bgpull"/);
  assert.match(idxHtml, /function wdTest\(/);
  assert.match(idxHtml, /function wdSave\(/);

  const studyHtml = fs.readFileSync(path.join(ROOT, 'ui', 'study.html'), 'utf8');
  assert.match(studyHtml, /多设备 WebDAV 云同步/);
  assert.match(studyHtml, /openWebdavCfg/);

  const nbHtml = fs.readFileSync(path.join(ROOT, 'ui', 'notebook.html'), 'utf8');
  assert.match(nbHtml, /openWebdavSet/);
});
