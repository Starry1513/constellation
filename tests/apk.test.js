const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const { apkInfo } = require('../lib/apkinfo');
const f = path.join(__dirname, '..', '..', 'starry_link', 'StarryLink_v054.apk');
test('读 APK 的包名和版本号', { skip: !fs.existsSync(f) && '没有样本 APK' }, () => {
  assert.deepStrictEqual(apkInfo(f), { package: 'com.starry.link', versionCode: 12, versionName: '0.5.4' });
});
