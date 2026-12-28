const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');

test('群星互联保持原布局与交互不被额外区块打扰', () => {
  assert.match(html, /id="wall"/);
  assert.match(html, /id="neb"/);
  assert.match(html, /id="sky"/);
  assert.doesNotMatch(html, /id="ov-status-card"/);
  assert.doesNotMatch(html, /id="ov-widgets"/);
  const ovMatch = html.match(/<section id="overview"[\s\S]*?<\/section>/);
  assert.ok(ovMatch, 'overview section exists');
  assert.doesNotMatch(ovMatch[0], /data-dev="1"/);
});

test('星枢与扩展生态采用 V3 Bento 布局且开发者测试开关完整接入', () => {
  assert.match(html, /id="ctl-compact-bar"/);
  assert.match(html, /id="ctl-bar-perms"/);
  assert.match(html, /id="ctl-wadb-anchor"\s+class="wadb-drawer"/);
  assert.match(html, /id="eco-bento-island"/);
  assert.match(html, /id="eco-bento-study"/);
  assert.match(html, /id="eco-media-row"/);
  assert.match(html, /html:not\(\.dev-mode\)\s+\[data-dev="1"\]/);
  assert.match(html, /id="devmode"/);
  assert.match(html, /function applyDevMode\(/);
  assert.match(html, /function toggleDevMode\(/);
  assert.match(html, /toggleWadbDrawer\(true\)/);
});
