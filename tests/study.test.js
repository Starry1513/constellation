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

test('工作/学习支持细分（开发/英语/课程等），摸鱼统一不细分，网页按域名记录', () => {
  assert.strictEqual(cat.classify({ app: 'Antigravity', title: 'hub.js' }, cat.DEFAULT_RULES).cls, '工作/学习 > 开发');
  assert.strictEqual(cat.classify({ app: 'chrome', url: 'https://www.coursera.org/learn/ml', title: 'Machine Learning' }, cat.DEFAULT_RULES).cls, '工作/学习 > 课程');
  assert.strictEqual(cat.classify({ app: '欧路词典', pkg: 'com.eusoft.eudic' }, cat.DEFAULT_RULES).cls, '工作/学习 > 英语');
  // 所有摸鱼统一归为「摸鱼」，不细分
  assert.strictEqual(cat.classify({ app: '番茄阅读', pkg: 'com.phoenix.read' }, cat.DEFAULT_RULES).cls, '摸鱼');
  assert.strictEqual(cat.classify({ app: '小红书', pkg: 'com.xingin.xhs' }, cat.DEFAULT_RULES).cls, '摸鱼');
  assert.strictEqual(cat.classify({ app: '淘宝', pkg: 'com.taobao.taobao' }, cat.DEFAULT_RULES).cls, '摸鱼');
  assert.strictEqual(cat.pcLabel({ p: 'chrome', u: 'https://www.github.com/thtbee/nectarlink', t: '' }), 'chrome · github.com');
});

test('StudyLog.day 生成 24h 合并色带（ribbon）与深度心流指标（focus）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slog-v4-'));
  const L = new StudyLog(dir);
  const ds = dateOf();
  const [y, mo, dd] = ds.split('-').map(Number);
  const at = (h, m) => new Date(y, mo - 1, dd, h, m, 0, 0).getTime();
  // 09:00-09:20 学习（20m），09:20-09:22 短暂其他（2m，不断心流），09:22-09:37 继续学习（15m）→ 合并 35m 深度心流块
  for (let i = 0; i < 40; i++) L.sample('mac', { cat: 'study', cls: '工作/学习 > 开发', label: 'Cursor', ti: 'hub.js' }, at(9, 0) + i * 30e3);
  for (let i = 0; i < 4; i++) L.sample('mac', { cat: 'neutral', cls: '其他 > 沟通', label: '微信' }, at(9, 20) + i * 30e3);
  for (let i = 0; i < 30; i++) L.sample('mac', { cat: 'study', cls: '工作/学习 > 开发', label: 'Cursor', ti: 'study.js' }, at(9, 22) + i * 30e3);
  // 09:38 立刻切去手机摸鱼 5 分钟 → 计入 1 次学习中被摸鱼打断
  for (let i = 0; i < 10; i++) L.sample('phone', { cat: 'slack', cls: '摸鱼', label: '小红书' }, at(9, 38) + i * 30e3);
  // 21:00 纯晚间休闲摸鱼 10 分钟 → 距离上次学习超过 5 分钟，不计为学习打断
  for (let i = 0; i < 20; i++) L.sample('phone', { cat: 'slack', cls: '摸鱼', label: 'B站' }, at(21, 0) + i * 30e3);

  const Rz = { seg: g => ({ cat: g.cat, sid: null, cls: g.cls }), aw: () => null };
  const d = L.day(ds, Rz, { mac: '我的 Mac', phone: '手机' });
  assert.ok(Array.isArray(d.ribbon) && d.ribbon.length >= 3, '应生成连续色带块');
  assert.strictEqual(d.ribbon[0].cat, 'study');
  assert.strictEqual(d.focus.longestMin, 35);
  assert.strictEqual(d.focus.deepBlocks, 1);
  assert.strictEqual(d.focus.interrupts, 1);
  assert.strictEqual(d.focus.peakHour, 9);
  assert.ok(d.focus.longestSpan && d.focus.longestSpan.f === at(9, 0));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('StudyAdapter.stats 返回环比、热力图 Streak、本地洞察，且 quickClassify 就地改判立即生效', () => {
  const StudyAdapter = require('../adapters/plugin/study.js');
  const StudyWatch = require('../lib/studywatch');
  const StudyAiClassifier = require('../lib/study-ai-classify');
  const { addDays } = require('../lib/studylog');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's-ad-v4-'));
  fs.mkdirSync(path.join(dir, 'data', 'activity'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data', 'journal'), { recursive: true });

  const ad = new StudyAdapter();
  ad.hub = { root: dir, devices: [{ id: 'mac', name: '我的 Mac', self: true }], adapter: () => null };
  ad.file = path.join(dir, 'data', 'study.json');
  ad.db = { mode: 'auto', subjects: [{ id: 'en', name: '英语', color: '#8ad8ff', keywords: ['ielts'], apps: [], goalH: 5, hidden: false }], sessions: [], rules: [], aw: {}, running: null };
  ad.save = () => {};
  ad.log = new StudyLog(dir);
  ad.journal = new Journal(dir);
  ad.watch = new StudyWatch(ad.hub, ad);
  ad.aiClassifier = new StudyAiClassifier(ad);

  const today = dateOf(), yest = addDays(today, -1), day2 = addDays(today, -2);
  const putDay = (ds, studyMin, extraSegs = []) => {
    const [y, m, dd] = ds.split('-').map(Number);
    const t0 = new Date(y, m - 1, dd, 10, 0, 0, 0).getTime();
    const segs = [];
    if (studyMin > 0) segs.push({ f: t0, t: t0 + studyMin * 60e3, cat: 'study', cls: '工作/学习 > 开发', label: 'Cursor', ti: 'constellation' });
    for (const s of extraSegs) segs.push(s);
    fs.writeFileSync(ad.log.file(ds), JSON.stringify({ date: ds, devs: { mac: { segs } } }));
  };
  putDay(day2, 40);
  putDay(yest, 30);
  const [ty, tm0, td] = today.split('-').map(Number);
  const t14 = new Date(ty, tm0 - 1, td, 14, 0, 0, 0).getTime();
  putDay(today, 60, [{ f: t14, t: t14 + 20 * 60e3, cat: 'neutral', cls: '其他', label: 'chrome · docs.example.dev', url: 'https://docs.example.dev/guide', ti: 'Guide' }]);

  const st1 = ad.stats(today, 'day');
  assert.strictEqual(st1.heatmap.streak, 3, '连续 3 天 >=15 分钟应计为 3 天 Streak');
  assert.strictEqual(st1.heatmap.bestStreak, 3);
  assert.strictEqual(st1.compare.prevTot.study, 30);
  assert.strictEqual(st1.compare.avg7.days, 2);
  assert.ok(st1.insights.length >= 1, '应生成本地实时洞察');
  assert.ok(st1.workBreakdown[0].color, '学习细分应附带颜色');

  // 就地改判把 docs.example.dev 归类为「工作/学习 > 文档资料」
  const qRes = ad.quickClassify({ cat: 'study', subcat: '文档资料', label: 'chrome · docs.example.dev', url: 'https://docs.example.dev/guide' });
  assert.strictEqual(qRes.keyword, 'docs.example.dev');
  const st2 = ad.stats(today, 'day');
  assert.strictEqual(Math.round(st2.tot.study), 80, '改判后当天学习时长应立即从 60m 增至 80m');

  const wk = ad.stats(today, 'week');
  assert.strictEqual(wk.range, 'week');
  assert.ok(wk.compare && wk.compare.prevTot, '周统计应带上周对比');
  assert.ok(wk.focus && wk.focus.longestMin >= 60, '周统计应汇总最长心流');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ui/study.html 包含 V4 关键结构与 embed 返回导航', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'study.html'), 'utf8');
  assert.match(html, /class="embed-bar"/);
  assert.match(html, /class="ribbon-track"/);
  assert.match(html, /class="hm-cols"/);
  assert.match(html, /function monotonePath\(/);
  assert.match(html, /function doQuickCls\(/);
  assert.match(html, /← 统计看板/);
  assert.match(html, /\/android-koofr\.js/);
});
