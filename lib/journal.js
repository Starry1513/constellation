// 群星学习 · 早计划、晚复盘（照 Buddy Pet 的 journal.js 改的）。
//   早上写 1–8 件要做的事，每件可以挂一个科目；白天做完一件勾一件；
//   晚上逐条标完成 / 没完成，没完成的必须写原因，再写一句明天想改进的。昨天忘了可以补。
// 数据：data/journal/YYYY-MM-DD.json，每天一个文件。
const fs = require('fs');
const path = require('path');

const MAX_ITEMS = 8, LIM = { text: 80, reason: 160, improve: 300 };
const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, n);
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

class Journal {
  constructor(root) { this.dir = path.join(root, 'data', 'journal'); fs.mkdirSync(this.dir, { recursive: true }); }
  file(date) { return path.join(this.dir, date + '.json'); }
  get(date) {
    if (!isDate(date)) throw new Error('日期不对');
    try { return JSON.parse(fs.readFileSync(this.file(date), 'utf8')); } catch (e) { return { date, items: [], planAt: null, reviewAt: null, improve: '' }; }
  }
  put(j) { const t = this.file(j.date) + '.tmp'; fs.writeFileSync(t, JSON.stringify(j, null, 1)); fs.renameSync(t, this.file(j.date)); return j; }

  // 写 / 改计划：items = [{text, sid}]；已有条目的完成状态按文字保留
  plan(date, items) {
    const j = this.get(date), old = new Map(j.items.map(it => [it.text, it]));
    j.items = (Array.isArray(items) ? items : []).slice(0, MAX_ITEMS).map(it => {
      const text = clean(it && it.text, LIM.text); if (!text) return null;
      const o = old.get(text) || {};
      return { text, sid: (it && it.sid) || null, done: !!o.done, reason: o.reason || '' };
    }).filter(Boolean);
    if (!j.items.length) throw new Error('至少写一件事');
    j.planAt = j.planAt || Date.now();
    return this.put(j);
  }
  toggle(date, i, done) { const j = this.get(date), it = j.items[+i]; if (!it) throw new Error('没有这条'); it.done = !!done; if (done) it.reason = ''; return this.put(j); }

  // 复盘：marks = [{done, reason}]，没完成的必须写原因
  review(date, marks, improve) {
    const j = this.get(date);
    if (!j.planAt) throw new Error('这天没写计划，没法复盘');
    j.items.forEach((it, i) => { const m = (marks || [])[i] || {}; it.done = !!m.done; it.reason = it.done ? '' : clean(m.reason, LIM.reason); });
    const miss = j.items.filter(it => !it.done && !it.reason);
    if (miss.length) throw new Error('没完成的要写原因：' + miss.map(it => it.text).join('、'));
    j.improve = clean(improve, LIM.improve); j.reviewAt = Date.now();
    return this.put(j);
  }

  progress(j) { return j && j.planAt ? { total: j.items.length, done: j.items.filter(x => x.done).length, reviewed: !!j.reviewAt } : null; }
}

module.exports = { Journal };
