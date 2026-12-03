// 群星学习的纯逻辑测试：npm test（= node --test tests/）
const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
const cat = require('../lib/studycat');
const { StudyLog, dateOf } = require('../lib/studylog');
const { Journal } = require('../lib/journal');
const { usageIntervals } = require('../adapters/plugin/study.js');

const SUBS = [{ id: 'cl', name: 'Claude 开发', keywords: ['claude code', '群星', 'starry'], apps: ['claude', 'code'] },
              { id: 'en', name: '英语', keywords: ['雅思', 'english'], apps: ['com.eusoft.eudic'] }];
const R = [...cat.subjectRules(SUBS), ...cat.DEFAULT_RULES];

test('科目关键词只看窗口标题，不看包名 / App 名', () => {
  assert.strictEqual(cat.classify({ app: '群星音乐', pkg: 'com.starry.music' }, R).cat, 'neutral');
  assert.strictEqual(cat.classify({ app: 'chrome', title: '雅思口语 Part 2' }, R).sid, 'en');
});
test('程序名规则只认整段程序名 / 包名', () => {
  assert.strictEqual(cat.classify({ app: 'Code', title: 'x.py - Visual Studio Code' }, R).sid, 'cl');
  assert.strictEqual(cat.classify({ app: '欧路词典', pkg: 'com.eusoft.eudic' }, R).sid, 'en');
  assert.strictEqual(cat.classify({ app: 'chrome', title: 'Claude - 写首诗' }, R).sid, null);
});
test('包名里带 github 的漫画 App 不算编程', () => {
  assert.strictEqual(cat.classify({ app: 'Venera 漫画', pkg: 'com.github.wgh136.venera' }, R).cat, 'slack');
});
test('浏览器标题认出 B站 / YouTube / 小红书', () => {
  assert.deepStrictEqual(cat.pcVideo({ p: 'chrome', t: '雅思口语_哔哩哔哩_bilibili - Google Chrome' }), { plat: 'bili', title: '雅思口语' });
  assert.deepStrictEqual(cat.pcVideo({ p: 'msedge', t: '(3) Funny cats - YouTube - 个人 - Microsoft​ Edge' }), { plat: 'yt', title: 'Funny cats' });
  assert.strictEqual(cat.pcVideo({ p: 'Code', t: 'bilibili.js - Visual Studio Code' }), null);
});

const ev = (hms, type, pkg, inst) => `    time="2026-12-01 ${hms}" type=${type} package=${pkg} class=x instanceId=${inst}`;
test('B站从首页点进视频：首页 PAUSED 不算离开', () => {
  const txt = [ev('10:00:00', 'ACTIVITY_RESUMED', 'tv.danmaku.bili', 1), ev('10:01:00', 'ACTIVITY_RESUMED', 'tv.danmaku.bili', 2),
    ev('10:01:00', 'ACTIVITY_PAUSED', 'tv.danmaku.bili', 1), ev('10:10:00', 'ACTIVITY_PAUSED', 'tv.danmaku.bili', 2)].join('\n');
  const L = usageIntervals(txt, Date.now(), null);
  const min = L.filter(x => x.pkg === 'tv.danmaku.bili').reduce((a, x) => a + (x.t - x.f), 0) / 60e3;
  assert.strictEqual(min, 10);
});
test('熄屏结束前台；漏了「切走」的最后一段截到最后一条记录', () => {
  const txt = [ev('10:00:00', 'ACTIVITY_RESUMED', 'a.b', 1), '    time="2026-12-01 10:05:00" type=SCREEN_NON_INTERACTIVE package=android',
    ev('10:06:00', 'ACTIVITY_RESUMED', 'c.d', 2)].join('\n');
  const L = usageIntervals(txt, new Date(2026, 11, 1, 12).getTime(), 'other.app');
  // 熄屏前的 a.b 算 5 分钟；c.d 后面没有任何记录、现在前台也不是它 → 截到最后一条记录，长度 0，不算（不会一直算到 12 点）
  assert.strictEqual(L.length, 1);
  assert.strictEqual(L[0].pkg, 'a.b');
  assert.strictEqual((L[0].t - L[0].f) / 60e3, 5);
});

test('没碰设备：3 分钟起摸鱼不算，10 分钟起学习也不算；离开时选的「学习」盖回来', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slog-'));
  const L = new StudyLog(dir), t0 = new Date().setHours(9, 0, 0, 0);
  for (let i = 0; i < 40; i++) L.sample('pc', { cat: i < 20 ? 'slack' : 'study', label: i < 20 ? 'B站' : 'Code' }, t0 + i * 30e3);
  L.idle('pc', 3, t0, t0 + 20 * 60e3);
  const Rz = { seg: g => ({ cat: g.cat, sid: null, cls: 'x' }), aw: () => null };
  let d = L.day(dateOf(t0), Rz, {});
  assert.strictEqual(d.tot.slack, 0); assert.ok(d.tot.study > 9);
  L.away('pc', t0 + 30 * 60e3, t0 + 40 * 60e3, { cat: 'study', sid: 'en', label: '离开电脑时：英语' });
  d = L.day(dateOf(t0), Rz, {});
  assert.strictEqual(Math.round(d.subj.en), 10);
});

test('复盘：没完成的必须写原因', () => {
  const J = new Journal(fs.mkdtempSync(path.join(os.tmpdir(), 'jr-')));
  J.plan('2026-12-03', [{ text: '背单词' }, { text: '刷题' }]);
  assert.throws(() => J.review('2026-12-03', [{ done: true }, { done: false }], ''), /要写原因/);
  assert.strictEqual(J.progress(J.review('2026-12-03', [{ done: true }, { done: false, reason: '太晚' }], '')).done, 1);
});
