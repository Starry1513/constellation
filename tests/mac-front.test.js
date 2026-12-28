const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const mac = require('../lib/mac');

test('lib/mac 导出窗口置顶与前台打开能力', async () => {
  assert.equal(typeof mac.bringPidToFront, 'function');
  assert.equal(typeof mac.openFront, 'function');
  assert.equal(typeof mac.defaultBrowserBundle, 'function');
  assert.equal(mac.bringPidToFront(0), false);
  assert.equal(mac.bringPidToFront(-1), false);
  assert.equal(mac.openFront(''), false);
  if (process.platform === 'darwin') {
    const bid = await mac.defaultBrowserBundle();
    assert.equal(typeof bid, 'string');
  }
});

test('投屏、单应用独立窗口与电脑接力均在 macOS 上自动置顶窗口', () => {
  const adbSrc = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'link', 'adb.js'), 'utf8');
  const hoSrc = fs.readFileSync(path.join(__dirname, '..', 'adapters', 'plugin', 'handoff.js'), 'utf8');
  const calls = adbSrc.match(/mac\.bringPidToFront\(pid\)/g) || [];
  assert.equal(calls.length, 2, 'mirror 与 mirrorApp 均需调用 mac.bringPidToFront(pid)');
  assert.match(hoSrc, /mac\.openFront\(targetUrl\)/);
});
