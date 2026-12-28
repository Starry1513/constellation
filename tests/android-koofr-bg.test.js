const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');

test('所有安卓可访问的 UI 页面均已挂载 /android-koofr.js', () => {
  const pages = [
    'ui/index.html',
    'ui/study.html',
    'ui/notebook.html',
    'ui/vocab.html',
    'ui/deck.html',
    'ui/music.html',
    'ui/marks.html',
    'ui/media.html',
  ];
  for (const rel of pages) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(html, /<script\s+src="\/android-koofr\.js"><\/script>/, `${rel} 缺少 /android-koofr.js`);
  }
});

test('android-koofr.js 在安卓切入后台（visibilitychange / pagehide）时自动拉取 /api/koofr/pull 且带节流', () => {
  const code = fs.readFileSync(path.join(ROOT, 'ui', 'android-koofr.js'), 'utf8');
  const docListeners = {}, winListeners = {}, calls = [];
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); }
  };
  const win = {
    StarryNative: {},
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); }
  };
  const ctx = {
    window: win,
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 15) StarryHubAndroid' },
    location: { pathname: '/study.html' },
    Date,
    fetch(url, opts) { calls.push({ url, opts }); return Promise.resolve({ ok: true }); }
  };
  vm.runInNewContext(code, ctx);

  // 切到前台不应触发
  doc.hidden = false; doc.visibilityState = 'visible';
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(calls.length, 0);

  // 进入后台：触发一次 POST /api/koofr/pull，带 keepalive 和 X-Starry
  doc.hidden = true; doc.visibilityState = 'hidden';
  for (const fn of docListeners.visibilitychange || []) fn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/koofr/pull');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.keepalive, true);
  assert.equal(calls[0].opts.headers['X-Starry'], '1');

  // 紧接着触发 pagehide 应被 15s 节流去重
  for (const fn of winListeners.pagehide || []) fn();
  assert.equal(calls.length, 1);
});

test('hub.js、study.js 与 Mac 群星.app 具备统一 /api/koofr/pull 及切后台拉取机制', () => {
  const hubSrc = fs.readFileSync(path.join(ROOT, 'hub.js'), 'utf8');
  const studySrc = fs.readFileSync(path.join(ROOT, 'adapters', 'plugin', 'study.js'), 'utf8');
  const slSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'link', 'starlink.js'), 'utf8');
  const macSrc = fs.readFileSync(path.join(ROOT, 'app', 'mac', 'main.swift'), 'utf8');
  assert.match(hubSrc, /\/api\/koofr\/pull/);
  assert.match(hubSrc, /async pullKoofrAll\(/);
  assert.match(studySrc, /starryLeftBg/);
  assert.match(studySrc, /pullKoofrAll/);
  assert.match(slSrc, /async koofrPull\(/);
  assert.match(macSrc, /func pullKoofrInBackground\(/);
  assert.match(macSrc, /applicationDidResignActive/);
  assert.match(macSrc, /screensDidSleepNotification/);
});

test('android-koofr.js 在 Mac 浏览器 / 群星.app 失焦或切后台时同样自动拉取 Koofr', () => {
  const code = fs.readFileSync(path.join(ROOT, 'ui', 'android-koofr.js'), 'utf8');
  const docListeners = {}, winListeners = {}, calls = [];
  const doc = {
    hidden: false,
    visibilityState: 'visible',
    addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); }
  };
  const win = {
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); }
  };
  const ctx = {
    window: win,
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15' },
    location: { pathname: '/' },
    Date,
    fetch(url, opts) { calls.push({ url, opts }); return Promise.resolve({ ok: true }); }
  };
  vm.runInNewContext(code, ctx);
  for (const fn of winListeners.blur || []) fn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/koofr/pull');
  assert.match(calls[0].opts.body, /"mac_bg:blur"/);
});
