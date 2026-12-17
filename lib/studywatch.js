// 群星学习 · 看视频是在学还是在摸鱼。顺序：
//   1. 行为：这台设备 5 分钟内用过群星学习（取词、标记、收进笔记本、开着实时字幕）→ 算学英语
//   2. UP 主：每个 UP 主只判一次（第一次见到时问一次 DeepSeek，或者你自己在名单里定），之后直接查名单
//      学习区 → 学习；娱乐 → 摸鱼；「看具体视频」→ 往下看标题
//   3. 标题：命中科目关键词 → 学习；否则每个新标题问一次 DeepSeek，结果缓存
//   4. 什么都拿不到（在刷首页 / 推荐流）→ 摸鱼
// 数据：data/study_watch.json（UP 主名单、标题缓存、设置）。发给 DeepSeek 的只有平台名、UP 主名和视频标题。
const fs = require('fs');
const path = require('path');
const https = require('https');
const { PLAT } = require('./studycat');

const PULSE_MS = 5 * 60e3;
const ckey = (plat, name) => plat + ':' + String(name || '').trim().toLowerCase();
const tkey = (plat, title) => plat + ':' + String(title || '').trim().toLowerCase().slice(0, 200);

class StudyWatch {
  constructor(hub, study) {
    this.hub = hub; this.study = study;
    this.file = path.join(hub.root, 'data', 'study_watch.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = null; }
    this.db = Object.assign({ creators: {}, titles: {}, englishCounts: true, ai: true }, this.db || {});
    this.pulses = []; this.queue = []; this.busy = false; this.aiErr = ''; this.aiAt = 0; this.web = {};
  }
  save() { clearTimeout(this.sT); this.sT = setTimeout(() => { try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.db, null, 1)); fs.renameSync(t, this.file); if (this.onSave) this.onSave(); } catch (e) {} }, 800); }

  // ---------- 行为信号 ----------
  pulse(dev, what) { this.pulses.push({ dev: dev || null, what: String(what || ''), at: Date.now() }); if (this.pulses.length > 200) this.pulses.splice(0, 100); }
  recentPulse(dev, at = Date.now()) {
    for (let i = this.pulses.length - 1; i >= 0; i--) {
      const p = this.pulses[i]; if (at - p.at > PULSE_MS) break;
      if (p.at <= at + 1000 && (!p.dev || p.dev === dev)) return p;
    }
    return null;
  }
  english() { const S = this.study.db.subjects; return S.find(s => !s.hidden && (s.name === '英语' || (s.keywords || []).includes('english'))) || null; }

  // ---------- 油猴脚本报来的（网页上能读到 UP 主） ----------
  webReport(b, dev) {
    const plat = PLAT[b.platform] ? b.platform : null; if (!plat) return { ok: false };
    this.web[dev] = { plat, creator: String(b.creator || '').slice(0, 80), title: String(b.title || '').slice(0, 200), url: String(b.url || '').slice(0, 300), playing: !!b.playing, at: Date.now() };
    return { ok: true };
  }
  webFor(dev, plat) { const w = this.web[dev]; return w && Date.now() - w.at < 40e3 && (!plat || w.plat === plat) ? w : null; }

  // 在笔记本里收过这个 UP 主的视频 = 学习区 UP 主（你自己在名单里改过的不动）
  learnCreator(plat, name, why) {
    if (!PLAT[plat] || !name) return;
    const k = ckey(plat, name), c = this.db.creators[k];
    if (c && c.by === 'me') return;
    const en = this.english();
    this.db.creators[k] = Object.assign(c || { plat, name: String(name).trim(), titles: [], seen: Date.now() }, { verdict: 'study', sid: en ? en.id : null, by: 'capture', reason: why || '收进过英语笔记本', at: Date.now() });
    this.save();
  }

  // ---------- 判定 ----------
  // v = { plat, creator, title, dev, at, pulse }；ask=false 时只查缓存不发请求（翻历史统计时用）
  verdict(v, ask = true) {
    const en = this.english(), P = PLAT[v.plat] ? PLAT[v.plat].name : v.plat;
    if (v.pulse) return { cat: 'study', sid: en ? en.id : null, why: '在用群星学习（' + v.pulse + '）' };
    let c = null;
    if (v.creator) {
      const k = ckey(v.plat, v.creator); c = this.db.creators[k];
      if (!c) { c = this.db.creators[k] = { plat: v.plat, name: String(v.creator).trim(), titles: [], seen: Date.now(), verdict: null }; this.save(); }
      if (v.title && !c.titles.includes(v.title)) { c.titles.unshift(v.title); c.titles.length = Math.min(c.titles.length, 8); this.save(); }
      if (c.verdict === 'study') return { cat: 'study', sid: c.sid || (en && en.id) || null, why: `${P} UP主「${c.name}」在学习名单里` };
      if (c.verdict === 'slack') return { cat: 'slack', sid: null, why: `${P} UP主「${c.name}」是娱乐` };
      if (!c.verdict && ask) this.ask({ type: 'creator', key: k });
    }
    if (v.title) {
      const t = String(v.title).toLowerCase();
      for (const s of this.study.db.subjects) {
        if (s.hidden) continue;
        const k = [s.name, ...(s.keywords || [])].find(k => k && String(k).length >= 2 && t.includes(String(k).toLowerCase()));
        if (k) return { cat: 'study', sid: s.id, why: `标题含「${k}」` };
      }
      const tk = tkey(v.plat, v.title), r = this.db.titles[tk];
      if (r && r.verdict) return { cat: r.verdict === 'study' ? 'study' : 'slack', sid: r.verdict === 'study' ? (r.sid || null) : null, why: (r.by === 'me' ? '你判的' : 'AI 看标题') + '：' + (r.reason || '') };
      if (ask) this.ask({ type: 'title', key: tk, plat: v.plat, title: v.title, creator: v.creator || '' });
      return { cat: 'slack', sid: null, pending: true, why: c && c.verdict === 'mixed' ? `UP主「${c.name}」要看具体视频，等 AI 看标题` : '等 AI 看标题' };
    }
    if (c && !c.verdict) return { cat: 'slack', sid: null, pending: true, why: `等 AI 判 UP主「${c.name}」` };
    return { cat: 'slack', sid: null, why: `在${P}刷推荐（没拿到视频标题）` };
  }

  // ---------- DeepSeek：一个一个问，问过的记住 ----------
  ask(job) {
    if (!this.db.ai || this.queue.some(j => j.key === job.key)) return;
    if (this.failed && this.failed[job.key] && Date.now() - this.failed[job.key] < 30 * 60e3) return;
    this.queue.push(job); this.pump();
  }
  ds() { const k = this.hub.adapter('keys'); return k ? k.get('deepseek') : {}; }
  async pump() {
    if (this.busy || !this.queue.length) return;
    const { key, model } = this.ds();
    if (!key) { this.aiErr = '没填 DeepSeek key（API 设置里填一次），新的 UP 主 / 标题先按摸鱼算，可以在名单里手动改'; this.queue = []; return; }
    this.busy = true;
    const job = this.queue.shift();
    try {
      const out = await this.deepseek(key, model || 'deepseek-chat', this.prompt(job));
      const j = JSON.parse((out.match(/\{[\s\S]*\}/) || ['{}'])[0]);
      const sub = this.study.db.subjects.find(s => !s.hidden && j.subject && s.name === String(j.subject).trim());
      const en = this.english();
      if (job.type === 'creator') {
        const c = this.db.creators[job.key];
        if (c && c.by !== 'me') Object.assign(c, { verdict: ['study', 'slack', 'mixed'].includes(j.verdict) ? j.verdict : 'mixed', sid: sub ? sub.id : (j.verdict === 'study' && en ? en.id : null), reason: String(j.reason || '').slice(0, 120), by: 'ai', at: Date.now() });
      } else {
        const v = j.verdict === 'study' ? 'study' : 'slack';
        this.db.titles[job.key] = { verdict: v, sid: v === 'study' ? (sub ? sub.id : (en ? en.id : null)) : null, reason: String(j.reason || '').slice(0, 120), by: 'ai', at: Date.now(), plat: job.plat, title: job.title, creator: job.creator };
        const ks = Object.keys(this.db.titles); if (ks.length > 3000) for (const k of ks.slice(0, 500)) delete this.db.titles[k];
      }
      this.aiErr = ''; this.aiAt = Date.now(); this.save();
    } catch (e) { this.aiErr = 'DeepSeek：' + e.message; (this.failed = this.failed || {})[job.key] = Date.now(); }
    this.busy = false;
    setTimeout(() => this.pump(), 300);
  }
  prompt(job) {
    const subs = this.study.db.subjects.filter(s => !s.hidden).map(s => `- ${s.name}（关键词：${(s.keywords || []).slice(0, 8).join('、') || '无'}）`).join('\n');
    const en = this.db.englishCounts ? '英语原声的内容（vlog、访谈、讲解等，用来练听力和英语思维）也算「英语」。' : '只有讲英语知识的内容才算「英语」，纯英文原声的娱乐视频算摸鱼。';
    const head = `我在用一个时间记录工具，要判断我看的视频是学习还是摸鱼。我的学习科目：\n${subs}\n${en}`;
    if (job.type === 'creator') {
      const c = this.db.creators[job.key] || {}, P = (PLAT[c.plat] || {}).name || c.plat;
      return `${head}\n\n平台：${P}\nUP主/博主：${c.name}\n我看过他的视频：\n${(c.titles || []).slice(0, 5).map(t => '- ' + t).join('\n') || '（还没拿到标题）'}\n\n根据你对这个博主的了解和这些标题，判断他整体属于：study（基本都是我某个科目的学习内容）、slack（娱乐为主）、mixed（学习娱乐都有，要看具体视频）。拿不准就 mixed。\n只输出一行 JSON：{"verdict":"study|slack|mixed","subject":"科目名（study 时填，必须是上面列的）","reason":"一句话"}`;
    }
    return `${head}\n\n平台：${(PLAT[job.plat] || {}).name || job.plat}\nUP主：${job.creator || '不知道'}\n视频标题：${job.title}\n\n这个视频对我来说是学习还是摸鱼？\n只输出一行 JSON：{"verdict":"study|slack","subject":"科目名（study 时填，必须是上面列的）","reason":"一句话"}`;
  }
  deepseek(key, model, prompt) {
    const body = Buffer.from(JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.2, max_tokens: 200 }));
    return new Promise((ok, no) => {
      const r = https.request('https://api.deepseek.com/chat/completions', { method: 'POST', timeout: 40000, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'Content-Length': body.length } }, res => {
        let d = ''; res.setEncoding('utf8'); res.on('data', c => { d += c; });
        res.on('end', () => { try { const j = JSON.parse(d); if (!j.choices) return no(new Error((j.error || {}).message || ('HTTP ' + res.statusCode))); ok(j.choices[0].message.content || ''); } catch (e) { no(new Error('返回看不懂')); } });
      });
      r.on('error', no); r.on('timeout', () => r.destroy(new Error('超时'))); r.end(body);
    });
  }

  // ---------- 名单管理 ----------
  list() {
    const subName = id => (this.study.sub(id) || {}).name || '';
    const creators = Object.entries(this.db.creators).map(([k, c]) => ({ key: k, plat: c.plat, platName: (PLAT[c.plat] || {}).name || c.plat, name: c.name, verdict: c.verdict, sid: c.sid, subject: subName(c.sid), by: c.by, reason: c.reason, titles: (c.titles || []).slice(0, 4), seen: c.seen }))
      .sort((a, b) => (b.seen || 0) - (a.seen || 0));
    const titles = Object.entries(this.db.titles).map(([k, t]) => Object.assign({ key: k, subject: subName(t.sid) }, t)).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 80);
    return { creators, titles, englishCounts: this.db.englishCounts, ai: this.db.ai, aiErr: this.aiErr, queue: this.queue.length };
  }
  setCreator({ key, verdict, sid, plat, name }) {
    if (!key && plat && name) key = ckey(plat, name);
    const c = this.db.creators[key] || (PLAT[plat] && name ? (this.db.creators[key] = { plat, name: String(name).trim(), titles: [], seen: Date.now() }) : null);
    if (!c) throw new Error('名单里没有这个 UP 主');
    if (verdict === 'delete') { delete this.db.creators[key]; this.save(); return '已从名单删掉（下次见到再判一次）'; }
    if (!['study', 'slack', 'mixed'].includes(verdict)) throw new Error('要 study / slack / mixed');
    const en = this.english();
    Object.assign(c, { verdict, sid: verdict === 'study' ? (sid || (en && en.id) || null) : null, by: 'me', reason: '你定的', at: Date.now() });
    this.save(); return `「${c.name}」→ ${verdict === 'study' ? '学习' : verdict === 'slack' ? '摸鱼' : '看具体视频'}`;
  }
  setTitle({ key, verdict, sid }) {
    const t = this.db.titles[key]; if (!t) throw new Error('没有这条');
    if (!['study', 'slack'].includes(verdict)) throw new Error('要 study / slack');
    const en = this.english();
    Object.assign(t, { verdict, sid: verdict === 'study' ? (sid || (en && en.id) || null) : null, by: 'me', reason: '你改的', at: Date.now() });
    this.save(); return '已改';
  }
  // 统计页上直接改判一段视频：有 UP 主就改 UP 主，没有就改这个标题
  judgeSeg({ plat, creator, title, verdict, sid }) {
    if (creator) return this.setCreator({ plat, name: creator, key: ckey(plat, creator), verdict, sid });
    if (!title) throw new Error('这段没有 UP 主也没有标题，改不了');
    const k = tkey(plat, title);
    this.db.titles[k] = this.db.titles[k] || { plat, title, at: Date.now() };
    return this.setTitle({ key: k, verdict, sid });
  }
}

module.exports = StudyWatch;
