const test = require('node:test');
const assert = require('node:assert/strict');
const { mergeStudyDb, mergeWatchDb, mergeActivityDay, mergeJournalDay } = require('../lib/studysync');

test('mergeStudyDb 合并多端科目、计时记录与游标不丢失', () => {
  const local = {
    mode: 'auto',
    updatedAt: 100,
    subjects: [{ id: 's1', name: '英语' }],
    sessions: [{ sid: 's1', start: 1000, end: 2000, mode: 'manual' }],
    aw: { pad: { at: 500 } },
    awayAsk: [{ id: 'a1' }],
  };
  const remote = {
    mode: 'auto',
    updatedAt: 200,
    icsUrl: 'https://example.com/cal.ics',
    subjects: [{ id: 's1', name: '英语' }, { id: 's2', name: '算法' }],
    sessions: [
      { sid: 's1', start: 1000, end: 2000, mode: 'manual', note: '背单词' },
      { sid: 's2', start: 3000, end: 5000, mode: 'auto' },
    ],
    aw: { pad: { at: 400 }, x9: { at: 900 } },
    awayAsk: [{ id: 'a2' }],
  };

  const { db, changed } = mergeStudyDb(local, remote);
  assert.equal(changed, true);
  assert.equal(db.icsUrl, 'https://example.com/cal.ics');
  assert.deepEqual(db.subjects.map(s => s.id), ['s1', 's2']);
  assert.equal(db.sessions.length, 2);
  assert.equal(db.sessions[0].note, '背单词');
  assert.equal(db.aw.pad.at, 500);
  assert.equal(db.aw.x9.at, 900);
  assert.deepEqual(db.awayAsk.map(a => a.id), ['a1', 'a2']);
});

test('mergeWatchDb 按最新时间戳合并 UP 主与标题缓存', () => {
  const local = {
    creators: { 'bili:a': { verdict: 'study', at: 100 } },
    titles: { 'bili:t1': { verdict: 'slack', at: 300 } },
  };
  const remote = {
    creators: { 'bili:a': { verdict: 'slack', at: 200 }, 'yt:b': { verdict: 'study', at: 150 } },
    titles: { 'bili:t1': { verdict: 'study', at: 100 } },
  };
  const { db, changed } = mergeWatchDb(local, remote);
  assert.equal(changed, true);
  assert.equal(db.creators['bili:a'].verdict, 'slack');
  assert.equal(db.creators['yt:b'].verdict, 'study');
  assert.equal(db.titles['bili:t1'].verdict, 'slack');
});

test('mergeActivityDay 合并多台设备的活动片段与 aw 记录', () => {
  const local = {
    date: '2026-12-16',
    devs: {
      pc: { segs: [{ f: 100, t: 200, label: 'Code', cat: 'study' }] },
    },
  };
  const remote = {
    date: '2026-12-16',
    devs: {
      pc: { segs: [{ f: 300, t: 400, label: 'Chrome', cat: 'study' }] },
      x9: { segs: [{ f: 100, t: 200, label: '欧路词典', cat: 'study' }], aw: [{ f: 100, t: 200, pkg: 'com.eusoft.eudic' }], awAt: 500 },
    },
  };
  const { db, changed } = mergeActivityDay(local, remote);
  assert.equal(changed, true);
  assert.equal(db.devs.pc.segs.length, 2);
  assert.equal(db.devs.x9.segs.length, 1);
  assert.equal(db.devs.x9.aw.length, 1);
});

test('mergeJournalDay 优先保留已复盘或更新的计划', () => {
  const planOnly = { date: '2026-12-16', planAt: 100, items: [{ text: 'A', done: false }] };
  const reviewed = { date: '2026-12-16', planAt: 100, reviewAt: 500, items: [{ text: 'A', done: true }], improve: '不错' };
  const r = mergeJournalDay(planOnly, reviewed);
  assert.equal(r.changed, true);
  assert.equal(r.db.reviewAt, 500);
});

test('mergeStudyDb 双向合并自定义分类规则（rules）并保留最新修改', () => {
  const local = {
    subjects: [],
    sessions: [],
    rules: [{ id: 'r1', keyword: 'coursera', cat: 'study', name: ['学习', '课程'], at: 100 }],
  };
  const remote = {
    subjects: [],
    sessions: [],
    rules: [
      { id: 'r1', keyword: 'coursera', cat: 'study', name: ['学习', '网课'], at: 200 },
      { id: 'r2', keyword: 'zhihu', cat: 'slack', name: ['摸鱼'], at: 150 },
    ],
  };
  const { db, changed } = mergeStudyDb(local, remote);
  assert.equal(changed, true);
  assert.equal(db.rules.length, 2);
  assert.deepEqual(db.rules.find(x => x.id === 'r1').name, ['学习', '网课']);
  assert.deepEqual(db.rules.find(x => x.id === 'r2').name, ['摸鱼']);
});
