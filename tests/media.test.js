const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MediaReachAdapter = require('../adapters/plugin/media');

test('MediaReachAdapter 熔断器：NEED_LOGIN 立即熔断，crawl_ok 恢复，TIMEOUT 指数退避', () => {
  const m = new MediaReachAdapter();
  assert.equal(m.checkCircuit('xiaohongshu'), null);

  m.recordCircuitResult('xiaohongshu', 'auth_expired', 'NEED_LOGIN');
  const blocked = m.checkCircuit('xhs');
  assert.ok(blocked, '应命中登录失效熔断');
  assert.equal(blocked.code, 'NEED_LOGIN');
  assert.equal(blocked.reason, 'auth_expired');

  m.recordCircuitResult('xiaohongshu', 'crawl_ok', 'OK');
  assert.equal(m.checkCircuit('xiaohongshu'), null, '成功后应解除熔断');

  m.recordCircuitResult('bilibili', 'upstream_broken', 'TIMEOUT');
  const b1 = m.checkCircuit('bilibili');
  assert.ok(b1 && b1.retryAfterSec >= 10 && b1.retryAfterSec <= 16, '首次超时退避约 15s');

  m.recordCircuitResult('bilibili', 'upstream_broken', 'TIMEOUT');
  const b2 = m.checkCircuit('bilibili');
  assert.ok(b2 && b2.retryAfterSec >= 25 && b2.retryAfterSec <= 32, '二次超时指数退避约 30s');
});

test('MediaReachAdapter snapshot(true) 具备 Single-flight 防重入能力', async () => {
  const m = new MediaReachAdapter();
  let calls = 0;
  m._fetchFullSnapshot = async () => {
    calls += 1;
    await new Promise(r => setTimeout(r, 30));
    const snap = { installed: true, platforms: [], activeCount: 0, enabledCount: 0, disabledCount: 0, loggedInCount: 0 };
    m.cache = snap;
    m.cacheAt = Date.now();
    return snap;
  };
  const [a, b, c] = await Promise.all([m.snapshot(true), m.snapshot(true), m.snapshot(true)]);
  assert.equal(calls, 1, '并发 3 次全量刷新应合并为 1 次底层调用');
  assert.equal(a, b);
  assert.equal(b, c);
});

test('MediaReachAdapter readSessionMeta 在 auth_expired 晚于 session.json 时标记 AUTH_EXPIRED', () => {
  const futureIso = new Date(Date.now() + 60000).toISOString();
  const res = MediaReachAdapter.readSessionMeta({
    xiaohongshu: {
      req24h: 1,
      fail24h: 1,
      latest: { ts: futureIso, source: 'agent-reach', event: 'auth_expired', code: 'NEED_LOGIN', level: 'bad', label: '登录失效', detail: 'login wall' }
    }
  });
  const xhs = res.byPlatform.xiaohongshu;
  assert.equal(xhs.code, 'AUTH_EXPIRED');
  assert.match(xhs.label, /登录已失效/);
  assert.ok(Array.isArray(xhs.duplicateAuthCookies));
});

test('ui/media.html 内嵌脚本语法合法', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'media.html'), 'utf8');
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
  assert.ok(scripts.length > 0);
  for (const code of scripts) new vm.Script(code);
});

test('MediaReachAdapter 已注册 last30days 与 last30daysDiagnose 动作', () => {
  const m = new MediaReachAdapter();
  const acts = m.actions();
  assert.equal(typeof acts.last30days, 'function');
  assert.equal(typeof acts.last30daysDiagnose, 'function');
});
