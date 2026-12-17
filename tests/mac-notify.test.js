const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mac = require('../lib/mac');

test('菜单栏 App 在跑时通知写入 notify.jsonl 交给原生通知中心', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-mac-'));
  try {
    assert.strictEqual(mac.appAlive(dir), false);
    assert.strictEqual(mac.queueNotify('群星学习', '测试', 'http://127.0.0.1:8787/study.html#away', dir), false);

    fs.writeFileSync(path.join(dir, 'app.pid'), String(process.pid));
    assert.strictEqual(mac.appAlive(dir), true);
    assert.strictEqual(mac.queueNotify('群星学习', '刚才离开了 10:00–10:15', 'http://127.0.0.1:8787/study.html#away', dir), true);

    const lines = fs.readFileSync(path.join(dir, 'notify.jsonl'), 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1);
    const item = JSON.parse(lines[0]);
    assert.strictEqual(item.title, '群星学习');
    assert.strictEqual(item.body, '刚才离开了 10:00–10:15');
    assert.strictEqual(item.url, 'http://127.0.0.1:8787/study.html#away');
    assert.ok(typeof item.at === 'number' && item.at > 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('app.pid 指向已退出进程时 appAlive 返回 false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-mac-dead-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.pid'), '99999999');
    assert.strictEqual(mac.appAlive(dir), false);
    assert.strictEqual(mac.queueNotify('群星', 'x', '', dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
