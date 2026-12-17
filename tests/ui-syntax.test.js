const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

for (const file of ['ui/index.html', 'ui/study.html']) {
  test(`${file} 内嵌脚本语法合法`, () => {
    const html = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0, `${file} 应包含 script`);
    scripts.forEach((m, idx) => {
      assert.doesNotThrow(() => new Function(m[1]), `${file} script[${idx}] 存在语法错误`);
    });
  });
}
