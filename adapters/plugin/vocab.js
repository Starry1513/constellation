// 能力：vocab（单词复习）。把欧路词典的生词本（含"每日英语听力"存的单词卡和原句）收进群星，
// 按间隔重复（类似 Anki 的 SM-2）排出每天该复习的词，到点提醒。
//  · 同步：vocab/eudic_sync.py 只读欧路本地的 study.db（启动时一次，之后每 3 小时；面板上也能手动点）
//  · 释义：vocab/dict-lite.tsv.gz（ECDICT 开源词典里的常用词 + 你生词本里查得到的词）
//  · 复习页：/vocab.html（电脑）或 /vocab?k=口令（平板、手机在家里 Wi-Fi 或 Tailscale 里都能开）
//  · 提醒：每天设定的时间（默认 9:30、20:30），有要复习的词就弹 Windows 通知 + 用 KDE Connect 推到平板和手机
// 数据：data/vocab.json（每个词的复习进度、设置、每日记录），都在你自己电脑上；不会改欧路的任何文件。
const Adapter = require('../../lib/adapter');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;
const MIN = 60e3, DAY = 864e5;
const LEARN_STEPS = [1 * MIN, 10 * MIN];          // 新词 / 忘了的词：1 分钟后、10 分钟后再见一次
const DEF = { newPerDay: 20, order: 'newest', remind: ['09:30', '20:30'], notifyPc: true, notifyDevices: ['pad', 'phone'], dayStartHour: 4,
  autoSync: { pad: true, pc: true, at: '04:30' } };   // 每天自动让平板、电脑上的欧路各同步一次

class VocabAdapter extends Adapter {
  constructor() { super('vocab', ['vocab']); this.dict = null; this.syncing = false; this.lastSync = null; this.syncErr = ''; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'vocab');
    this.file = path.join(hub.root, 'data', 'vocab.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = null; }
    if (!this.db) this.db = { cards: {}, settings: {}, days: {}, reminded: {} };
    this.db.settings = Object.assign({}, DEF, this.db.settings || {});
    this.db.settings.autoSync = Object.assign({}, DEF.autoSync, this.db.settings.autoSync || {});
    setTimeout(() => this.sync().catch(() => {}), 3000);
    setInterval(() => this.sync().catch(() => {}), 3 * 3600e3);
    setInterval(() => this.remindTick(), 30e3);
    this.db.auto = this.db.auto || {};
    setInterval(() => this.autoTick().catch(() => {}), 5 * 60e3);
  }

  S() { return this.db.settings; }
  save() { clearTimeout(this.saveT); this.saveT = setTimeout(() => this.saveNow(), 400); }
  saveNow() { try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.db)); fs.renameSync(t, this.file); } catch (e) {} }

  // "今天"从凌晨 4 点算起（熬夜复习不会算到第二天）
  dayKey(t) { const d = new Date((t || Date.now()) - this.S().dayStartHour * 3600e3); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  endOfDay() { const d = new Date(Date.now() - this.S().dayStartHour * 3600e3); d.setHours(24 + this.S().dayStartHour, 0, 0, 0); return d.getTime(); }
  today() { const k = this.dayKey(); return this.db.days[k] || (this.db.days[k] = { new: 0, rev: 0, again: 0, ms: 0 }); }

  /* ---------- 词典 ---------- */
  loadDict() {
    if (this.dict) return this.dict;
    const m = new Map();
    try {
      const txt = zlib.gunzipSync(fs.readFileSync(path.join(this.dir, 'dict-lite.tsv.gz'))).toString('utf8');
      for (const line of txt.split('\n')) { if (!line) continue; const a = line.split('\t'); const k = a[0].toLowerCase(); if (!m.has(k)) m.set(k, a); }
    } catch (e) {}
    return (this.dict = m);
  }
  lookup(word) {
    const D = this.loadDict(), w = String(word || '').trim().toLowerCase();
    let e = D.get(w);
    const cands = [];
    if (!e) for (const [suf, rep] of [['ies', 'y'], ['ied', 'y'], ['es', ''], ['s', ''], ['ed', ''], ['ed', 'e'], ['ing', ''], ['ing', 'e'], ["'s", '']]) if (w.endsWith(suf)) cands.push(w.slice(0, -suf.length) + rep);
    for (const c of cands) { if (e) break; e = D.get(c); }
    if (!e) return null;
    const lemma = (/(?:^|\/)0:([^/]+)/.exec(e[3] || '') || [])[1];
    const L = lemma && D.get(lemma.toLowerCase());
    return { ph: e[1] || (L && L[1]) || '', zh: e[2] || '', lemma: lemma && lemma.toLowerCase() !== w ? lemma : undefined, lemmaZh: L && L[2] && L[2] !== e[2] ? L[2] : undefined };
  }

  /* ---------- 从欧路同步 ---------- */
  python() {
    const venv = path.join(this.hub.root, 'caption', '.venv', WIN ? 'Scripts\\python.exe' : 'bin/python');
    return fs.existsSync(venv) ? venv : (WIN ? 'py' : 'python3');
  }
  eudicDir() { return this.S().eudicDir || path.join(process.env.APPDATA || '', 'Francochinois', 'eudic'); }
  sync() {
    if (this.syncing) return Promise.resolve('正在同步');
    this.syncing = true;
    return new Promise((ok, no) => {
      const p = spawn(this.python(), [path.join(this.dir, 'eudic_sync.py'), this.eudicDir()], { windowsHide: true, env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
      let out = '', err = '';
      p.stdout.on('data', d => out += d); p.stderr.on('data', d => err += d);
      p.on('error', e => { this.syncing = false; this.syncErr = e.message; no(e); });
      p.on('close', code => {
        this.syncing = false;
        try {
          if (code) throw new Error((err.trim().split('\n').pop() || '退出码 ' + code).slice(0, 200));
          const r = this.merge(JSON.parse(out).words);
          this.lastSync = Date.now(); this.syncErr = ''; this.save();
          ok(r.added ? '从欧路新收进 ' + r.added + ' 个词（共 ' + r.total + '）' : '欧路生词本没有新词（共 ' + r.total + '）');
        } catch (e) { this.syncErr = e.message; no(e); }
      });
    });
  }
  merge(list) {
    const C = this.db.cards, seen = new Set();
    let added = 0;
    for (const w of list) {
      const k = String(w.word || '').trim().toLowerCase(); if (!k) continue;
      seen.add(k);
      let c = C[k];
      if (!c) { c = C[k] = { word: w.word.trim(), srs: { state: 'new' } }; added++; }
      c.added = w.added; c.star = w.star; c.context = w.context || undefined; c.cards = w.cards || undefined; delete c.gone;
      if (c.zh == null || c.autoZh) { const d = this.lookup(c.word); if (d) Object.assign(c, d, { autoZh: true }); }
    }
    for (const [k, c] of Object.entries(C)) if (!seen.has(k) && !c.mine) c.gone = true;   // 欧路里删了的词不再排进复习
    return { added, total: Object.values(C).filter(c => !c.gone).length };
  }

  // 从别处（群星音乐的歌词）加进来的词：标 mine，欧路同步时不会被当成“已删除”
  addMine(o) {
    const w = String((o || {}).word || '').trim(), k = w.toLowerCase();
    if (!/^[a-z][a-z'\-]*$/.test(k)) throw new Error('只能加英文单词');
    const C = this.db.cards; let c = C[k], added = false;
    if (!c) { c = C[k] = { word: w, srs: { state: 'new' }, mine: true, added: Date.now() }; added = true; const d = this.lookup(w); if (d) Object.assign(c, d, { autoZh: true }); if (!c.zh && o.zh) c.zh = String(o.zh).slice(0, 500); }
    delete c.gone;
    if (o.context) { c.context = c.context || String(o.context).slice(0, 300); c.from = o.src || c.from; }
    this.save();
    return { added, word: c.word, zh: c.zh || '' };
  }

  /* ---------- 间隔重复 ---------- */
  live() { return Object.entries(this.db.cards).filter(([, c]) => !c.gone && !c.suspended); }
  counts() {
    const now = Date.now(), eod = this.endOfDay(), T = this.today();
    let learn = 0, due = 0, fresh = 0, mature = 0;
    for (const [, c] of this.live()) {
      const s = c.srs;
      if (s.state === 'new') fresh++;
      else if (s.state === 'learn' && s.due <= eod) learn++;
      else if (s.state === 'review' && s.due <= eod) due++;
      if (s.state === 'review' && s.ivl >= 21) mature++;
    }
    const newLeft = Math.max(0, Math.min(fresh, this.S().newPerDay - T.new));
    return { learn, due, newLeft, fresh, mature, total: this.live().length, doneToday: T.new + T.rev, todo: learn + due + newLeft };
  }
  queue(n) {
    const now = Date.now(), eod = this.endOfDay(), L = this.live();
    const learn = L.filter(([, c]) => c.srs.state === 'learn' && c.srs.due <= now + 20e3).sort((a, b) => a[1].srs.due - b[1].srs.due);
    const due = L.filter(([, c]) => c.srs.state === 'review' && c.srs.due <= eod).sort((a, b) => a[1].srs.due - b[1].srs.due);
    let fresh = L.filter(([, c]) => c.srs.state === 'new');
    const ord = this.S().order;
    fresh.sort(ord === 'oldest' ? (a, b) => (a[1].added || 0) - (b[1].added || 0) : ord === 'random' ? () => Math.random() - 0.5 : (a, b) => (b[1].added || 0) - (a[1].added || 0));
    fresh = fresh.slice(0, Math.max(0, this.S().newPerDay - this.today().new));
    // 学习中的先来，然后复习和新词交错（每 4 个复习插 1 个新词）
    const out = [...learn], R = [...due], N = [...fresh];
    while ((R.length || N.length) && out.length < n) { for (let i = 0; i < 4 && R.length; i++) out.push(R.shift()); if (N.length) out.push(N.shift()); }
    // 还有在等 10 分钟的学习卡：告诉界面多久后回来
    const wait = L.filter(([, c]) => c.srs.state === 'learn' && c.srs.due > now + 20e3).map(([, c]) => c.srs.due).sort()[0];
    return { items: out.slice(0, n).map(([k, c]) => this.view(k, c)), next: wait || null };
  }
  view(k, c) {
    const s = c.srs;
    return { key: k, word: c.word, ph: c.ph, zh: c.zh, lemma: c.lemma, lemmaZh: c.lemmaZh, context: c.context, cards: c.cards, star: c.star, added: c.added,
      state: s.state, ivl: s.ivl, reps: s.reps || 0, lapses: s.lapses || 0, preview: this.preview(s) };
  }
  // 四个按钮各自"下次见"的时间，显示在按钮上
  preview(s) { const o = {}; for (const g of [1, 2, 3, 4]) o[g] = this.next(Object.assign({}, s), g, true).due - Date.now(); return o; }
  next(s, g, dry) {
    const now = Date.now();
    s.ease = s.ease || 2.5; s.reps = (s.reps || 0) + 1;
    const fuzz = d => dry ? d : Math.round(d * (0.95 + Math.random() * 0.1));
    if (s.state === 'new' || s.state === 'learn') {
      let step = s.state === 'new' ? 0 : (s.step || 0);
      if (g === 1) { s.state = 'learn'; s.step = 0; s.due = now + LEARN_STEPS[0]; }
      else if (g === 2) { s.state = 'learn'; s.step = step; s.due = now + Math.max(LEARN_STEPS[step] * 1.5, LEARN_STEPS[0] * 2); }
      else if (g === 3) {
        step = s.state === 'new' ? 1 : step + 1;
        if (step < LEARN_STEPS.length) { s.state = 'learn'; s.step = step; s.due = now + LEARN_STEPS[step]; }
        else { s.state = 'review'; s.ivl = s.relearn ? Math.max(1, s.ivl || 1) : 1; s.due = now + fuzz(s.ivl * DAY); delete s.step; delete s.relearn; }
      } else { s.state = 'review'; s.ivl = s.relearn ? Math.max(2, (s.ivl || 1) * 1.5) : 4; s.due = now + fuzz(s.ivl * DAY); delete s.step; delete s.relearn; }
    } else {
      const late = Math.max(0, (now - (s.due || now)) / DAY);
      if (g === 1) { s.lapses = (s.lapses || 0) + 1; s.ease = Math.max(1.3, s.ease - 0.2); s.ivl = Math.max(1, Math.round(s.ivl * 0.3)); s.state = 'learn'; s.step = 1; s.relearn = true; s.due = now + LEARN_STEPS[1]; }
      else if (g === 2) { s.ease = Math.max(1.3, s.ease - 0.15); s.ivl = Math.max(s.ivl + 1, s.ivl * 1.2); s.due = now + fuzz(s.ivl * DAY); }
      else if (g === 3) { s.ivl = Math.max(s.ivl + 1, (s.ivl + late / 2) * s.ease); s.due = now + fuzz(s.ivl * DAY); }
      else { s.ease += 0.15; s.ivl = Math.max(s.ivl + 2, (s.ivl + late) * s.ease * 1.3); s.due = now + fuzz(s.ivl * DAY); }
      s.ivl = Math.min(Math.round(s.ivl * 10) / 10, 3650);
    }
    s.last = now;
    return s;
  }
  grade(key, g, ms) {
    try { const st = this.hub.adapter('study'); if (st && st.pulse) st.pulse(null, '背单词'); } catch (e) {}
    const c = this.db.cards[key]; if (!c) throw new Error('没有这个词');
    g = Math.min(4, Math.max(1, +g || 3));
    const T = this.today(), wasNew = c.srs.state === 'new';
    c.srs = this.next(Object.assign({}, c.srs), g);
    if (wasNew) T.new++; else T.rev++;
    if (g === 1) T.again++;
    T.ms += Math.min(+ms || 0, 120e3);
    (c.log = c.log || []).push([Date.now(), g]); if (c.log.length > 30) c.log.splice(0, c.log.length - 30);
    this.save();
    return { srs: c.srs, counts: this.counts() };
  }

  /* ---------- 提醒 ---------- */
  remindTick() {
    const S = this.S(), now = new Date(), hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    for (const t of S.remind || []) {
      const k = this.dayKey() + ' ' + t;
      if (this.db.reminded[k]) continue;
      if (hm < t || hm > t.slice(0, 3) + String(Math.min(59, +t.slice(3) + 15)).padStart(2, '0')) continue;  // 只在设定时间后 15 分钟内补发
      this.db.reminded[k] = 1;
      for (const old of Object.keys(this.db.reminded)) if (old < this.dayKey(Date.now() - 7 * DAY)) delete this.db.reminded[old];
      this.save();
      const n = this.counts();
      if (n.todo > 0) this.notify('该背单词啦：' + (n.due + n.learn) + ' 个复习' + (n.newLeft ? '，' + n.newLeft + ' 个新词' : '')).catch(() => {});
    }
  }
  async notify(msg) {
    const S = this.S(), port = ((this.hub.cfg || {}).http || {}).port || 8787, sent = [];
    if (S.notifyPc && WIN) { this.toast('群星 · 单词复习', msg, 'http://127.0.0.1:' + port + '/vocab.html'); sent.push('电脑'); }
    for (const id of S.notifyDevices || []) {
      try { await this.hub.action('starlink', 'ping', { device: id, msg: '群星 · ' + msg }); sent.push(id); } catch (e) { try { await this.hub.action('kde', 'ping', { device: id, msg: '群星 · ' + msg }); sent.push(id); } catch (e2) {} }
    }
    return sent.length ? '已提醒：' + sent.join('、') : '没有能提醒的设备';
  }
  toast(title, body, url) {
    if (MAC) return mac.notify(title, body, url);
    const xe = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    const xml = `<toast launch="${xe(url)}" activationType="protocol"><visual><binding template="ToastGeneric"><text>${xe(title)}</text><text>${xe(body)}</text></binding></visual><actions><action content="开始复习" activationType="protocol" arguments="${xe(url)}"/></actions></toast>`;
    const ps = "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];" +
      "$x.LoadXml($env:STARRY_TOAST);$t=[Windows.UI.Notifications.ToastNotification]::new($x);" +
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)";
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, env: Object.assign({}, process.env, { STARRY_TOAST: xml }) });
    p.on('error', () => {});
  }

  async probe() {
    const port = ((this.hub.cfg || {}).http || {}).port || 8787, tok = require('../../lib/marks').token();
    const lan = require('../../lib/probe').lanNets().map(n => n.address).filter(ip => /^(192\.168\.|10\.)/.test(ip))[0];
    const self = this.hub.devices.find(d => d.self), ts = self && this.hub.get(self.id, 'tailscale', 'ip');
    const links = [lan && 'http://' + lan + ':' + port + '/vocab?k=' + tok, ts && 'http://' + ts + ':' + port + '/vocab?k=' + tok].filter(Boolean);
    return { _note: { counts: this.counts(), settings: this.S(), syncing: this.syncing, lastSync: this.lastSync, syncErr: this.syncErr, week: this.week(), links, auto: this.db.auto } };
  }
  week() { const o = []; for (let i = 6; i >= 0; i--) { const k = this.dayKey(Date.now() - i * DAY); const d = this.db.days[k] || {}; o.push({ day: k, n: (d.new || 0) + (d.rev || 0), min: Math.round((d.ms || 0) / 60e3) }); } return o; }

  settings(o) {
    const S = this.S();
    if (o.newPerDay != null) S.newPerDay = Math.max(0, Math.min(200, Math.round(+o.newPerDay) || 0));
    if (o.order && ['newest', 'oldest', 'random'].includes(o.order)) S.order = o.order;
    if (o.remind != null) S.remind = (Array.isArray(o.remind) ? o.remind : String(o.remind).split(/[,，\s]+/)).map(s => String(s).trim()).filter(s => /^\d{1,2}:\d{2}$/.test(s)).map(s => s.padStart(5, '0')).sort();
    if (o.notifyPc != null) S.notifyPc = !!o.notifyPc;
    if (o.notifyDevices != null) S.notifyDevices = (Array.isArray(o.notifyDevices) ? o.notifyDevices : String(o.notifyDevices).split(/[,，\s]+/)).filter(Boolean);
    this.save(); return '已保存';
  }

  /* ---------- 让设备上的欧路自己同步（平板 + 电脑） ---------- */
  // 每 5 分钟看一眼：到了设定时间（默认 04:30）之后、今天还没同步成功、而且设备没人在用，就做一次。
  async autoTick() {
    const A = this.S().autoSync || {}, now = new Date();
    const hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
    const day = this.dayKey(), due = k => A[k] && hm >= (A.at || '04:30') && (this.db.auto[k] || {}).day !== day && !(this['busy_' + k]);
    if (due('pad')) await this.padSync(false).catch(e => this.autoNote('pad', '没做成：' + e.message));
    if (due('pc')) await this.pcSync(false).catch(e => this.autoNote('pc', '没做成：' + e.message));
  }
  autoNote(k, msg, ok) {
    const o = this.db.auto[k] = Object.assign({}, this.db.auto[k], { msg, at: Date.now() });
    if (ok) { o.day = this.dayKey(); o.ok = Date.now(); }
    this.save(); return msg;
  }

  // 平板：经 adb 转发到 Play Trigger 控制接口（按文字点），打开欧路 → 账号 → 点「上次同步时间」
  async ctl(serial, p) {
    const { run } = require('../../lib/run'), http = require('http');
    const get = () => new Promise((ok, no) => {
      const r = http.get({ host: '127.0.0.1', port: 18221, path: encodeURI(p), timeout: 20000 }, res => { let b = ''; res.on('data', d => b += d); res.on('end', () => { try { ok(JSON.parse(b)); } catch (e) { no(new Error('控制接口回了看不懂的东西')); } }); });
      r.on('error', no); r.on('timeout', () => { r.destroy(new Error('控制接口超时')); });
    });
    try { return await get(); }
    catch (e) { await run(this.hub.tool('adb'), ['-s', serial, 'forward', 'tcp:18221', 'localabstract:playtrigger_ctl'], { timeoutMs: 8000 }); return get(); }
  }
  async padSync(manual) {
    const k = 'pad'; if (this.busy_pad) return '平板正在同步';
    const adb = this.hub.adapter('adb'), serial = adb && adb.serialFor('pad');
    if (!serial) throw new Error('平板现在连不上 adb');
    this.busy_pad = true;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const { run } = require('../../lib/run');
    let woke = false;
    try {
      const st = await this.ctl(serial, '/state');
      if (!st.ok) throw new Error('Play Trigger 控制没开');
      // 自动的时候不打扰：屏幕亮着、而且前台不是桌面 / 欧路 = 有人在用，等下次
      if (!manual && st.screenOn && !/launcher|eudic/i.test(st.pkg || '')) return this.autoNote(k, '平板正在用，稍后再同步');
      if (!st.screenOn) { await this.ctl(serial, '/wake'); woke = true; await sleep(1500); }
      await this.ctl(serial, '/launch?pkg=com.eusoft.eudic'); await sleep(3500);
      let ui = await this.ctl(serial, '/ui');
      if (/Dialog/.test(ui.cls || '')) { await this.ctl(serial, '/key?k=back'); await sleep(1500); }
      await this.ctl(serial, '/click?desc=账号&exact=1'); await sleep(2000);
      const synTime = u => ((u.nodes || []).find(n => n.id === 'syn_time') || {}).text || '';
      const before = synTime(await this.ctl(serial, '/ui'));
      const c = await this.ctl(serial, '/click?text=上次同步时间&exact=1');
      if (!c.ok) throw new Error('在欧路里找不到「上次同步时间」');
      let after = before;
      for (let i = 0; i < 15 && after === before; i++) { await sleep(2000); after = synTime(await this.ctl(serial, '/ui')); }
      await this.ctl(serial, '/key?k=home');
      if (after === before) throw new Error('点了同步，但同步时间没变（' + before + '）');
      return this.autoNote(k, '平板欧路已同步：' + after, true);
    } finally {
      if (woke) await run(this.hub.tool('adb'), ['-s', serial, 'shell', 'input', 'keyevent', '223'], { timeoutMs: 8000 }).catch(() => {});
      this.busy_pad = false;
    }
  }

  // 电脑：欧路开着"自动同步"（启动时会同步）。电脑没人用时把欧路正常关掉再打开，等它同步完，再把生词本收进群星。
  eudicExe() { return this.S().eudicExe || 'D:\\program files\\eudic\\eudic.exe'; }
  lastPcSync() {
    try { const m = /LastSyncTime=(\S+ \S+)/.exec(fs.readFileSync(path.join(this.eudicDir(), 'config.ini'), 'utf8')); return m ? m[1] : ''; } catch (e) { return ''; }
  }
  async pcSync(manual) {
    const k = 'pc'; if (this.busy_pc) return '电脑正在同步';
    if (!WIN) throw new Error('只在 Windows 上做');
    const { run } = require('../../lib/run');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const st = this.hub.adapter('study'), fg = st && st.fg;
    if (!manual && fg && (fg.i || 0) < 600) return this.autoNote(k, '电脑正在用，稍后再同步');
    if (!manual && fg && /eudic/i.test(fg.p || '')) return this.autoNote(k, '欧路在前台，稍后再同步');
    if (!fs.existsSync(this.eudicExe())) throw new Error('找不到欧路：' + this.eudicExe());
    this.busy_pc = true;
    try {
      const before = this.lastPcSync();
      const running = (await run('tasklist', ['/FI', 'IMAGENAME eq eudic.exe', '/NH'], { timeoutMs: 8000 })).out.toLowerCase().includes('eudic.exe');
      if (running) {
        await run('taskkill', ['/IM', 'eudic.exe'], { timeoutMs: 8000 });          // 不加 /F：让它自己正常退出、写完数据
        for (let i = 0; i < 10; i++) { await sleep(1000); if (!(await run('tasklist', ['/FI', 'IMAGENAME eq eudic.exe', '/NH'], { timeoutMs: 8000 })).out.toLowerCase().includes('eudic.exe')) break; }
        if ((await run('tasklist', ['/FI', 'IMAGENAME eq eudic.exe', '/NH'], { timeoutMs: 8000 })).out.toLowerCase().includes('eudic.exe')) throw new Error('欧路没能正常关掉，这次跳过（不强制关）');
      }
      spawn(this.eudicExe(), [], { cwd: path.dirname(this.eudicExe()), detached: true, stdio: 'ignore' }).unref();
      let after = before;
      for (let i = 0; i < 36 && after === before; i++) { await sleep(5000); after = this.lastPcSync(); }
      await this.sync().catch(() => {});
      if (after === before) throw new Error('欧路打开了，但 3 分钟内没看到同步时间变化（' + (before || '无记录') + '）');
      return this.autoNote(k, '电脑欧路已同步：' + after + '，生词本已收进群星', true);
    } finally { this.busy_pc = false; }
  }

  actions() {
    return {
      sync: async () => this.sync(),
      padSync: async () => this.padSync(true),
      pcSync: async () => this.pcSync(true),
      notifyTest: async () => this.notify('这是一条测试提醒（' + this.counts().todo + ' 个词待复习）'),
      settings: async (o) => this.settings(o || {}),
      open: async () => { const port = ((this.hub.cfg || {}).http || {}).port || 8787; if (MAC) mac.open('http://127.0.0.1:' + port + '/vocab.html'); else spawn('cmd', ['/c', 'start', '', 'http://127.0.0.1:' + port + '/vocab.html'], { windowsHide: true, detached: true }); return '已打开复习页'; }
    };
  }

  // 复习页用的接口（不走 /api/action：平板、手机在局域网里也要能用，靠口令）
  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/vocab/next') return Object.assign({ counts: this.counts() }, this.queue(Math.min(50, +u.searchParams.get('n') || 10)));
    if (p === '/api/vocab/grade') return this.grade(body.key, body.g, body.ms);
    if (p === '/api/vocab/edit') {
      const c = this.db.cards[body.key]; if (!c) throw new Error('没有这个词');
      if (body.zh != null) { c.zh = String(body.zh).slice(0, 2000); c.autoZh = false; }
      if (body.suspend != null) c.suspended = !!body.suspend;
      this.save(); return { ok: true };
    }
    if (p === '/api/vocab/stats') return { counts: this.counts(), week: this.week(), settings: this.S() };
    if (p === '/api/vocab/sync') return { msg: await this.sync() };
    if (p === '/api/vocab/lookup') { const r = this.lookup(u.searchParams.get('w')); return r || { zh: '' }; }
    if (p === '/api/vocab/add') return this.addMine(body);
    throw new Error('not found');
  }
}

module.exports = VocabAdapter;
