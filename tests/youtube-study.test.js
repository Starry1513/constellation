const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const marks = require('../lib/marks');

function mockReqRes(method, url, { headers = {}, body = '', ip = '127.0.0.1' } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = Object.assign({ host: '127.0.0.1:8787' }, headers);
  req.socket = { remoteAddress: ip };
  req.destroy = () => {};

  const out = { status: 0, headers: {}, body: '' };
  const res = {
    setHeader(k, v) { out.headers[k.toLowerCase()] = v; },
    writeHead(st, h) { out.status = st; if (h) for (const [k, v] of Object.entries(h)) out.headers[k.toLowerCase()] = v; },
    end(chunk) { if (chunk) out.body += String(chunk); out.done = true; }
  };

  setImmediate(() => {
    if (body) req.emit('data', Buffer.from(body));
    req.emit('end');
  });

  return { req, res, out };
}

test('starry-youtube.user.js 语法合法且不使用 YouTube Trusted Types 禁止的 innerHTML', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'marks', 'starry-youtube.user.js'), 'utf8');
  assert.doesNotMatch(src, /\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML\s*\(/);
  // 替换占位符后用 Function 校验 JS 语法
  const compiled = src
    .replace("'__HUBS__'", '["http://127.0.0.1:8787"]')
    .replace('__TOKEN__', 'test-tok');
  assert.doesNotThrow(() => new Function(compiled));
});

test('GET /marks/starry-youtube.user.js 自动注入中台地址、口令与 @connect', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-yt-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'marks'), { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, '..', 'marks', 'starry-youtube.user.js'),
    path.join(tmp, 'marks', 'starry-youtube.user.js')
  );
  marks.init(tmp, { adapter: () => null });

  const { req, res, out } = mockReqRes('GET', '/marks/starry-youtube.user.js');
  const handled = await marks.route(req, res, {
    allowed: () => true,
    json: (r, s, o) => { r.writeHead(s); r.end(JSON.stringify(o)); },
    hubAddrs: () => ['192.168.110.30:8787', '100.90.70.59:8787', '127.0.0.1:8787'],
  });
  assert.equal(handled, true);
  assert.equal(out.status, 200);
  assert.match(out.body, /const HUBS = \["http:\/\/127\.0\.0\.1:8787","http:\/\/192\.168\.110\.30:8787","http:\/\/100\.90\.70\.59:8787"\];/);
  assert.match(out.body, /\/\/ @connect\s+192\.168\.110\.30/);
  assert.doesNotMatch(out.body, /__TOKEN__|__HUBS__|__SELFURL__/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GET/POST /api/marks/study 支持读取学习状态、开始/停止计时与标记 YouTube 频道', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-yt2-'));
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  let savedCreator = null;
  const fakeStudy = {
    db: {
      mode: 'auto',
      running: null,
      subjects: [
        { id: 'eng', name: '英语', color: '#ffd98a', hidden: false },
        { id: 'hid', name: '隐藏', color: '#888', hidden: true },
      ],
    },
    sub(id) { return this.db.subjects.find(s => s.id === id); },
    totals() { return { eng: { today: 25, week: 120 } }; },
    begin(sid, mode) { this.db.running = { sid, mode, start: Date.now() - 60000 }; },
    stop() { this.db.running = null; return 12; },
    save() {},
    watch: {
      db: { creators: { 'yt:3blue1brown': { kind: 'study' } } },
      setCreator(o) { savedCreator = o; return '已标为学习区'; },
    },
  };
  const fakeNb = {
    items: [
      { id: 'nb1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Sample', author: '3Blue1Brown', transcript: [{ t: 1, text: 'Hello' }], stars: [1], expressions: [], lineAi: {}, ai: { summary: '重点总结' }, status: 'ok' },
    ],
    reviewCards: () => [{ isDue: true }, { isDue: false }],
  };
  const fakeVocab = { counts: () => ({ due: 7, total: 80 }) };
  marks.init(tmp, {
    adapter: (k) => (k === 'study' ? fakeStudy : k === 'notebook' ? fakeNb : k === 'vocab' ? fakeVocab : null),
  });
  const tok = marks.token();
  const json = (r, s, o) => { r.writeHead(s); r.end(JSON.stringify(o)); };

  // 未带口令且非本机被拒绝
  const unauth = mockReqRes('GET', '/api/marks/study', { ip: '192.168.1.99' });
  await marks.route(unauth.req, unauth.res, { allowed: () => false, json, hubAddrs: () => [] });
  assert.equal(unauth.out.status, 401);

  // 带口令 GET
  const get1 = mockReqRes('GET', '/api/marks/study?vid=dQw4w9WgXcQ&creator=3Blue1Brown&platform=yt', {
    ip: '192.168.1.99',
    headers: { 'x-starry-token': tok },
  });
  await marks.route(get1.req, get1.res, { allowed: () => false, json, hubAddrs: () => [] });
  assert.equal(get1.out.status, 200);
  const d1 = JSON.parse(get1.out.body);
  assert.equal(d1.ok, true);
  assert.equal(d1.todayStudyMin, 25);
  assert.equal(d1.subjects.length, 1);
  assert.equal(d1.vocab.due, 7);
  assert.equal(d1.nbReview.due, 1);
  assert.equal(d1.notebook.id, 'nb1');
  assert.equal(d1.creatorRule.kind, 'study');

  // POST start / judgeCreator / stop
  const pStart = mockReqRes('POST', '/api/marks/study', {
    ip: '192.168.1.99',
    headers: { 'x-starry-token': tok },
    body: JSON.stringify({ op: 'start', sid: 'eng' }),
  });
  await marks.route(pStart.req, pStart.res, { allowed: () => false, json, hubAddrs: () => [] });
  assert.equal(JSON.parse(pStart.out.body).ok, true);
  assert.equal(fakeStudy.db.running.sid, 'eng');

  const pJudge = mockReqRes('POST', '/api/marks/study', {
    ip: '192.168.1.99',
    headers: { 'x-starry-token': tok },
    body: JSON.stringify({ op: 'judgeCreator', platform: 'yt', creator: 'Veritasium', kind: 'study' }),
  });
  await marks.route(pJudge.req, pJudge.res, { allowed: () => false, json, hubAddrs: () => [] });
  assert.equal(savedCreator.creator, 'Veritasium');

  const pStop = mockReqRes('POST', '/api/marks/study', {
    ip: '192.168.1.99',
    headers: { 'x-starry-token': tok },
    body: JSON.stringify({ op: 'stop' }),
  });
  await marks.route(pStop.req, pStop.res, { allowed: () => false, json, hubAddrs: () => [] });
  assert.equal(fakeStudy.db.running, null);
  assert.match(JSON.parse(pStop.out.body).msg, /12 分钟/);

  fs.rmSync(tmp, { recursive: true, force: true });
});
