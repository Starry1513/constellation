// 每周复盘：每周日晚上（错过了就下次开机补）自动把这一周的学习 / 摸鱼 / 其他时长、各科、各设备、最常摸鱼的东西、
// 计划完成情况、和上周比、从开始记录到现在的累计，整理成一份；有 DeepSeek key 就再让 AI 写几段点评和下周建议。
// 存在 data/weekly/<周一日期>.json，统计页「按周」能看，生成时弹电脑通知、发到手机。
const fs = require('fs'), path = require('path'), https = require('https');
const { dateOf, addDays } = require('./studylog');

const hm = m => { m = Math.round(m || 0); return m < 60 ? m + ' 分钟' : Math.floor(m / 60) + ' 小时' + (m % 60 ? ' ' + (m % 60) + ' 分' : ''); };
const monOf = ds => { const [y, m, d] = ds.split('-').map(Number), wd = (new Date(y, m - 1, d).getDay() + 6) % 7; return addDays(ds, -wd); };

class Weekly {
  constructor(study) {
    this.s = study; this.hub = study.hub;
    this.dir = path.join(this.hub.root, 'data', 'weekly'); fs.mkdirSync(this.dir, { recursive: true });
    this.cacheF = path.join(this.dir, '_days.json');
    try { this.days = JSON.parse(fs.readFileSync(this.cacheF, 'utf8')); } catch (e) { this.days = {}; }
  }
  file(mon) { return path.join(this.dir, mon + '.json'); }
  get(mon) { try { return JSON.parse(fs.readFileSync(this.file(mon), 'utf8')); } catch (e) { return null; } }
  list() { return fs.readdirSync(this.dir).filter(f => /^\d{4}-\d\d-\d\d\.json$/.test(f)).map(f => f.slice(0, 10)).sort().reverse(); }

  /** 从开始记录到现在：每天的学习 / 摸鱼 / 其他（过去的天缓存起来） */
  allTime() {
    const dir = path.join(this.hub.root, 'data', 'activity'), today = dateOf();
    const dates = fs.readdirSync(dir).filter(f => /^\d{4}-\d\d-\d\d\.json$/.test(f)).map(f => f.slice(0, 10)).sort();
    const R = this.s.resolver(), names = this.s.names(); let dirty = false;
    const tot = { study: 0, slack: 0, neutral: 0 };
    for (const ds of dates) {
      let t = ds < today ? this.days[ds] : null;
      if (!t) { const d = this.s.log.day(ds, R, names); t = { study: d.tot.study, slack: d.tot.slack, neutral: d.tot.neutral }; if (ds < today) { this.days[ds] = t; dirty = true; } }
      tot.study += t.study; tot.slack += t.slack; tot.neutral += t.neutral;
    }
    if (dirty) try { fs.writeFileSync(this.cacheF, JSON.stringify(this.days)); } catch (e) {}
    return { from: dates[0] || today, days: dates.length, tot };
  }

  /** 整理一周的数字 */
  numbers(mon) {
    const w = this.s.stats(mon, 'week'), prev = this.s.stats(addDays(mon, -7), 'week');
    const sum = (st, k) => st.days.reduce((a, x) => a + (x.tot[k] || 0), 0);
    const tot = { study: sum(w, 'study'), slack: sum(w, 'slack'), neutral: sum(w, 'neutral') };
    const ptot = { study: sum(prev, 'study'), slack: sum(prev, 'slack'), neutral: sum(prev, 'neutral') };
    const subName = id => ((w.subjects || []).find(s => s.id === id) || {}).name || id;
    const subj = {}; for (const [k, v] of Object.entries(w.subj)) subj[subName(k)] = Math.round(v);
    const timer = {}; for (const [k, v] of Object.entries(w.timer)) timer[subName(k)] = Math.round(v);
    const days = w.days.filter(d => !d.future).map(d => ({ date: d.date, study: Math.round(d.tot.study), slack: Math.round(d.tot.slack), neutral: Math.round(d.tot.neutral), plan: d.plan }));
    const best = days.slice().sort((a, b) => b.study - a.study)[0], worst = days.slice().sort((a, b) => b.slack - a.slack)[0];
    const plans = days.filter(d => d.plan && d.plan.total), planDone = plans.reduce((a, d) => a + (d.plan.done || 0), 0), planTotal = plans.reduce((a, d) => a + (d.plan.total || 0), 0);
    return {
      from: w.from, to: w.to, tot, prev: ptot, days, subj, timer,
      devs: w.devs.map(v => ({ name: v.name, study: Math.round(v.study), slack: Math.round(v.slack), neutral: Math.round(v.neutral) })),
      topSlack: w.top.filter(t => t.cat === 'slack').slice(0, 6).map(t => ({ label: t.label, dev: t.dev, min: Math.round(t.min) })),
      topStudy: w.top.filter(t => t.cat === 'study').slice(0, 6).map(t => ({ label: t.label, dev: t.dev, min: Math.round(t.min) })),
      best: best && best.study ? best : null, worst: worst && worst.slack ? worst : null,
      plan: { days: plans.length, done: planDone, total: planTotal },
      all: this.allTime()
    };
  }

  /** 没有 AI 时的文字版总结 */
  plain(n) {
    const d = (a, b) => { const x = Math.round(a - b); return x === 0 ? '和上周一样' : (x > 0 ? '比上周多 ' : '比上周少 ') + hm(Math.abs(x)); };
    const L = [`本周（${n.from.slice(5)} – ${n.to.slice(5)}）学习 ${hm(n.tot.study)}（${d(n.tot.study, n.prev.study)}），摸鱼 ${hm(n.tot.slack)}（${d(n.tot.slack, n.prev.slack)}），其他 ${hm(n.tot.neutral)}。`];
    if (n.best) L.push(`学得最多的一天是 ${n.best.date.slice(5)}（${hm(n.best.study)}）；摸鱼最多的是 ${n.worst ? n.worst.date.slice(5) + '（' + hm(n.worst.slack) + '）' : '—'}。`);
    if (n.topSlack.length) L.push('摸鱼主要花在：' + n.topSlack.slice(0, 3).map(t => `${t.label}（${t.dev}，${hm(t.min)}）`).join('、') + '。');
    if (n.plan.total) L.push(`写了 ${n.plan.days} 天计划，完成 ${n.plan.done}/${n.plan.total} 项。`); else L.push('这周没写计划。');
    L.push(`从 ${n.all.from} 开始记录到现在（${n.all.days} 天）：累计学习 ${hm(n.all.tot.study)}，摸鱼 ${hm(n.all.tot.slack)}，其他 ${hm(n.all.tot.neutral)}。`);
    return L.join('\n');
  }

  ai(n) {
    const k = this.hub.adapter('keys'), cfg = k ? k.get('deepseek') : {};
    if (!cfg || !cfg.key) return Promise.resolve(null);
    const prompt = `你是我的学习教练。下面是我这一周（周一到周日）各设备上的时间记录（单位：分钟），由一个自动记录工具统计：\n${JSON.stringify(n)}\n\n说明：tot 是本周学习/摸鱼/其他总时长；prev 是上周；subj 是按设备活动自动算的各科学习时长，timer 是我手动计时的；topSlack 是最耗时的摸鱼内容；plan 是每日计划完成情况；all 是从开始记录到现在的累计。\n\n用中文写一份周复盘，直接对我说话，语气坦诚、具体，不要客套和空话：\n1. 一段话总结这周（学了多久、摸鱼多久、和上周比）\n2. 做得好的地方（1～3 条，要具体到哪天、哪一科）\n3. 摸鱼的规律（什么时候、在哪台设备、被什么吸走），1～3 条\n4. 下周可以执行的 3 条建议（具体到时间段、设备或 App）\n5. 一句话说累计到现在的情况\n不要用表格，用短段落和短列表，总共 350 字以内。时长一律写成「X 小时 Y 分」，不要写成多少分钟。`;
    const body = Buffer.from(JSON.stringify({ model: cfg.model || 'deepseek-chat', messages: [{ role: 'user', content: prompt }], temperature: 0.5, max_tokens: 900 }));
    return new Promise(ok => {
      const r = https.request('https://api.deepseek.com/chat/completions', { method: 'POST', timeout: 60000, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.key, 'Content-Length': body.length } }, res => {
        let d = ''; res.setEncoding('utf8'); res.on('data', c => { d += c; });
        res.on('end', () => { try { const j = JSON.parse(d); ok(j.choices ? j.choices[0].message.content : null); } catch (e) { ok(null); } });
      });
      r.on('error', () => ok(null)); r.on('timeout', () => r.destroy()); r.end(body);
    });
  }

  async make(date, notify) {
    const mon = monOf(date || dateOf()), n = this.numbers(mon);
    const rep = { mon, at: Date.now(), n, plain: this.plain(n), ai: await this.ai(n) };
    fs.writeFileSync(this.file(mon), JSON.stringify(rep, null, 1));
    if (this.onSave) this.onSave(mon);
    if (notify) this.notify(rep);
    return rep;
  }

  notify(rep) {
    const n = rep.n, line = `本周学习 ${hm(n.tot.study)}，摸鱼 ${hm(n.tot.slack)}；累计学习 ${hm(n.all.tot.study)}`;
    const port = ((this.hub.cfg || {}).http || {}).port || 8787;
    const v = this.hub.adapter('vocab'); if (v && v.toast && (process.platform === 'win32' || process.platform === 'darwin')) try { v.toast('群星 · 每周复盘', line + '。点开看完整复盘', `http://127.0.0.1:${port}/study.html#stats`); } catch (e) {}
    const sl = this.hub.adapter('starlink');   // 发到在线的手机 / 平板（星链 Ping 会在手机上弹通知）
    if (sl) for (const d of this.hub.devices) { if (d.self || d.type === 'pc') continue; try { this.hub.action('starlink', 'ping', { device: d.id, msg: '群星每周复盘：' + line }).catch(() => {}); } catch (e) {} }
  }

  /** 每 30 分钟看一次：周日 21 点以后、或者上周的还没做（电脑周日没开） → 生成 */
  tick() {
    const now = new Date(), today = dateOf(), mon = monOf(today);
    if (now.getDay() === 0 && now.getHours() >= 21 && !this.get(mon)) return this.make(today, true).catch(() => {});
    const last = addDays(mon, -7);
    if (!this.get(last) && fs.existsSync(path.join(this.hub.root, 'data', 'activity', last + '.json')) || (!this.get(last) && fs.existsSync(path.join(this.hub.root, 'data', 'activity', addDays(last, 6) + '.json'))))
      return this.make(last, true).catch(() => {});
  }
}
module.exports = { Weekly, monOf };
