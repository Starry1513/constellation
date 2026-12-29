// 英语标记收件箱：看视频 / 读东西时点一下"猜"或"查"，先记下来，周末一起总结。
// 来源：油猴脚本（YouTube，电脑 Chrome + 平板 Firefox）、实时字幕（电脑任何软件，Ctrl+Alt+G / Ctrl+Alt+L）。
// 存在 data/marks.json（一个数组，按 id 去重）。kind：G = 猜猜看（后面再说），L = 查过了。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let ROOT, FILE, TOKF, hubRef;
function init(root, hub) { ROOT = root; hubRef = hub; FILE = path.join(root, 'data', 'marks.json'); TOKF = path.join(root, 'data', 'marks_token.txt'); }
function load() { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { return []; } }
function save(a) { const t = FILE + '.tmp'; fs.writeFileSync(t, JSON.stringify(a, null, 1)); fs.renameSync(t, FILE); }
function token() {
  try { const t = fs.readFileSync(TOKF, 'utf8').trim(); if (t) return t; } catch (e) {}
  const t = crypto.randomBytes(12).toString('base64url'); fs.writeFileSync(TOKF, t); return t;
}

// 实时字幕在跑的话，把标记那一刻前 20 秒到后 3 秒的定稿句子附上（任何软件都适用）
function captionContext(at) {
  const cap = hubRef && hubRef.adapter && hubRef.adapter('caption');
  if (!cap || !cap.lines || !cap.lines.length) return null;
  const L = cap.lines.filter(l => l.at >= at - 20000 && l.at <= at + 3000).map(l => ({ at: l.at, text: l.text }));
  if (cap.partial && Date.now() - at < 4000) L.push({ at: Date.now(), text: cap.partial, partial: true });
  return L.length ? { app: cap.cfg && cap.cfg.source === 'app' ? cap.cfg.app : '全部声音', lines: L } : null;
}

function clean(m) {
  const s = (v, n) => v == null ? undefined : String(v).slice(0, n);
  const o = {
    id: s(m.id, 64) || crypto.randomBytes(8).toString('hex'),
    kind: m.kind === 'L' ? 'L' : 'G',
    src: s(m.src, 20) || 'web',
    device: s(m.device, 40),
    at: +m.at || Date.now(),
    url: s(m.url, 500), title: s(m.title, 300), videoId: s(m.videoId, 20),
    t: m.t == null ? undefined : Math.round(+m.t * 10) / 10,
    lang: s(m.lang, 20),
    text: s(m.text, 2000),            // 选中的字 / 屏幕上正显示的字幕
    note: s(m.note, 1000),            // 自己写的猜测或查到的意思
    ctx: Array.isArray(m.ctx) ? m.ctx.slice(0, 20).map(c => ({ t: Math.round(+c.t * 10) / 10, text: String(c.text || '').slice(0, 500), zh: c.zh ? String(c.zh).slice(0, 500) : undefined, hit: !!c.hit })) : undefined
  };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

function add(list) {
  const all = load(), byId = new Map(all.map((m, i) => [m.id, i]));
  let added = 0, updated = 0;
  for (const raw of list) {
    const m = clean(raw);
    if (!m.ctx || !m.ctx.length) { const c = captionContext(m.at); if (c) m.live = c; }
    if (byId.has(m.id)) { const i = byId.get(m.id); all[i] = Object.assign({}, all[i], m, { reviewed: all[i].reviewed }); updated++; }
    else { m.got = Date.now(); byId.set(m.id, all.length); all.push(m); added++; }
  }
  save(all);
  // 群星学习：标记 = 这台设备正在学英语
  try { const st = hubRef && hubRef.adapter('study'); if (st && added) st.pulse((list[0] || {}).device || null, '标记'); } catch (e) {}
  return { added, updated, total: all.length };
}

function body(req, max) {
  return new Promise((ok, no) => { let b = ''; req.on('data', c => { b += c; if (b.length > max) { no(new Error('太大')); req.destroy(); } }); req.on('end', () => ok(b)); });
}
const lanIp = a => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a);
const ipOf = req => String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
function cors(req, res) {
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Starry-Token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

// 返回 true = 这个请求归我处理了
async function route(req, res, { allowed, json, hubAddrs, clientIp }) {
  const u = new URL(req.url, 'http://x');
  const ip = clientIp ? clientIp(req) : ipOf(req);
  // 油猴脚本下载：本机 / tailnet / 家里局域网能拿（里面带口令）
  const um = u.pathname.match(/^\/marks\/(starry-marks|starry-watch|starry-youtube)\.user\.js$/);
  if (um) {
    if (!allowed(ip) && !lanIp(ip)) { res.writeHead(403); res.end(); return true; }
    let s = fs.readFileSync(path.join(ROOT, 'marks', um[1] + '.user.js'), 'utf8');
    let hubs = hubAddrs(req).map(h => /^https?:\/\//i.test(h) ? h : 'http://' + h);
    if (/^(127\.|::1)/.test(ip)) hubs = ['http://127.0.0.1:8787', ...hubs.filter(h => !/127\.0\.0\.1/.test(h))];
    // Tampermonkey 对没写在 @connect 里的地址会弹窗问一次，所以把每个群星地址都写进去
    s = s.replace('// @connect      *', hubs.map(h => '// @connect      ' + h.replace(/^https?:\/\//, '').replace(/:\d+$/, '')).join('\n') + '\n// @connect      *');
    s = s.replace("'__HUBS__'", JSON.stringify(hubs)).replace('__TOKEN__', token()).split('__SELFURL__').join(hubs[0] + '/marks/' + um[1] + '.user.js');
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(s); return true;
  }
  if (!u.pathname.startsWith('/api/marks')) return false;
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return true; }
  const okTok = req.headers['x-starry-token'] === token() || u.searchParams.get('token') === token();
  if (!okTok && !(allowed(ip) && (req.method === 'GET' || req.headers['x-starry'] === '1'))) { json(res, 401, { ok: false, error: '口令不对' }); return true; }
  try {
    if (u.pathname === '/api/marks' && req.method === 'GET') {
      const since = +u.searchParams.get('since') || 0;
      json(res, 200, { ok: true, marks: load().filter(m => m.at >= since) }); return true;
    }
    if (u.pathname === '/api/marks' && req.method === 'POST') {
      const b = JSON.parse(await body(req, 2e6) || '{}');
      json(res, 200, Object.assign({ ok: true }, add(Array.isArray(b.marks) ? b.marks : [b]))); return true;
    }
    // 群星学习：网页上正在看的视频（平台、UP 主、标题），油猴脚本「群星 · 在看什么 / YouTube 嵌入式学习」每 15 秒报一次
    if (u.pathname === '/api/marks/watch' && req.method === 'POST') {
      const b = JSON.parse(await body(req, 2e4) || '{}'), st = hubRef && hubRef.adapter('study');
      const dev = String(b.device || 'pc').slice(0, 20);
      json(res, 200, st && st.watch ? st.watch.webReport(b, dev) : { ok: false, error: '学习计时没开' }); return true;
    }
    // 群星学习嵌入式面板（YouTube 油猴脚本）：读当前学习计时、科目、待复习数与本视频笔记本记录；支持开始/停止计时与频道判别
    if (u.pathname === '/api/marks/study' && req.method === 'GET') {
      const st = hubRef && hubRef.adapter && hubRef.adapter('study');
      const nb = hubRef && hubRef.adapter && hubRef.adapter('notebook');
      const vc = hubRef && hubRef.adapter && hubRef.adapter('vocab');
      const vid = String(u.searchParams.get('vid') || '').replace(/[^\w-]/g, '').slice(0, 20);
      const creator = String(u.searchParams.get('creator') || '').trim().slice(0, 120);
      const platform = String(u.searchParams.get('platform') || 'yt').slice(0, 12);
      const totals = st && st.totals ? st.totals() : {};
      const subs = st && st.db && Array.isArray(st.db.subjects)
        ? st.db.subjects.filter(s => !s.hidden).map(s => ({
          id: s.id, name: s.name, color: s.color || '#c9a7ff',
          today: (totals[s.id] && totals[s.id].today) || 0,
          week: (totals[s.id] && totals[s.id].week) || 0
        }))
        : [];
      const r = st && st.db && st.db.running;
      const rs = r && st.sub ? st.sub(r.sid) : null;
      const running = r ? { sid: r.sid, name: rs ? rs.name : '?', color: (rs && rs.color) || '#c9a7ff', mode: r.mode, start: r.start, why: r.why || '' } : null;
      const todayStudyMin = subs.reduce((a, s) => a + (s.today || 0), 0);
      let creatorRule = null;
      if (creator && st && st.watch && st.watch.db && st.watch.db.creators) {
        const key = platform + ':' + creator.toLowerCase();
        creatorRule = st.watch.db.creators[key] || null;
      }
      let nbItem = null;
      if (vid && nb && Array.isArray(nb.items)) {
        const it = nb.items.find(x => !x.draft && x.url && x.url.includes(vid));
        if (it) {
          nbItem = {
            id: it.id, title: it.title || '', author: it.author || '', note: it.note || '',
            status: it.status, nSub: Array.isArray(it.transcript) ? it.transcript.length : 0,
            stars: Array.isArray(it.stars) ? it.stars : [],
            expressions: Array.isArray(it.expressions) ? it.expressions.slice(0, 40) : [],
            lineAi: it.lineAi || {},
            hasAi: !!it.ai,
            aiSummary: it.ai && it.ai.summary ? String(it.ai.summary).slice(0, 600) : ''
          };
        }
      }
      const vcCounts = vc && vc.counts ? vc.counts() : null;
      const nbCards = nb && nb.reviewCards ? nb.reviewCards() : [];
      const marksAll = load();
      json(res, 200, {
        ok: true,
        studyOn: !!st,
        mode: st && st.db ? st.db.mode : 'auto',
        running,
        subjects: subs,
        todayStudyMin,
        creatorRule,
        vocab: vcCounts ? { due: vcCounts.due || 0, total: vcCounts.total || 0 } : null,
        nbReview: { due: nbCards.filter(c => c.isDue).length, total: nbCards.length },
        marksPending: marksAll.filter(m => !m.reviewed).length,
        notebook: nbItem
      });
      return true;
    }
    if (u.pathname === '/api/marks/study' && req.method === 'POST') {
      const b = JSON.parse(await body(req, 2e4) || '{}');
      const st = hubRef && hubRef.adapter && hubRef.adapter('study');
      if (!st) { json(res, 503, { ok: false, error: '学习计时适配器没开' }); return true; }
      if (b.op === 'start') {
        const sid = b.sid || (st.db.subjects.find(s => !s.hidden) || {}).id;
        if (!sid || !st.sub(sid)) throw new Error('没有这个科目');
        st.begin(sid, 'manual');
        json(res, 200, { ok: true, msg: '开始计时：' + st.sub(sid).name }); return true;
      }
      if (b.op === 'stop') {
        const m = st.stop();
        json(res, 200, { ok: true, msg: m == null ? '当前没有在计时' : (m >= 1 ? `已记录 ${m} 分钟` : '不足 1 分钟，未记入') }); return true;
      }
      if (b.op === 'mode') {
        st.db.mode = b.mode === 'manual' ? 'manual' : 'auto'; st.save();
        json(res, 200, { ok: true, msg: st.db.mode === 'auto' ? '自动识别已开启' : '已切换为手动计时' }); return true;
      }
      if (b.op === 'judgeCreator') {
        if (!st.watch || !st.watch.setCreator) throw new Error('视频判别未启用');
        const msg = st.watch.setCreator({ platform: b.platform || 'yt', creator: b.creator || '', kind: b.kind || '', sid: b.sid || '' });
        json(res, 200, { ok: true, msg: typeof msg === 'string' ? msg : '已保存频道规则' }); return true;
      }
      throw new Error('不支持的操作：' + b.op);
    }
    if (u.pathname === '/api/marks/review' && req.method === 'POST') {
      const b = JSON.parse(await body(req, 1e5) || '{}'), ids = new Set(b.ids || []), all = load();
      let n = 0;
      for (const m of all) if (ids.has(m.id)) { if (b.del) m.deleted = Date.now(); else if (b.note != null) m.note = String(b.note).slice(0, 1000); else m.reviewed = b.undo ? undefined : Date.now(); n++; }
      save(b.del ? all.filter(m => !m.deleted) : all);
      json(res, 200, { ok: true, n }); return true;
    }
    json(res, 404, { ok: false, error: 'not found' }); return true;
  } catch (e) { json(res, 400, { ok: false, error: e.message }); return true; }
}

module.exports = { init, add, route, token, load };
