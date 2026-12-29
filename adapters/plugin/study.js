// 能力：study（学习计时）。科目 = 日历里的课（自动从 .ics 课表里认出来）+ 你自己加的（英语、面试、Claude 开发…）。
// 两个档位：
//   手动：点科目的 ▶ 开始，点 ■ 结束。
//   自动：群星每 5 秒看一眼你在干什么，命中某个科目的规则就给它计时：
//     · 电脑：当前窗口的程序名 + 标题（比如标题里有 COMP3311、程序是 Code/Claude、网页是 LeetCode）
//     · 平板：前台 App（比如欧路词典 → 英语）
//     · 日历：这门课正在上课的时间段（可以按科目开关"上课时间自动算"）
//     · 电脑 1 分钟没碰键鼠就不算
//   连续命中 1 分钟才开始记，离开 3 分钟才结束（中间切出去回个消息不会断）。
// 数据：data/study.json（科目、每次学习记录、日历地址），都在你自己电脑上。
const Adapter = require('../../lib/adapter');
const ics = require('../../lib/ics');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const cat = require('../../lib/studycat');
const StudyWatch = require('../../lib/studywatch');
const { StudyLog, dateOf, addDays } = require('../../lib/studylog');
const { Journal } = require('../../lib/journal');
const { StudySync } = require('../../lib/studysync');
const { run } = require('../../lib/run');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;
const win = WIN ? require('../../lib/win') : null;
// 没碰设备（电脑键鼠 / 安卓屏幕）：3 分钟起摸鱼和其他不算、也不计时；10 分钟起学习也不算
const IDLE_SLACK = 180, IDLE_STUDY = 600;
const keep = (c, idle) => idle == null || idle < (c === 'study' ? IDLE_STUDY : IDLE_SLACK);
const START_AFTER = 60e3, END_AFTER = 180e3, IDLE_MAX = 60; // 1 分钟没碰键鼠 = 没在学（看网课也一样）
const COLORS = ['#ffd98a', '#8ad8ff', '#b79cff', '#7ee8b0', '#ff9db0', '#ffb877', '#9ab4ff', '#e6f08a'];

const DEFAULT_CUSTOM = [
  { name: '英语', keywords: ['english', 'ielts', 'toefl', '英语', '雅思', '单词'], apps: ['eudic', 'com.eusoft.eudic', 'com.duolingo', 'anki'], goalH: 5 },
  { name: '面试准备', keywords: ['leetcode', 'interview', '面试', 'hackerrank', 'system design', '八股', '牛客', '算法', '刷题', 'algorithm', 'problem list'], apps: [], goalH: 5 },
  // 不用 "claude" 当关键词：网页版 Claude 什么都聊，会把别的学习也算进来
  { name: 'Claude 开发', keywords: ['claude code', 'constellation', '群星', 'starry'], apps: ['claude', 'code', 'cursor', 'windowsterminal'], goalH: 0 }
];

class StudyAdapter extends Adapter {
  constructor() { super('study', ['study']); this.fg = null; this.cand = null; this.calEvents = []; this.calErr = ''; }

  async init(hub) {
    this.hub = hub;
    this.file = path.join(hub.root, 'data', 'study.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = null; }
    if (!this.db) {
      this.db = { mode: 'auto', icsUrl: '', classAuto: true, subjects: [], sessions: [], running: null };
      for (const s of DEFAULT_CUSTOM) this.addSubject(Object.assign({ source: 'custom' }, s));
      this.save();
    }
    this.headless = !!(hub && typeof hub.isHeadless === 'function' && hub.isHeadless());
    this.remoteFg = {};
    if (!this.headless) {
      if (WIN) this.watchPc();
      else if (MAC && process.env.STARRY_NATIVE_FG !== '1') {
        // 独立跑 node hub.js（没有群星.app Swift 壳推送）时才降频兜底；有群星.app 时由原生 NSWorkspace 事件直推，不调 osascript
        this.pc = mac.watchForeground(fg => {
          if (this.fg && this.fg.native && Date.now() - this.fg.at < 60e3) return;
          this.fg = Object.assign(fg, { at: Date.now() });
        }, 15000);
      }
    }
    this.loadCalendar().catch(() => {});
    setInterval(() => this.loadCalendar().catch(() => {}), 30 * 60e3);
    this.timer = setInterval(() => this.tick(), 5000);
    this.weekly = new (require('../../lib/weekly').Weekly)(this);   // 每周复盘
    setTimeout(() => this.weekly.tick(), 60e3); setInterval(() => this.weekly.tick(), 30 * 60e3);
    // 群星学习：每台设备干了啥、看视频是学还是摸鱼、早计划晚复盘
    this.watch = new StudyWatch(hub, this);
    this.aiClassifier = new (require('../../lib/study-ai-classify'))(this);
    this.log = new StudyLog(hub.root);
    this.journal = new Journal(hub.root);
    this.db.aw = this.db.aw || {};
    this.db.jset = Object.assign({ planAt: '09:00', reviewAt: '22:00', notify: true, sent: {} }, this.db.jset || {});
    this.sync = new StudySync(this);
    this.log.onSave = d => this.sync.mark('activity:' + d);
    this.watch.onSave = () => this.sync.mark('watch');
    this.weekly.onSave = m => this.sync.mark('weekly:' + m);
    setTimeout(() => this.sync.pullAll(true).catch(() => {}), 5000);
    this._syncLastAt = Date.now();
    setInterval(() => {
      const wcfg = require('../../lib/koofr').readRawCfg(hub.root);
      const mins = (wcfg && Number.isFinite(+wcfg.autoSyncMin)) ? +wcfg.autoSyncMin : 10;
      if (mins <= 0) return;
      if (Date.now() - this._syncLastAt < mins * 60e3 - 5e3) return;
      this._syncLastAt = Date.now();
      this.sync.pullAll(false).then(() => this.sync.pushDirty()).catch(() => {});
    }, 60e3);
    setTimeout(() => this.aiClassifier.backgroundAnalyze(6).catch(() => {}), 45e3);
    setInterval(() => this.aiClassifier.backgroundAnalyze(6).catch(() => {}), 30 * 60e3);
    setInterval(() => { this.sampleAll().catch(e => { this.sampleErr = e.message; }); }, 30e3);
    setTimeout(() => this.awPull().catch(() => {}), 20e3);
    // 每 5 分钟读一次安卓使用记录；电脑睡醒（两次之间隔了很久）就马上补读
    this.awTick = Date.now();
    setInterval(() => { const gap = Date.now() - this.awTick; if (gap > 5 * 60e3 - 5e3 || gap < 0) { this.awTick = Date.now(); this.awPull().catch(() => {}); } }, 30e3);
    for (const k of Object.keys(this.db.aw)) if (/:/.test(k)) delete this.db.aw[k];
  }

  setForeground(o) {
    const app = String((o && o.app) || '');
    const p = (mac && mac.normProc) ? mac.normProc(app) : (String((o && o.p) || '') || app);
    const t = String((o && o.t) || '');
    const i = Math.max(0, Math.floor(Number((o && o.i) || 0) || 0));
    const rec = { t, p, app, i, at: Date.now(), native: true, device: (o && o.device) ? String(o.device) : null };
    if (rec.device) {
      this.remoteFg = this.remoteFg || {};
      this.remoteFg[rec.device] = rec;
    }
    this.fg = rec;
  }

  save() { this.db.updatedAt = Date.now(); clearTimeout(this.saveT); this.saveT = setTimeout(() => { try { fs.writeFileSync(this.file, JSON.stringify(this.db, null, 1)); } catch (e) {} }, 500); if (this.sync) this.sync.mark('study'); }
  sub(id) { return this.db.subjects.find(s => s.id === id); }

  addSubject(o) {
    const name = String(o.name || '').trim();
    if (!name) throw new Error('科目名是空的');
    const ex = this.db.subjects.find(s => s.name.toLowerCase() === name.toLowerCase());
    if (ex) return ex;
    const s = { id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name, source: o.source || 'custom',
      color: o.color || COLORS[this.db.subjects.length % COLORS.length],
      keywords: (o.keywords || []).map(String), apps: (o.apps || []).map(String), goalH: +o.goalH || 0, classAuto: o.classAuto !== false, hidden: false };
    this.db.subjects.push(s); this.save();
    return s;
  }

  // ---------- 电脑前台窗口 + 空闲时间（常驻一个 PowerShell，每 3 秒报一次） ----------
  watchPc() {
    const cs = 'using System;using System.Runtime.InteropServices;using System.Text;public class SFG{' +
      '[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();' +
      '[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr h,StringBuilder s,int n);' +
      '[DllImport("user32.dll")]public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);' +
      '[StructLayout(LayoutKind.Sequential)]public struct LII{public uint cbSize;public uint dwTime;}' +
      '[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LII l);' +
      'public static uint Idle(){LII l=new LII();l.cbSize=(uint)Marshal.SizeOf(l);GetLastInputInfo(ref l);return ((uint)Environment.TickCount-l.dwTime)/1000;}}';
    const ps = `Add-Type -TypeDefinition '${cs}'; while($true){ try{ $h=[SFG]::GetForegroundWindow(); $sb=New-Object Text.StringBuilder 512; [void][SFG]::GetWindowText($h,$sb,512); ` +
      `$procId=[uint32]0; [void][SFG]::GetWindowThreadProcessId($h,[ref]$procId); $pn=''; try{ $pn=(Get-Process -Id $procId -ErrorAction Stop).ProcessName }catch{}; ` +
      `$j=@{t=$sb.ToString();p=$pn;i=[SFG]::Idle()} | ConvertTo-Json -Compress; [Console]::Out.WriteLine('FG '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j))); [Console]::Out.Flush() }catch{}; Start-Sleep -Seconds 3 }`;
    // 用 -EncodedCommand 传脚本：里面有双引号，直接放命令行会被转义坏
    const p = this.pc = spawn('powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    p.stdout.on('data', c => {
      buf += c.toString('utf8'); let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith('FG ')) try { this.fg = Object.assign(JSON.parse(Buffer.from(line.slice(3), 'base64').toString('utf8')), { at: Date.now() }); } catch (e) {}
      }
    });
    p.on('exit', () => { if (!this.stopped) setTimeout(() => this.watchPc(), 5000); });
    process.on('exit', () => { this.stopped = true; try { p.kill(); } catch (e) {} });
  }

  // ---------- 日历 ----------
  fetch(url, n = 0) {
    return new Promise((res, rej) => {
      https.get(url.replace(/^webcal:/i, 'https:'), { timeout: 20000 }, r => {
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && n < 5) { r.resume(); return res(this.fetch(r.headers.location, n + 1)); }
        if (r.statusCode !== 200) { r.resume(); return rej(new Error('HTTP ' + r.statusCode)); }
        let d = ''; r.setEncoding('utf8'); r.on('data', c => { d += c; }); r.on('end', () => res(d));
      }).on('error', rej).on('timeout', function () { this.destroy(new Error('超时')); });
    });
  }

  async loadCalendar() {
    if (!this.db.icsUrl) { this.calEvents = []; return; }
    try {
      this.calEvents = ics.parse(await this.fetch(this.db.icsUrl));
      this.calErr = ''; this.calAt = Date.now();
      this.importCourses();
    } catch (e) { this.calErr = '读日历失败：' + e.message; }
  }

  // 课表里每周重复的事件 = 一门课。课程代码（如 COMP3311）当关键词；没有代码就用标题本身
  importCourses() {
    const now = new Date(), from = new Date(now.getTime() - 60 * 86400e3), to = new Date(now.getTime() + 120 * 86400e3);
    const seen = new Map();
    for (const e of this.calEvents) {
      if (!e.rrule || e.rrule.FREQ !== 'WEEKLY') continue;
      if (!ics.expand([e], from, to).length) continue;
      const code = (String(e.title).match(/\b[A-Z]{3,4}\s?\d{4}\b/) || [])[0];
      const key = (code || e.title).replace(/\s/g, '').toUpperCase();
      if (!seen.has(key)) seen.set(key, { name: code ? code.replace(/\s/g, '') : e.title, code });
    }
    for (const [, c] of seen) {
      if (this.db.subjects.some(s => s.name.replace(/\s/g, '').toUpperCase() === c.name.replace(/\s/g, '').toUpperCase())) continue;
      this.addSubject({ name: c.name, source: 'calendar', keywords: c.code ? [c.code, c.code.replace(/(\D)(\d)/, '$1 $2')] : [c.name], goalH: 6 });
    }
  }

  // 某个日历事件属于哪个科目
  subjectOfEvent(ev) {
    const t = String(ev.title || '').toLowerCase().replace(/\s/g, '');
    return this.db.subjects.find(s => !s.hidden && [s.name, ...s.keywords].some(k => k && t.includes(String(k).toLowerCase().replace(/\s/g, ''))));
  }

  today(now = new Date()) {
    const a = new Date(now); a.setHours(0, 0, 0, 0);
    const b = new Date(a); b.setDate(b.getDate() + 1);
    return ics.expand(this.calEvents, a, b).filter(e => !e.allDay);
  }

  // ---------- 自动识别 ----------
  // 现在命中了哪个科目、为什么。返回 { sid, why } 或 null
  detect() {
    const now = Date.now(), subs = this.db.subjects.filter(s => !s.hidden);
    const hit = (text, list) => list.find(k => k && text.includes(String(k).toLowerCase()));
    // 1. 电脑前台
    const f = this.fg;
    const pv = f && now - f.at < 15e3 ? this.pcVideoNow() : null;
    if (pv) {
      const v = this.watch.verdict(pv);
      if (v.cat === 'study' && v.sid && f.i < IDLE_STUDY) return { sid: v.sid, why: v.why, dev: 'pc' };
    } else if (f && now - f.at < 15e3) {
      const title = String(f.t || '').toLowerCase(), proc = String(f.p || '').toLowerCase();
      for (const s of subs) {
        const k = hit(title, s.keywords) || hit(title, [s.name.toLowerCase()]);
        if (k && f.i < IDLE_MAX) return { sid: s.id, why: `电脑窗口「${short(f.t)}」含「${k}」`, dev: 'pc' };
      }
      if (f.i < IDLE_MAX) for (const s of subs) {
        const a = s.apps.find(x => x && proc === String(x).toLowerCase());
        if (a) return { sid: s.id, why: `电脑在用 ${f.p}`, dev: 'pc' };
      }
    }
    // 2. 平板等安卓设备的前台 App（adb 适配器每 30 秒更新）
    for (const d of this.hub.devices) {
      const st = this.hub.get(d.id, 'adb', 'screen'), app = String(this.hub.get(d.id, 'adb', 'app') || '').toLowerCase();
      if (st !== 'on' || !app) continue;
      const aidle = this.androidIdle(d.id); if (aidle != null && aidle >= IDLE_STUDY) continue;   // 10 分钟没碰屏幕：不算在学
      const av = this.androidVideoNow(d.id);
      if (av) { const v = this.watch.verdict(av); if (v.cat === 'study' && v.sid) return { sid: v.sid, why: d.name + '：' + v.why, dev: d.id }; continue; }
      for (const s of subs) {
        const a = s.apps.find(x => x && app.includes(String(x).toLowerCase()));
        if (a) return { sid: s.id, why: `${d.name} 在用 ${app}`, dev: d.id };
      }
    }
    // 3. 日历：正在上这门课
    if (this.db.classAuto) {
      for (const ev of this.today()) {
        if (ev.start.getTime() <= now && now < ev.end.getTime()) {
          const s = this.subjectOfEvent(ev);
          if (s && s.classAuto) return { sid: s.id, why: `日历：正在上「${ev.title}」`, dev: 'calendar' };
        }
      }
    }
    return null;
  }

  tick() {
    try { this.journalTick(); } catch (e) {}
    try { this.awayTick(); } catch (e) {}
    const now = Date.now(), r = this.db.running;
    if (r && (r.mode === 'manual' || r.pausedAt)) { this.cand = null; return; }
    if (this.db.mode !== 'auto') { if (r && r.mode === 'auto') this.stop(r.lastHit || now); return; }
    const d = this.detect();
    this.now = d;
    if (r && r.mode === 'auto') {
      if (d && d.sid === r.sid) { r.lastHit = now; r.why = d.why; return; }
      if (now - (r.lastHit || r.start) > END_AFTER) { this.stop(r.lastHit || now); }  // 离开 3 分钟：结束，时间算到最后一次命中
      else if (d && d.sid !== r.sid && this.cand && this.cand.sid === d.sid && now - this.cand.since > START_AFTER) { this.stop(this.cand.since); this.begin(d.sid, 'auto', this.cand.since, d.why); this.cand = null; }
      if (d && (!this.cand || this.cand.sid !== d.sid)) this.cand = { sid: d.sid, since: now };
      return;
    }
    if (!d) { this.cand = null; return; }
    if (!this.cand || this.cand.sid !== d.sid) { this.cand = { sid: d.sid, since: now }; return; }
    if (now - this.cand.since >= START_AFTER) { this.begin(d.sid, 'auto', this.cand.since, d.why); this.cand = null; }
  }

  begin(sid, mode, start, why) {
    if (!this.sub(sid)) throw new Error('没有这个科目');
    if (this.db.running) this.stop();
    this.db.running = { sid, mode, start: start || Date.now(), lastHit: Date.now(), why: why || '' };
    this.save(); this.pushState();
  }

  // ---------- 群星学习：每台设备干了啥 ----------
  selfId() { const d = (this.hub && this.hub.devices || []).find(x => x.self); return (d && d.id) || (MAC ? 'mac' : 'pc'); }
  rules() { return [...cat.subjectRules(this.db.subjects), ...cat.DEFAULT_RULES, ...(this.db.rules || [])]; }
  pcVideoNow() {
    const f = this.fg, pv = cat.pcVideo(f); if (!pv) return null;
    const sid = this.selfId(), w = this.watch.webFor(sid, pv.plat) || this.watch.webFor('pc', pv.plat);
    return { plat: pv.plat, title: (w && w.title) || pv.title, creator: w ? w.creator : '', dev: sid, pulse: this.pulseWhat(sid) };
  }
  androidVideoNow(id) {
    const app = String(this.hub.get(id, 'adb', 'app') || '');
    let plat = cat.pkgPlat(app);
    if (!plat) {   // 平板 / 手机的浏览器里开的 B站、YouTube：靠油猴脚本报上来的
      const w = /firefox|chrome|browser|kiwi|mozilla|via/i.test(app) && this.watch.webFor(id);
      if (!w) return null;
      return { plat: w.plat, title: w.title, creator: w.creator, dev: id, pulse: this.pulseWhat(id) };
    }
    const m = this.hub.get(id, 'adb', 'media'), w = this.watch.webFor(id, plat);
    const mm = m && m.pkg === app ? m : null;
    return { plat, title: (mm && mm.title) || (w && w.title) || '', creator: (mm && mm.artist) || (w && w.creator) || '', dev: id, pulse: this.pulseWhat(id) };
  }
  // 这台设备现在有没有在用群星学习（取词 / 标记 / 收笔记 / 实时字幕）
  pulseWhat(id) {
    if (id === 'pc' || id === this.selfId()) { const c = this.hub.adapter('caption'); if (c && c.proc && c.lines && c.lines.length && Date.now() - c.lines[c.lines.length - 1].at < 120e3) return '实时字幕'; }
    const p = this.watch.recentPulse(id); return p ? p.what : '';
  }
  pulse(dev, what) { this.watch.pulse(dev, what); }
  videoSample(v) {
    const r = this.watch.verdict(v), P = cat.PLAT[v.plat].name;
    const sub = r.sid ? this.sub(r.sid) : null;
    const cls = r.cat === 'study' ? ('工作/学习 > ' + (sub ? sub.name : '视频学习')) : '摸鱼';
    return { cat: r.cat, sid: r.sid, cls, label: P + ' · ' + (v.creator || (v.title ? '（没认出 UP 主）' : '刷推荐')), ti: v.title, plat: v.plat, cr: v.creator, pulse: v.pulse, why: r.why };
  }
  async sampleAll() {
    const now = Date.now(), R = this.rules(), sid = this.selfId();
    // 电脑：前台窗口 + 浏览器真实网页 URL/标题；看视频时 30 分钟不碰键鼠也算在看，平时 5 分钟没动就算离开
    const f = this.fg;
    if (f && now - f.at < 15e3 && (f.t || f.p)) {
      if (MAC && mac && mac.activeBrowserTab && !f.u && f.app) {
        const tab = await mac.activeBrowserTab(f.app).catch(() => null);
        if (tab) { if (tab.u) f.u = tab.u; if (tab.t) f.t = tab.t; }
      } else if (WIN && win && win.activeBrowserTab && !f.u && f.p) {
        const tab = await win.activeBrowserTab(f.p).catch(() => null);
        if (tab) { if (tab.u) f.u = tab.u; if (tab.t && !f.t) f.t = tab.t; }
      }
      const pv = this.pcVideoNow();
      let s;
      if (pv) s = this.videoSample(pv);
      else { const c = cat.classify({ app: f.p, title: f.t, url: f.u }, R); s = { cat: c.cat, sid: c.sid, cls: c.cls, label: cat.pcLabel(f), ti: short(f.t, 80), url: f.u ? short(f.u, 160) : '' }; }
      this.idleMark(sid, f.i, now);
      if (keep(s.cat, f.i)) this.log.sample(sid, s, now);
    }
    // 安卓：亮屏时的前台 App；装了 ActivityWatch 的只补视频（App 时间线用 ActivityWatch 的）
    // 同时监测每台安卓设备的群星 App 切入后台或熄屏，自动触发一次节流 Koofr 拉取
    this._androidBgState = this._androidBgState || {};
    for (const d of this.hub.devices) {
      if (d.self || d.type === 'pc' || /:/.test(d.id)) continue;
      const st = this.hub.get(d.id, 'adb', 'screen'), app = String(this.hub.get(d.id, 'adb', 'app') || '');
      const prev = this._androidBgState[d.id];
      this._androidBgState[d.id] = { screen: st || '', app };
      if (prev) {
        const starryLeftBg = /^com\.starry\./.test(prev.app || '') && app !== prev.app;
        const screenTurnedOff = prev.screen === 'on' && st === 'off';
        if ((starryLeftBg || screenTurnedOff) && this.hub && typeof this.hub.pullKoofrAll === 'function') {
          this.hub.pullKoofrAll({ trigger: 'android_bg:' + d.id + (starryLeftBg ? ':app' : ':screen') }).catch(() => {});
        }
      }
      if (st !== 'on' || !app) continue;
      const idle = this.androidIdle(d.id);
      this.idleMark(d.id, idle, now);
      if (/^com\.(eusoft\.eudic|starry\.lookup)$/.test(app) && (idle == null || idle < 180)) this.watch.pulse(d.id, app === 'com.starry.lookup' ? '取词' : '欧路词典');
      const av = this.androidVideoNow(d.id);
      if (av) { const s = this.videoSample(av); if (keep(s.cat, idle)) this.log.sample(d.id, s, now); continue; }
      if (this.db.aw[d.id] && this.db.aw[d.id].ok) continue;
      const name = cat.appName(app), c = cat.classify({ app: name, pkg: app }, R);
      if (keep(c.cat, idle)) this.log.sample(d.id, { cat: c.cat, sid: c.sid, cls: c.cls, label: name, app }, now);
    }
  }
  // 安卓多久没碰屏幕（秒）；读不到返回 null（当作在用）
  androidIdle(id) {
    const i = this.hub.get(id, 'adb', 'idle'), at = this.hub.get(id, 'adb', 'idleAt');
    return i == null ? null : i + Math.max(0, (Date.now() - (at || Date.now())) / 1000);
  }
  // 记下「没碰设备」的时间段：从没动满 3 分钟 / 10 分钟的那一刻起算
  idleMark(id, idle, now) {
    if (idle == null) return;
    if (idle >= IDLE_SLACK) this.log.idle(id, 3, now - (idle - IDLE_SLACK) * 1000, now + 30e3);
    if (idle >= IDLE_STUDY) this.log.idle(id, 10, now - (idle - IDLE_STUDY) * 1000, now + 30e3);
  }
  // 统计时怎么判每一格（视频按现在的名单重新判，名单改了历史也跟着改；摸鱼统一不细分）
  resolver() {
    const R = this.rules();
    return {
      seg: g => {
        if (g.plat) {
          const v = this.watch.verdict({ plat: g.plat, creator: g.cr, title: g.ti, pulse: g.pulse }, false);
          const sub = v.sid ? this.sub(v.sid) : null;
          return { cat: v.cat, sid: v.sid, cls: v.cat === 'study' ? ('工作/学习 > ' + (sub ? sub.name : '视频学习')) : '摸鱼', why: v.why };
        }
        if (g.app || g.ti || g.label || g.url) {
          const c = cat.classify({ app: g.app ? cat.appName(g.app) : g.label, pkg: g.app, title: g.ti, url: g.url }, R);
          return { cat: c.cat, sid: c.sid, cls: c.cat === 'slack' ? '摸鱼' : c.cls };
        }
        return { cat: g.cat, sid: g.sid, cls: g.cat === 'slack' ? '摸鱼' : g.cls };
      },
      aw: e => { const name = e.app || cat.appName(e.pkg); if (/launcher|systemui|NotificationShade/i.test(e.pkg || '')) return null; const c = cat.classify({ app: name, pkg: e.pkg }, R); return { cat: c.cat, sid: c.sid, cls: c.cat === 'slack' ? '摸鱼' : c.cls, label: name }; }
    };
  }

  // ---------- 安卓 App 使用记录（照 ActivityWatch 安卓版的做法，但不用装它） ----------
  // 安卓系统自己记着最近 24 小时每个 App 切到前台 / 切走、亮屏 / 熄屏的事件（UsageStats，ActivityWatch 读的就是这个）。
  // 群星每 5 分钟经 adb 读一次 `dumpsys usagestats`，拼成一段段「哪个 App 在前台」，群星关着的那段时间也能补上。
  async awPull() {
    const adb = this.hub.adapter('adb'); if (!adb) return;
    const exe = this.hub.tool('adb'), now = Date.now(), win0 = now - 24 * 3600e3;
    const cmd = "dumpsys usagestats | awk '/Last 24 hour events/{n++} n==1 && /type=(ACTIVITY_RESUMED|ACTIVITY_PAUSED|ACTIVITY_STOPPED|SCREEN_INTERACTIVE|SCREEN_NON_INTERACTIVE|KEYGUARD_SHOWN|KEYGUARD_HIDDEN|DEVICE_SHUTDOWN)/{print} n==1 && /In-memory daily stats/{exit}'";
    for (const d of this.hub.devices) {
      if (d.self || d.type === 'pc' || /:/.test(d.id)) continue;
      const cfg = this.db.aw[d.id] = this.db.aw[d.id] || {};
      const serial = adb.serialFor ? adb.serialFor(d.id) : null;
      if (!serial) {
        // 没有 adb：经星链让手机自己把使用记录发过来（手机存着最近几天，电脑关着的那段也能补）
        try { if (await this.slPull(d, cfg)) continue; } catch (e) { cfg.ok = false; cfg.msg = '经星链读取失败：' + e.message; continue; }
        if (!cfg.at || now - cfg.at > 3600e3) Object.assign(cfg, { ok: false, msg: 'adb 和星链都没连上，连上后自动补读' });
        continue;
      }
      // adb 只能读最近 24 小时：隔了快一天没读（电脑关机了），先经星链把更早的补上
      if (!cfg.at || now - cfg.at > 20 * 3600e3) { try { await this.slPull(d, cfg); } catch (e) {} }
      try {
        const r = await run(exe, ['-s', serial, 'shell', cmd], { timeoutMs: 30000 });
        const scr = this.hub.get(d.id, 'adb', 'screen'), nowApp = scr === 'on' ? (this.hub.get(d.id, 'adb', 'app') || null) : null;
        const list = usageIntervals(r.out, now, nowApp);
        if (!list.length) { if (!cfg.ok) cfg.msg = '这次没读到（设备可能在休眠），5 分钟后再试'; continue; }
        this.storeAw(d.id, list, win0);
        Object.assign(cfg, { ok: true, msg: `已读到最近 24 小时 ${list.length} 段`, at: now });
      } catch (e) { cfg.ok = false; cfg.msg = '读取失败：' + e.message; }
    }
    this.save();
  }

  // 把一段段前台记录按天存：win0 之后的换成新的，之前已经存着的留着
  storeAw(devId, list, win0) {
    const byDate = {};
    for (const e of list) {
      let f = Math.max(e.f, win0);
      while (f < e.t) { const ds = dateOf(f), end = Math.min(e.t, new Date(ds + 'T00:00:00').getTime() + 864e5); (byDate[ds] = byDate[ds] || []).push({ f, t: end, pkg: e.pkg }); f = end; }
    }
    // win0 之后、但这次一段都没有的日子也要清（那几天手机确实没用）
    for (let ds = dateOf(win0); ds <= dateOf(); ds = addDays(ds, 1)) if (!byDate[ds]) byDate[ds] = [];
    for (const [ds, arr] of Object.entries(byDate)) {
      const cur = (this.log.load(ds).devs[devId] || {}).aw || [];
      if (!arr.length && !cur.some(x => x.t > win0)) continue;
      this.log.setAw(devId, ds, [...cur.filter(x => x.t <= win0), ...arr]);
    }
  }

  // 经星链要使用事件 → 拼成和 dumpsys 一样的文字 → 同一套解析。从上次读到的位置往前留 30 分钟重叠（那时正在用的 App 要重新算）
  async slPull(d, cfg) {
    const sl = this.hub.adapter('starlink'); if (!sl || !sl.usage) return false;
    const now = Date.now(), since = Math.max(now - 7 * 864e5, (cfg.slUntil || 0) - 30 * 60e3);
    const TYPES = { 1: 'ACTIVITY_RESUMED', 2: 'ACTIVITY_PAUSED', 23: 'ACTIVITY_STOPPED', 15: 'SCREEN_INTERACTIVE', 16: 'SCREEN_NON_INTERACTIVE', 17: 'KEYGUARD_SHOWN', 18: 'KEYGUARD_HIDDEN', 26: 'DEVICE_SHUTDOWN' };
    const p2 = n => String(n).padStart(2, '0');
    const fmt = t => { const x = new Date(t); return `${x.getFullYear()}-${p2(x.getMonth() + 1)}-${p2(x.getDate())} ${p2(x.getHours())}:${p2(x.getMinutes())}:${p2(x.getSeconds())}`; };
    const lines = []; let from = since, until = since, pages = 0;
    for (;;) {
      const r = await sl.usage(d.id, from);
      if (!r) { if (!pages) return false; break; }
      if (r.error) throw new Error(r.error);
      for (const [t, ty, pkg, cls] of r.events || []) if (TYPES[ty]) lines.push(`time="${fmt(t)}" type=${TYPES[ty]} package=${pkg} class=${cls} instanceId=${pkg}/${cls}`);
      until = r.until || now; pages++;
      if (!r.more || pages >= 10 || until <= from) break;
      from = until;
    }
    const scr = this.hub.get(d.id, 'adb', 'screen'), nowApp = scr === 'on' ? (this.hub.get(d.id, 'adb', 'app') || null) : undefined;
    const list = usageIntervals(lines.join('\n'), Math.min(now, until), nowApp);
    this.storeAw(d.id, list, since);
    Object.assign(cfg, { ok: true, via: 'starlink', msg: `经星链读到 ${lines.length} 条事件、${list.length} 段（${fmt(since).slice(5, 16)} 起）`, at: now, slUntil: until });
    return true;
  }

  // 一次学习记录 [start, end] 里各设备在干啥：App / 视频（UP 主 + 标题），按时长排，取前 4。结束了 5 分钟以上的记录结果缓存
  sessionWhat(x) {
    const key = x.start + '-' + x.end, C = this._whatC = this._whatC || {}, c = C[key];
    if (c && (x.end < Date.now() - 300e3 || Date.now() - c.at < 60e3)) return c.v;
    const agg = {}, names = this.names();
    for (let ds = dateOf(x.start); ds <= dateOf(x.end); ds = addDays(ds, 1)) {
      const D = this.log.load(ds);
      for (const [dev, v] of Object.entries(D.devs || {})) {
        const hasAw = Array.isArray(v.aw) && v.aw.length;
        const segs = (v.segs || []).filter(g => !hasAw || g.plat);
        const vidInWin = segs.some(g => g.plat && g.t > x.start && g.f < x.end);
        const items = [...segs.map(g => ({ f: g.f, t: g.t, label: g.label, ti: g.ti })),
          ...(hasAw ? v.aw.filter(e => !(vidInWin && cat.pkgPlat(e.pkg))).map(e => ({ f: e.f, t: e.t, label: cat.appName(e.pkg) })) : [])];
        for (const g of items) {
          const ov = Math.min(g.t, x.end) - Math.max(g.f, x.start); if (ov < 30e3) continue;
          const k = dev + '|' + g.label, a = agg[k] = agg[k] || { dev: names[dev] || dev, label: g.label, min: 0, titles: [] };
          a.min += ov / 60e3; if (g.ti && a.titles.length < 3 && !a.titles.includes(g.ti)) a.titles.push(String(g.ti).slice(0, 60));
        }
      }
    }
    const v = Object.values(agg).sort((a, b) => b.min - a.min).slice(0, 4).map(a => Object.assign(a, { min: Math.max(1, Math.round(a.min)) }));
    C[key] = { v, at: Date.now() };
    const ks = Object.keys(C); if (ks.length > 200) for (const k of ks.slice(0, 100)) delete C[k];
    return v;
  }

  // ---------- 统计 ----------
  names() {
    const o = { pc: '电脑', mac: '我的 Mac' };
    for (const d of this.hub.devices) o[d.id] = d.name;
    return o;
  }
  workSubOf(cls) {
    const s = String(cls || '').trim();
    const m = s.match(/^(?:工作\/学习|学习)\s*>\s*(.+)$/);
    return m ? m[1].trim() : '综合学习';
  }
  workColorOf(name) {
    const sub = (this.db.subjects || []).find(s => s.name === name && s.color);
    if (sub) return sub.color;
    const preset = { '开发': '#6ee7b7', '英语': '#8ad8ff', '课程': '#b79cff', '面试刷题': '#ffd98a', '文档资料': '#9ab4ff', 'AI 辅助': '#5eead4', '视频学习': '#f9a8d4', '离开电脑时': '#fbbf24' };
    if (preset[name]) return preset[name];
    let h = 0; for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
    return COLORS[h % COLORS.length];
  }
  rulesSignature() {
    const r = (this.db.rules || []).length + ':' + (this.db.updatedAt || 0);
    const w = this.watch && this.watch.db ? (Object.keys(this.watch.db.creators || {}).length + ':' + Object.keys(this.watch.db.titles || {}).length + ':' + (this.watch.db.englishCounts ? 1 : 0)) : '';
    return (this._hmVer || 0) + '|' + r + '|' + w;
  }
  bumpCache() { this._hmVer = (this._hmVer || 0) + 1; this._hmCache = null; }
  buildHeatmap(endDate, weeks = 12, R, names) {
    const today = dateOf();
    const anchor = endDate && endDate <= today ? endDate : today;
    const sig = this.rulesSignature();
    if (!this._hmCache || this._hmCache.sig !== sig) this._hmCache = { sig, byDate: {} };
    const totalDays = weeks * 7;
    // 对齐到周一开头，让 12 列完整呈现周一到周日
    const [ay, am, ad] = anchor.split('-').map(Number);
    const wd = (new Date(ay, am - 1, ad).getDay() + 6) % 7;
    const weekSun = addDays(anchor, 6 - wd);
    const startDate = addDays(weekSun, -(totalDays - 1));
    const days = [];
    let totalStudyMin = 0, activeDays = 0;
    for (let i = 0; i < totalDays; i++) {
      const ds = addDays(startDate, i);
      if (ds > today) { days.push({ date: ds, future: true, study: 0, slack: 0, neutral: 0 }); continue; }
      const fp = this.log.file(ds);
      let mtime = 0;
      try { mtime = fs.statSync(fp).mtimeMs; } catch (e) { mtime = 0; }
      let rec = this._hmCache.byDate[ds];
      if (!rec || rec.mtime !== mtime || ds === today) {
        if (!mtime) rec = { mtime: 0, study: 0, slack: 0, neutral: 0 };
        else {
          const dd = this.log.day(ds, R, names);
          rec = { mtime, study: Math.round(dd.tot.study), slack: Math.round(dd.tot.slack), neutral: Math.round(dd.tot.neutral) };
        }
        this._hmCache.byDate[ds] = rec;
      }
      days.push({ date: ds, study: rec.study, slack: rec.slack, neutral: rec.neutral });
      if (rec.study > 0) { totalStudyMin += rec.study; activeDays++; }
    }
    // 连续学习 Streak（以单日学习 >= 15 分钟记为有效打卡日；若今天还没到 15 分钟，从昨天起算不断档）
    const STREAK_MIN = 15;
    const pastDays = days.filter(x => !x.future);
    let bestStreak = 0, cur = 0;
    for (const x of pastDays) {
      if (x.study >= STREAK_MIN) { cur++; if (cur > bestStreak) bestStreak = cur; }
      else cur = 0;
    }
    let streak = 0;
    for (let i = pastDays.length - 1; i >= 0; i--) {
      const x = pastDays[i];
      if (i === pastDays.length - 1 && x.date === today && x.study < STREAK_MIN) continue;
      if (x.study >= STREAK_MIN) streak++;
      else break;
    }
    return {
      weeks,
      from: startDate,
      to: weekSun,
      streak,
      bestStreak,
      streakMin: STREAK_MIN,
      totalStudyMin,
      activeDays,
      avgDailyMin: activeDays ? Math.round(totalStudyMin / activeDays) : 0,
      days,
    };
  }
  buildWeekGoals(mon, subjMap, timerMap) {
    const out = [];
    for (const s of this.db.subjects || []) {
      if (s.hidden || !(s.goalH > 0)) continue;
      const doneMin = Math.round(Math.max(subjMap[s.id] || 0, timerMap[s.id] || 0));
      const goalMin = Math.round(s.goalH * 60);
      out.push({ id: s.id, name: s.name, color: s.color || this.workColorOf(s.name), doneMin, goalMin, pct: Math.min(100, Math.round(doneMin / goalMin * 100)) });
    }
    const totGoal = out.reduce((a, x) => a + x.goalMin, 0);
    const totDone = out.reduce((a, x) => a + Math.min(x.doneMin, x.goalMin), 0);
    return { items: out, totalPct: totGoal ? Math.round(totDone / totGoal * 100) : null, doneMin: out.reduce((a, x) => a + x.doneMin, 0), goalMin: totGoal };
  }
  buildInsights({ range, tot, compare, focus, devs }) {
    const list = [];
    const hmS = m => { m = Math.round(Math.abs(m || 0)); return m < 60 ? m + '分' : Math.floor(m / 60) + '时' + (m % 60 ? m % 60 + '分' : ''); };
    const hmClock = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
    if (range === 'day' && compare && compare.avg7 && compare.avg7.days > 0) {
      const diff = Math.round((tot.study || 0) - (compare.avg7.study || 0));
      if (Math.abs(diff) >= 5) list.push(diff > 0 ? `较近 ${compare.avg7.days} 日均线多学 ${hmS(diff)}` : `较近 ${compare.avg7.days} 日均线少学 ${hmS(diff)}`);
    } else if (range === 'week' && compare && compare.prevTot) {
      const diff = Math.round((tot.study || 0) - (compare.prevTot.study || 0));
      if (Math.abs(diff) >= 10) list.push(diff > 0 ? `较上周多学 ${hmS(diff)}` : `较上周少学 ${hmS(diff)}`);
    }
    if (focus && focus.longestMin >= 15) {
      const span = focus.longestSpan ? `（${hmClock(focus.longestSpan.f)}–${hmClock(focus.longestSpan.t)}）` : '';
      list.push(`最长连续心流 ${hmS(focus.longestMin)}${span}`);
    }
    if (focus && focus.interrupts > 0) list.push(`学习中被摸鱼打断 ${focus.interrupts} 次`);
    const totSlack = (devs || []).reduce((a, v) => a + (v.slack || 0), 0);
    if (totSlack >= 15 && (devs || []).length > 1) {
      const topSl = devs.slice().sort((a, b) => (b.slack || 0) - (a.slack || 0))[0];
      if (topSl && topSl.slack / totSlack >= 0.55) list.push(`${topSl.name}占摸鱼时长 ${Math.round(topSl.slack / totSlack * 100)}%`);
    }
    return list.slice(0, 3);
  }
  buildFreqSeries(endDate, daysCount, R, names) {
    const out = [];
    for (let i = daysCount - 1; i >= 0; i--) {
      const ds = addDays(endDate, -i);
      if (ds > dateOf()) continue;
      const d = this.log.day(ds, R, names);
      const study = d.hours.map(h => Math.round(h.study * 10) / 10);
      const slack = d.hours.map(h => Math.round(h.slack * 10) / 10);
      const neutral = d.hours.map(h => Math.round(h.neutral * 10) / 10);
      const total = d.hours.map(h => Math.round((h.study + h.slack + h.neutral) * 10) / 10);
      out.push({ date: ds, study, slack, neutral, total, tot: d.tot, _subj: d.subj });
    }
    return out;
  }
  buildWorkBreakdown(devs, weekGoals) {
    const map = {};
    for (const v of devs || []) {
      for (const t of v.top || []) {
        if (t.cat !== 'study') continue;
        const k = this.workSubOf(t.cls);
        map[k] = (map[k] || 0) + (t.min || 0);
      }
    }
    const tot = Object.values(map).reduce((a, b) => a + b, 0) || 1;
    const goalByName = {};
    for (const g of (weekGoals && weekGoals.items) || []) goalByName[g.name] = g;
    return Object.entries(map).map(([name, min]) => {
      const g = goalByName[name];
      return { name, min: Math.round(min), pct: Math.max(1, Math.round(min / tot * 100)), color: this.workColorOf(name), goalMin: g ? g.goalMin : 0 };
    }).sort((a, b) => b.min - a.min);
  }
  buildSyncInfo() {
    const aw = this.db.aw || {};
    const devices = (this.hub.devices || []).filter(d => !/:/.test(d.id)).map(d => {
      const a = aw[d.id];
      return {
        id: d.id,
        name: d.name,
        self: !!d.self,
        via: d.self ? '本机实时' : (a && a.via === 'starlink' ? '星链同步' : (a && a.ok ? 'ADB 同步' : '待同步')),
        ok: d.self ? true : !!(a && a.ok),
        at: d.self ? Date.now() : ((a && a.at) || null),
        msg: d.self ? '实时记录前台应用与网页' : ((a && a.msg) || '连上后自动补读'),
      };
    });
    return { koofr: this.sync ? this.sync.status : null, devices };
  }
  timerByDay(date) {
    const t0 = new Date(date + 'T00:00:00').getTime(), t1 = t0 + 864e5, o = {};
    const all = this.db.running ? [...this.db.sessions, { sid: this.db.running.sid, start: this.db.running.start, end: Date.now() }] : this.db.sessions;
    for (const s of all) { const ms = Math.min(s.end, t1) - Math.max(s.start, t0); if (ms > 0) o[s.sid] = (o[s.sid] || 0) + ms / 60e3; }
    for (const k in o) o[k] = Math.round(o[k]);
    return o;
  }
  quickClassify({ cat: catVal, subcat, label, pkg, url, plat, creator, title } = {}) {
    if (!['study', 'slack', 'neutral'].includes(catVal)) throw new Error('分类仅支持 study / slack / neutral');
    if (plat && (creator || title) && catVal !== 'neutral') {
      const msg = this.watch.judgeSeg({ plat, creator: creator || '', title: title || '', verdict: catVal === 'study' ? 'study' : 'slack' });
      this.bumpCache();
      return { msg: msg + '（统计已实时更新）', via: 'watch' };
    }
    let kw = '';
    if (url && /^https?:\/\//i.test(url)) {
      try { kw = new URL(url).hostname.replace(/^www\./i, ''); } catch (e) {}
    }
    if (!kw && pkg) kw = String(pkg).trim();
    if (!kw && label) {
      const s = String(label).trim();
      const parts = s.split(/\s*·\s*/);
      kw = parts.length > 1 ? parts[parts.length - 1].trim() : s;
    }
    if (!kw) throw new Error('缺少可匹配的关键词或应用名');
    const sub = catVal === 'slack' ? '' : (String(subcat || '').trim() || (catVal === 'study' ? '综合学习' : '其他'));
    const res = this.aiClassifier.saveRules({
      rules: [{ cat: catVal, subcat: sub, keyword: kw, what: `看板一键改判：${label || kw}` }]
    });
    this.bumpCache();
    return Object.assign(res, { keyword: kw, via: 'rule' });
  }
  stats(date, range) {
    date = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : dateOf();
    const R = this.resolver(), names = this.names();
    const subs = this.db.subjects.map(s => ({ id: s.id, name: s.name, color: s.color, goalH: s.goalH || 0, hidden: s.hidden }));
    const syncInfo = this.buildSyncInfo();
    const heatmap = this.buildHeatmap(date, 12, R, names);
    if (range !== 'week') {
      const d = this.log.day(date, R, names);
      const apps = [];
      for (const v of d.devs) {
        for (const t of v.top || []) {
          const cls = t.cat === 'slack' ? '摸鱼' : (t.cls || '其他');
          apps.push({
            devId: v.id, dev: v.name, label: t.label, cat: t.cat, cls,
            sub: t.cat === 'study' ? this.workSubOf(cls) : '',
            min: t.min, titles: t.titles || [], url: t.url || '',
            pkg: t.pkg || '', plat: t.plat || '', cr: t.cr || ''
          });
        }
      }
      apps.sort((a, b) => b.min - a.min);
      const freq7 = this.buildFreqSeries(date, 7, R, names);
      // 对比昨日 + 近 7 日均线（排除当天自身，避免自相关）
      const prevDate = addDays(date, -1);
      const prevDay = freq7.find(x => x.date === prevDate) || this.log.day(prevDate, R, names);
      const prevTot = prevDay ? prevDay.tot : { study: 0, slack: 0, neutral: 0 };
      const priorDays = freq7.filter(x => x.date < date && (x.tot.study + x.tot.slack + x.tot.neutral) > 0);
      const nPrior = priorDays.length;
      const avg7 = {
        days: nPrior,
        study: nPrior ? Math.round(priorDays.reduce((a, x) => a + (x.tot.study || 0), 0) / nPrior) : 0,
        slack: nPrior ? Math.round(priorDays.reduce((a, x) => a + (x.tot.slack || 0), 0) / nPrior) : 0,
        neutral: nPrior ? Math.round(priorDays.reduce((a, x) => a + (x.tot.neutral || 0), 0) / nPrior) : 0,
        hoursStudy: Array.from({ length: 24 }, (_, h) => nPrior ? Math.round(priorDays.reduce((a, x) => a + ((x.study && x.study[h]) || 0), 0) / nPrior * 10) / 10 : 0),
        hoursTotal: Array.from({ length: 24 }, (_, h) => nPrior ? Math.round(priorDays.reduce((a, x) => a + ((x.total && x.total[h]) || 0), 0) / nPrior * 10) / 10 : 0),
      };
      const compare = { prevDate, prevTot, avg7 };
      const journal = this.journal.get(date);
      const planProgress = this.journal.progress(journal);
      // 复算 date 所在周（周一至 date）的科目目标达成，零额外磁盘读取
      const [dy, dm, dd] = date.split('-').map(Number), dwd = (new Date(dy, dm - 1, dd).getDay() + 6) % 7, dmon = addDays(date, -dwd);
      const wkSubj = {}, wkTimer = {};
      for (const fx of freq7) {
        if (fx.date < dmon || fx.date > date) continue;
        for (const [k, v] of Object.entries(fx._subj || {})) wkSubj[k] = (wkSubj[k] || 0) + v;
        for (const [k, v] of Object.entries(this.timerByDay(fx.date))) wkTimer[k] = (wkTimer[k] || 0) + v;
      }
      const weekGoals = this.buildWeekGoals(dmon, wkSubj, wkTimer);
      const cleanFreq7 = freq7.map(({ _subj, ...rest }) => rest);
      const insights = this.buildInsights({ range: 'day', tot: d.tot, compare, focus: d.focus, devs: d.devs });
      return Object.assign(d, {
        range: 'day',
        timer: this.timerByDay(date),
        subjects: subs,
        journal,
        planProgress,
        weekGoals,
        today: dateOf(),
        freq7: cleanFreq7,
        workBreakdown: this.buildWorkBreakdown(d.devs),
        apps: apps.slice(0, 40),
        compare,
        heatmap,
        insights,
        syncInfo,
      });
    }
    // 周：周一到周日
    const [y, m, dd] = date.split('-').map(Number), wd = (new Date(y, m - 1, dd).getDay() + 6) % 7, mon = addDays(date, -wd);
    const days = [], devT = {}, top = {}, subj = {}, timer = {}, workMap = {}, freq7 = [];
    let wkLongestMin = 0, wkLongestDate = null, wkLongestSpan = null, wkDeepBlocks = 0, wkDeepMin = 0, wkInterrupts = 0;
    const wkHoursStudy = Array(24).fill(0);
    let planDays = 0, planDone = 0, planTotal = 0;
    for (let i = 0; i < 7; i++) {
      const ds = addDays(mon, i);
      if (ds > dateOf()) { days.push({ date: ds, future: true, tot: { study: 0, slack: 0, neutral: 0 } }); continue; }
      const d = this.log.day(ds, R, names), tm = this.timerByDay(ds), j = this.journal.progress(this.journal.get(ds));
      days.push({ date: ds, tot: d.tot, timer: Object.values(tm).reduce((a, b) => a + b, 0), plan: j, focus: d.focus });
      if (j && j.total) { planDays++; planDone += j.done || 0; planTotal += j.total || 0; }
      if (d.focus) {
        wkDeepBlocks += d.focus.deepBlocks || 0;
        wkDeepMin += d.focus.deepMin || 0;
        wkInterrupts += d.focus.interrupts || 0;
        if ((d.focus.longestMin || 0) > wkLongestMin) {
          wkLongestMin = d.focus.longestMin;
          wkLongestDate = ds;
          wkLongestSpan = d.focus.longestSpan || null;
        }
      }
      for (let h = 0; h < 24; h++) wkHoursStudy[h] += (d.hours[h] && d.hours[h].study) || 0;
      freq7.push({
        date: ds,
        study: d.hours.map(h => Math.round(h.study * 10) / 10),
        slack: d.hours.map(h => Math.round(h.slack * 10) / 10),
        neutral: d.hours.map(h => Math.round(h.neutral * 10) / 10),
        total: d.hours.map(h => Math.round((h.study + h.slack + h.neutral) * 10) / 10),
        tot: d.tot,
      });
      for (const v of d.devs) {
        const x = devT[v.id] = devT[v.id] || { id: v.id, name: v.name, study: 0, slack: 0, neutral: 0 };
        x.study += v.study; x.slack += v.slack; x.neutral += v.neutral;
        for (const t of v.top) {
          const cls = t.cat === 'slack' ? '摸鱼' : (t.cls || '其他');
          const k = v.id + '|' + t.label + '|' + t.cat;
          const z = top[k] = top[k] || { devId: v.id, dev: v.name, label: t.label, cat: t.cat, cls, sub: t.cat === 'study' ? this.workSubOf(cls) : '', min: 0, titles: [], url: t.url || '', pkg: t.pkg || '', plat: t.plat || '', cr: t.cr || '' };
          z.min += t.min;
          if (t.titles) for (const ti of t.titles) if (z.titles.length < 2 && !z.titles.includes(ti)) z.titles.push(ti);
          if (t.cat === 'study') { const wk = this.workSubOf(cls); workMap[wk] = (workMap[wk] || 0) + (t.min || 0); }
        }
      }
      for (const [k, v] of Object.entries(d.subj)) subj[k] = (subj[k] || 0) + v;
      for (const [k, v] of Object.entries(tm)) timer[k] = (timer[k] || 0) + v;
    }
    const wkTot = {
      study: days.reduce((a, x) => a + (x.tot.study || 0), 0),
      slack: days.reduce((a, x) => a + (x.tot.slack || 0), 0),
      neutral: days.reduce((a, x) => a + (x.tot.neutral || 0), 0),
    };
    // 上周同期对比（从热力图缓存或实时算上周 7 天）
    const prevMon = addDays(mon, -7), prevTot = { study: 0, slack: 0, neutral: 0 };
    for (let i = 0; i < 7; i++) {
      const pds = addDays(prevMon, i);
      const hmDay = heatmap.days.find(x => x.date === pds);
      if (hmDay && !hmDay.future) { prevTot.study += hmDay.study; prevTot.slack += hmDay.slack; prevTot.neutral += hmDay.neutral; }
      else {
        const pd = this.log.day(pds, R, names);
        prevTot.study += pd.tot.study; prevTot.slack += pd.tot.slack; prevTot.neutral += pd.tot.neutral;
      }
    }
    let peakHour = null, peakMin = 0;
    for (let h = 0; h < 24; h++) if (wkHoursStudy[h] > peakMin) { peakMin = wkHoursStudy[h]; peakHour = h; }
    const activeWeekDays = days.filter(x => !x.future && (x.tot.study + x.tot.slack + x.tot.neutral) > 0);
    const focus = {
      longestMin: Math.round(wkLongestMin),
      longestDate: wkLongestDate,
      longestSpan: wkLongestSpan,
      deepBlocks: wkDeepBlocks,
      deepMin: Math.round(wkDeepMin),
      deepPct: wkTot.study > 0 ? Math.round(wkDeepMin / wkTot.study * 100) : 0,
      interrupts: wkInterrupts,
      avgStudyMin: activeWeekDays.length ? Math.round(wkTot.study / activeWeekDays.length) : 0,
      peakHour: peakMin >= 10 ? peakHour : null,
    };
    const weekGoals = this.buildWeekGoals(mon, subj, timer);
    const goalByName = {};
    for (const g of weekGoals.items) goalByName[g.name] = g;
    const workTot = Object.values(workMap).reduce((a, b) => a + b, 0) || 1;
    const workBreakdown = Object.entries(workMap).map(([name, min]) => {
      const g = goalByName[name];
      return { name, min: Math.round(min), pct: Math.max(1, Math.round(min / workTot * 100)), color: this.workColorOf(name), goalMin: g ? g.goalMin : 0 };
    }).sort((a, b) => b.min - a.min);
    const devsList = Object.values(devT).sort((a, b) => (b.study + b.slack + b.neutral) - (a.study + a.slack + a.neutral));
    const compare = { prevFrom: prevMon, prevTo: addDays(prevMon, 6), prevTot };
    const planProgress = planTotal ? { days: planDays, done: planDone, total: planTotal } : null;
    const insights = this.buildInsights({ range: 'week', tot: wkTot, compare, focus, devs: devsList });
    return {
      range: 'week', date, from: mon, to: addDays(mon, 6), days, devs: devsList,
      top: Object.values(top).sort((a, b) => b.min - a.min).slice(0, 40),
      subj, timer, subjects: subs, today: dateOf(), freq7, workBreakdown,
      focus, compare, weekGoals, planProgress, heatmap, insights, syncInfo
    };
  }

  // ---------- 离开电脑回来：问一句这段时间在干啥 ----------
  // 键鼠 5 分钟以上没动、回来了 → 记一条「待选」，学习页顶部问：学习（哪个科目）/ 休息 / 不算；同时弹个电脑通知
  awayTick() {
    const f = this.fg; if (!f || Date.now() - f.at > 15e3) return;
    const now = Date.now();
    if (f.i >= 180 && !this.awayFrom) this.awayFrom = now - f.i * 1000;
    if (f.i < 20 && this.awayFrom) {
      const from = this.awayFrom, to = now - f.i * 1000; this.awayFrom = null;
      if (to - from < 5 * 60e3) return;
      const L = this.db.awayAsk = this.db.awayAsk || [];
      L.push({ id: 'a' + now.toString(36), f: from, t: to });
      for (let k = L.length - 1; k >= 0; k--) if (now - L[k].t > 24 * 3600e3) L.splice(k, 1);   // 过了一天没选的：按「不算」，不再挂着
      if (L.length > 10) L.splice(0, L.length - 10);
      this.save(); this.hub.poll().catch(() => {});
      const mm = Math.round((to - from) / 60e3), hm = t => { const d = new Date(t); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
      const v = this.hub.adapter('vocab'), port = ((this.hub.cfg || {}).http || {}).port || 8787;
      const msg = `刚才离开了 ${hm(from)}–${hm(to)}（${mm} 分钟），这段时间在干啥？点开选一下`, url = `http://127.0.0.1:${port}/study.html#away`;
      if (MAC) mac.notify('群星学习', msg, url);
      else if (v && v.toast && WIN) v.toast('群星学习', msg, url);
    }
  }
  awayAnswer({ id, kind, sid }) {
    const L = this.db.awayAsk || [], i = L.findIndex(x => x.id === id); if (i < 0) throw new Error('这条已经处理过了');
    const a = L[i]; L.splice(i, 1);
    if (kind === 'study') {
      const s = this.sub(sid); if (!s) throw new Error('选一个科目');
      this.log.away(this.selfId(), a.f, a.t, { cat: 'study', sid: s.id, label: '离开电脑时：' + s.name });
      this.db.sessions.push({ sid: s.id, start: a.f, end: a.t, mode: 'away', why: '离开电脑时在学（你选的）' });
    } else if (kind === 'rest') this.log.away(this.selfId(), a.f, a.t, { cat: 'neutral', sid: null, label: '离开电脑：休息' });
    this.save();
    return kind === 'study' ? '已记成学习：' + this.sub(sid).name : kind === 'rest' ? '已记成休息' : '这段不算';
  }

  // ---------- 早计划、晚复盘的提醒 ----------
  journalTick() {
    const J = this.db.jset; if (!J.notify) return;
    const now = new Date(), hm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'), date = dateOf();
    const sent = J.sent[date] = J.sent[date] || {};
    for (const k of Object.keys(J.sent)) if (k < addDays(date, -7)) delete J.sent[k];
    if (hm < '05:00') return;
    const j = this.journal.get(date);
    if (!sent.plan && hm >= J.planAt && !j.planAt) { sent.plan = 1; this.save(); this.jNotify('写一下今天的计划吧（1–8 件事）', 'plan'); }
    if (!sent.review && hm >= J.reviewAt && j.planAt && !j.reviewAt) { sent.review = 1; this.save(); const p = this.journal.progress(j); this.jNotify(`该复盘啦：今天的计划完成了 ${p.done}/${p.total}`, 'review'); }
  }
  jNotify(msg, tab) {
    const port = ((this.hub.cfg || {}).http || {}).port || 8787, url = `http://127.0.0.1:${port}/study.html#${tab}`;
    const v = this.hub.adapter('vocab');
    if (MAC) mac.notify('群星学习', msg, url);
    else if (v && v.toast && WIN) v.toast('群星学习', msg, url);
    const devs = (v && v.S && v.S().notifyDevices) || ['pad', 'phone'];
    for (const id of devs) this.hub.action('starlink', 'ping', { device: id, msg: '群星学习 · ' + msg }).catch(() => this.hub.action('kde', 'ping', { device: id, msg: '群星学习 · ' + msg }).catch(() => {}));
  }

  pushState() {
    try {
      const n = this.hub && this.hub.state && this.hub.state.adapters && this.hub.state.adapters.study && this.hub.state.adapters.study.note;
      if (n) {
        const r = this.db.running, s = r && this.sub(r.sid);
        n.running = r ? Object.assign({}, r, { name: s ? s.name : '?', color: s ? s.color : '' }) : null;
        n.totals = this.totals();
        this.hub.broadcast();
      }
    } catch (e) {}
    this.hub && this.hub.poll && this.hub.poll().catch(() => {});
  }
  pause() {
    const r = this.db.running; if (!r) return null;
    if (r.pausedAt) return 'already';
    r.pausedAt = Date.now();
    this.save(); this.pushState();
    return 'paused';
  }
  resume() {
    const r = this.db.running; if (!r) return null;
    if (!r.pausedAt) return 'running';
    r.pausedMs = (r.pausedMs || 0) + Math.max(0, Date.now() - r.pausedAt);
    delete r.pausedAt;
    r.lastHit = Date.now();
    this.save(); this.pushState();
    return 'resumed';
  }

  stop(end) {
    const r = this.db.running; if (!r) return null;
    const e = Math.min(end || Date.now(), Date.now());
    const endT = r.pausedAt ? Math.min(r.pausedAt, e) : e;
    const activeMs = Math.max(0, (endT - r.start) - (r.pausedMs || 0));
    const min = activeMs / 60e3;
    if (min >= 1) this.db.sessions.push({ sid: r.sid, start: endT - activeMs, end: endT, mode: r.mode, why: r.why || '' });
    this.db.running = null; this.save(); this.pushState();
    return Math.round(min);
  }

  // ---------- 汇总 ----------
  totals() {
    const now = new Date(), d0 = new Date(now); d0.setHours(0, 0, 0, 0);
    const w0 = new Date(d0); w0.setDate(d0.getDate() - ((d0.getDay() + 6) % 7)); // 本周一
    const t = {};
    const add = (sid, a, b) => {
      const x = t[sid] = t[sid] || { today: 0, week: 0, total: 0 };
      const ms = Math.max(0, b - a); x.total += ms;
      x.week += Math.max(0, b - Math.max(a, w0.getTime()));
      x.today += Math.max(0, b - Math.max(a, d0.getTime()));
    };
    for (const s of this.db.sessions) add(s.sid, s.start, s.end);
    if (this.db.running) {
      const r = this.db.running, endT = r.pausedAt || Date.now();
      const activeMs = Math.max(0, (endT - r.start) - (r.pausedMs || 0));
      add(r.sid, endT - activeMs, endT);
    }
    for (const k in t) for (const f of ['today', 'week', 'total']) t[k][f] = Math.round(t[k][f] / 60e3);
    return t;
  }

  async probe() {
    const r = this.db.running, s = r && this.sub(r.sid);
    const today = this.today().map(e => { const sb = this.subjectOfEvent(e); return { title: e.title, start: e.start.getTime(), end: e.end.getTime(), location: e.location, sid: sb ? sb.id : null }; });
    return {
      _note: {
        mode: this.db.mode, classAuto: this.db.classAuto, icsSet: !!this.db.icsUrl, calErr: this.calErr, calAt: this.calAt || null,
        subjects: this.db.subjects, totals: this.totals(),
        running: r ? Object.assign({}, r, { name: s ? s.name : '?', color: s ? s.color : '' }) : null,
        now: this.now || null, cand: this.cand ? Object.assign({}, this.cand, { name: (this.sub(this.cand.sid) || {}).name }) : null,
        pc: this.fg ? { title: short(this.fg.t, 60), proc: this.fg.p, idle: this.fg.i } : null,
        plan: this.journal.progress(this.journal.get(dateOf())), watchErr: this.watch.aiErr, awayAsk: this.db.awayAsk || [],
        koofr: this.sync ? this.sync.status : null,
        today, recent: this.db.sessions.slice(-30).reverse().map((x, i) => Object.assign({ idx: this.db.sessions.length - 1 - i, name: (this.sub(x.sid) || {}).name, what: i < 15 ? this.sessionWhat(x) : undefined }, x))
      }
    };
  }

  actions() {
    return {
      start: async ({ sid }) => { this.begin(sid, 'manual'); return '开始计时：' + this.sub(sid).name; },
      pause: async () => { const r = this.pause(); return !r ? '没有在计时' : (r === 'already' ? '已处于暂停状态' : '已暂停计时'); },
      resume: async () => { const r = this.resume(); return !r ? '没有在计时' : (r === 'running' ? '正在计时中' : '已继续计时'); },
      stop: async () => { const m = this.stop(); return m == null ? '没有在计时' : (m >= 1 ? `记下了 ${m} 分钟` : '不到 1 分钟，没记'); },
      mode: async ({ mode }) => { this.db.mode = mode === 'manual' ? 'manual' : 'auto'; this.save(); return this.db.mode === 'auto' ? '自动识别已开启' : '已切到手动'; },
      classAuto: async ({ on }) => { this.db.classAuto = !!on; this.save(); return on ? '上课时间自动计时：开' : '上课时间自动计时：关'; },
      setIcs: async ({ url }) => {
        url = String(url || '').trim();
        if (url && !/^(https|webcal):\/\//i.test(url)) throw new Error('要 https:// 或 webcal:// 开头的 iCal 地址');
        this.db.icsUrl = url; this.save(); await this.loadCalendar();
        if (this.calErr) throw new Error(this.calErr);
        return url ? `日历已连上，共 ${this.calEvents.length} 个事件` : '已断开日历';
      },
      refreshCal: async () => { await this.loadCalendar(); if (this.calErr) throw new Error(this.calErr); return '日历已刷新'; },
      addSubject: async (o) => { const s = this.addSubject({ name: o.name, keywords: splitList(o.keywords), apps: splitList(o.apps), goalH: o.goalH }); return '已添加：' + s.name; },
      editSubject: async (o) => {
        const s = this.sub(o.sid); if (!s) throw new Error('没有这个科目');
        if (o.name != null && String(o.name).trim()) s.name = String(o.name).trim();
        if (o.keywords != null) s.keywords = splitList(o.keywords);
        if (o.apps != null) s.apps = splitList(o.apps);
        if (o.goalH != null) s.goalH = Math.max(0, +o.goalH || 0);
        if (o.classAuto != null) s.classAuto = !!o.classAuto;
        if (o.hidden != null) s.hidden = !!o.hidden;
        this.save(); return '已保存';
      },
      sessionNote: async ({ idx, note }) => { const x = this.db.sessions[+idx]; if (!x) throw new Error('没有这条'); x.note = String(note || '').trim().slice(0, 300) || undefined; this.save(); return x.note ? '已记下' : '已清空备注'; },
      deleteSession: async ({ idx }) => { const x = this.db.sessions[+idx]; if (!x) throw new Error('没有这条'); this.db.sessions.splice(+idx, 1); this.save(); return '已删除这条记录'; },
      // 自动识别认错了：把正在进行的自动计时改成别的科目
      // 群星学习
      stats: async ({ date, range }) => Object.assign(this.stats(date, range), { awayAsk: this.db.awayAsk || [] }),
      awayAnswer: async (o) => { const r = this.awayAnswer(o); this.bumpCache(); return r; },
      weekly: async ({ date }) => { const mon = require('../../lib/weekly').monOf(date || dateOf()); return { mon, rep: this.weekly.get(mon), list: this.weekly.list() }; },
      weeklyMake: async ({ date }) => this.weekly.make(date, false),
      awaySkipAll: async () => { const n = (this.db.awayAsk || []).length; this.db.awayAsk = []; this.save(); return n ? `${n} 段都记成不算` : '没有待选的'; },
      journalGet: async ({ date }) => { date = date || dateOf(); return { j: this.journal.get(date), recent: Array.from({ length: 8 }, (_, i) => addDays(dateOf(), 1 - i)).map(d => ({ date: d, p: this.journal.progress(this.journal.get(d)) })), set: this.db.jset, subjects: this.db.subjects.filter(s => !s.hidden).map(s => ({ id: s.id, name: s.name, color: s.color })), timer: this.timerByDay(date), today: dateOf() }; },
      plan: async ({ date, items }) => { const r = this.journal.plan(date || dateOf(), items); if (this.sync) this.sync.mark('journal:' + (date || dateOf())); return r; },
      toggle: async ({ date, i, done }) => { const r = this.journal.toggle(date || dateOf(), i, done); if (this.sync) this.sync.mark('journal:' + (date || dateOf())); return r; },
      review: async ({ date, marks, improve }) => { const r = this.journal.review(date || dateOf(), marks, improve); if (this.sync) this.sync.mark('journal:' + (date || dateOf())); return r; },
      journalSet: async (o) => { const J = this.db.jset, ok = v => /^\d{2}:\d{2}$/.test(v || ''); if (ok(o.planAt)) J.planAt = o.planAt; if (ok(o.reviewAt)) J.reviewAt = o.reviewAt; if (J.reviewAt <= J.planAt) throw new Error('复盘时间要晚于计划时间'); if (o.notify != null) J.notify = !!o.notify; this.save(); return '已保存'; },
      watchList: async () => Object.assign(this.watch.list(), { aw: this.db.aw, koofr: this.sync ? this.sync.status : null, devices: this.hub.devices.filter(d => !d.self && !/:/.test(d.id) && d.type !== 'pc').map(d => ({ id: d.id, name: d.name })), subjects: this.db.subjects.filter(s => !s.hidden).map(s => ({ id: s.id, name: s.name })) }),
      koofrPull: async ({ force } = {}) => { const r = await this.sync.pullAll(!!force); if (r && r.changed) this.bumpCache(); return r; },
      koofrSync: async () => { const r = await this.sync.syncAll(); this.bumpCache(); return r; },
      setCreator: async (o) => { const r = this.watch.setCreator(o); this.bumpCache(); return r; },
      setTitle: async (o) => { const r = this.watch.setTitle(o); this.bumpCache(); return r; },
      judgeSeg: async (o) => { const r = this.watch.judgeSeg(o); this.bumpCache(); return r; },
      watchSet: async (o) => { if (o.englishCounts != null) this.watch.db.englishCounts = !!o.englishCounts; if (o.ai != null) this.watch.db.ai = !!o.ai; this.watch.save(); this.bumpCache(); return '已保存'; },
      usageStarlink: async ({ device }) => { const d = this.hub.device(device); if (!d) throw new Error('没有设备 ' + device); const cfg = this.db.aw[d.id] = this.db.aw[d.id] || {}; if (!(await this.slPull(d, cfg))) throw new Error('星链没连上，或手机上的群星链接太旧（要 0.5.5）'); this.save(); this.bumpCache(); return cfg.msg; },
      usageRefresh: async () => { await this.awPull(); this.bumpCache(); return '已重新读取各设备的使用记录'; },
      aiScan: async (o) => this.aiClassifier.scan(o || {}),
      aiAsk: async (o) => this.aiClassifier.ask(o || {}),
      aiSaveRules: async (o) => { const r = this.aiClassifier.saveRules(o || {}); this.bumpCache(); return r; },
      aiDeleteRule: async (o) => { const r = this.aiClassifier.deleteRule(o || {}); this.bumpCache(); return r; },
      quickClassify: async (o) => this.quickClassify(o || {}),
      reassign: async ({ sid }) => { const r = this.db.running; if (!r || !this.sub(sid)) throw new Error('没有在计时'); r.sid = sid; r.mode = 'manual'; this.save(); return '已改成 ' + this.sub(sid).name + '（转为手动）'; }
    };
  }
}

const short = (s, n = 40) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const splitList = v => Array.isArray(v) ? v.map(String).map(s => s.trim()).filter(Boolean) : String(v || '').split(/[,，、\n]/).map(s => s.trim()).filter(Boolean);

// dumpsys usagestats 的事件 → 前台时间段 [{f, t, pkg}]。和 ActivityWatch 安卓版一样：
// 某个 App RESUMED 开始算，它自己 PAUSED / STOPPED、别的 App RESUMED、熄屏 / 锁屏 / 关机就结束；桌面、系统界面不算。
function usageIntervals(txt, now, nowApp) {
  // 按界面实例（instanceId）跟踪：同一个 App 里从首页点进视频页，首页 PAUSED 了但 App 还在前台
  const out = [], resumed = new Map(); let cur = null, screenOn = true;
  const sys = p => /launcher|systemui|^android$|permissioncontroller|inputmethod/i.test(p);
  const fg = () => { if (!screenOn) return null; let p = null; for (const v of resumed.values()) p = v; return p && !sys(p) ? p : null; };
  const settle = t => { const p = fg(); if (cur && cur.pkg === p) return; if (cur && t - cur.f >= 1000) out.push({ f: cur.f, t, pkg: cur.pkg }); cur = p ? { pkg: p, f: t } : null; };
  let last = 0;
  for (const line of String(txt).split('\n')) {
    const m = line.match(/time="(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)" type=(\w+)(?: package=(\S+))?/); if (!m) continue;
    const t = last = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(), type = m[7], pkg = m[8] || '';
    const inst = (line.match(/instanceId=(-?\d+)/) || [])[1] || pkg;
    if (type === 'ACTIVITY_RESUMED') { resumed.delete(inst); resumed.set(inst, pkg); screenOn = true; }
    else if (type === 'ACTIVITY_PAUSED' || type === 'ACTIVITY_STOPPED') resumed.delete(inst);
    else if (type === 'SCREEN_NON_INTERACTIVE' || type === 'KEYGUARD_SHOWN' || type === 'DEVICE_SHUTDOWN') { screenOn = false; if (type === 'DEVICE_SHUTDOWN') resumed.clear(); }
    else if (type === 'SCREEN_INTERACTIVE' || type === 'KEYGUARD_HIDDEN') screenOn = true;
    settle(t);
  }
  // 最后一段：确实还是现在的前台 App 才算到现在，不然多半是漏了「切走」的事件，截到最后一条记录
  if (cur) { const end = nowApp === undefined || nowApp === cur.pkg ? now : Math.max(cur.f, last); if (end - cur.f >= 1000) out.push({ f: cur.f, t: end, pkg: cur.pkg }); }
  return out;
}

module.exports = StudyAdapter;
module.exports.usageIntervals = usageIntervals;   // 给测试用
