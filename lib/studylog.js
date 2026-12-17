// 群星学习 · 每台设备干了啥。
//   · 群星自己每 30 秒看一眼每台设备（电脑前台窗口、安卓前台 App + 正在播的视频），记成一段段（segs）
//   · 安卓：系统自己记的 App 使用记录（dumpsys usagestats，和 ActivityWatch 读的同一份）拼成精确时间线（aw），群星采到的视频标题 / UP 主叠在上面
// 统计的时候把一天切成 2880 个 30 秒的格子，先铺 aw，再叠 segs，然后数格子：每小时分布、每台设备的时长、时间线。
// 视频的学习 / 摸鱼在统计时重新判一次，所以你在名单里改了 UP 主，以前的记录也跟着变。
// 数据：data/activity/YYYY-MM-DD.json，每天一个文件。
const fs = require('fs');
const path = require('path');

const SLOT = 30e3, SLOTS = 2880;
const pad2 = n => String(n).padStart(2, '0');
const dateOf = (t = Date.now()) => { const d = new Date(t); return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); };
const dayStart = date => { const [y, m, d] = date.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
const addDays = (date, n) => { const [y, m, d] = date.split('-').map(Number); return dateOf(new Date(y, m - 1, d + n).getTime()); };
const PRI = { slack: 3, study: 2, neutral: 1 };

class StudyLog {
  constructor(root) { this.dir = path.join(root, 'data', 'activity'); fs.mkdirSync(this.dir, { recursive: true }); this.cache = {}; }
  file(date) { return path.join(this.dir, date + '.json'); }
  load(date) {
    if (this.cache[date]) return this.cache[date];
    let d = null; try { d = JSON.parse(fs.readFileSync(this.file(date), 'utf8')); } catch (e) {}
    d = d || { date, devs: {} };
    if (date === dateOf()) { this.cache = { [date]: d }; }
    return d;
  }
  save(date) {
    clearTimeout(this.sT);
    this.sT = setTimeout(() => { const d = this.cache[date]; if (!d) return; try { const t = this.file(date) + '.tmp'; fs.writeFileSync(t, JSON.stringify(d)); fs.renameSync(t, this.file(date)); if (this.onSave) this.onSave(date); } catch (e) {} }, 2000);
  }
  dev(d, id) { return d.devs[id] = d.devs[id] || { segs: [] }; }

  // s = { cat, sid, cls, label, ti?, plat?, cr?, pulse?, why? }
  sample(id, s, at = Date.now()) {
    const date = dateOf(at), D = this.load(date), v = this.dev(D, id), last = v.segs[v.segs.length - 1];
    const same = last && last.label === s.label && (last.ti || '') === (s.ti || '') && last.cat === s.cat && (last.sid || null) === (s.sid || null) && at - last.t < 75e3;
    if (same) { last.t = at + SLOT; if (s.pulse) last.pulse = s.pulse; }
    else { v.segs.push(Object.assign({ f: at, t: at + SLOT }, strip(s))); if (v.segs.length > 4000) v.segs.splice(0, 1000); }
    this.save(date);
  }
  // 没碰设备的时间段：lv 3 = 没动满 3 分钟（摸鱼和其他不算），lv 10 = 没动满 10 分钟（学习也不算）
  idle(id, lv, f, t) {
    const date = dateOf(t), D = this.load(date), v = this.dev(D, id), L = v.idle = v.idle || [];
    const last = [...L].reverse().find(x => x.lv === lv);
    if (last && f <= last.t + 1000) last.t = Math.max(last.t, t); else L.push({ lv, f, t });
    if (L.length > 2000) L.splice(0, 500);
    this.save(date);
  }
  // 离开电脑回来时你选的「这段时间在干啥」：盖在最上面（不受「没碰设备」规则影响）
  away(id, f, t, s) {
    const date = dateOf(f), D = this.load(date), v = this.dev(D, id), L = v.away = v.away || [];
    L.push(Object.assign({ f, t }, s)); this.save(date);
    if (date !== dateOf()) { try { fs.writeFileSync(this.file(date), JSON.stringify(D)); if (this.onSave) this.onSave(date); } catch (e) {} }
  }
  setAw(id, date, events) { const D = this.load(date); this.dev(D, id).aw = events; this.dev(D, id).awAt = Date.now(); if (date === dateOf()) this.save(date); else { try { fs.writeFileSync(this.file(date), JSON.stringify(D)); if (this.onSave) this.onSave(date); } catch (e) {} } }

  // 一天 → 每台设备每个格子是什么。R = { seg(seg, dev) → {cat,sid,cls}, aw(ev) → {cat,sid,cls,label} }
  slots(date, R) {
    const D = this.load(date), t0 = dayStart(date), out = {};
    for (const [id, v] of Object.entries(D.devs)) {
      const S = new Array(SLOTS).fill(null), hasAw = Array.isArray(v.aw) && v.aw.length;
      const put = (f, t, x) => { const a = Math.max(0, Math.floor((f - t0) / SLOT)), b = Math.min(SLOTS, Math.ceil((t - t0) / SLOT)); for (let i = a; i < b; i++) S[i] = x; };
      if (hasAw) for (const e of v.aw) { const c = R.aw(e, id); if (c) put(e.f, e.t, c); }
      for (const g of v.segs || []) {
        if (hasAw && !g.plat) continue;                    // 有 ActivityWatch 的设备：群星只补视频标题 / UP 主
        const c = R.seg(g, id); if (!c) continue;
        put(g.f, g.t, Object.assign({}, g, c));
      }
      // 没碰设备：3 分钟起只留学习，10 分钟起全不算（ActivityWatch 记的前台时长也一样扣掉）
      for (const m of v.idle || []) {
        const a = Math.max(0, Math.floor((m.f - t0) / SLOT)), b = Math.min(SLOTS, Math.ceil((m.t - t0) / SLOT));
        for (let i = a; i < b; i++) if (S[i] && (m.lv >= 10 || S[i].cat !== 'study')) S[i] = null;
      }
      for (const g of v.away || []) put(g.f, g.t, { cat: g.cat, sid: g.sid || null, cls: g.cat === 'study' ? '学习 > 离开电脑时' : '其他 > 休息', label: g.label, why: '你选的' });
      out[id] = S;
    }
    return out;
  }

  // 一天的统计：每小时分布（几台设备合起来：同一格有设备在摸鱼就算摸鱼，其次学习）、每台设备、时间线
  day(date, R, names) {
    const sl = this.slots(date, R), hours = Array.from({ length: 24 }, () => ({ study: 0, slack: 0, neutral: 0 }));
    const tot = { study: 0, slack: 0, neutral: 0 }, subj = {}, devs = [];
    for (let i = 0; i < SLOTS; i++) {
      let best = null;
      for (const S of Object.values(sl)) { const x = S[i]; if (x && (!best || PRI[x.cat] > PRI[best.cat])) best = x; }
      if (!best) continue;
      hours[Math.floor(i / 120)][best.cat] += 0.5; tot[best.cat] += 0.5;
      if (best.cat === 'study' && best.sid) subj[best.sid] = (subj[best.sid] || 0) + 0.5;
    }
    const t0 = dayStart(date);
    for (const [id, S] of Object.entries(sl)) {
      const d = { id, name: (names && names[id]) || id, study: 0, slack: 0, neutral: 0, hours: Array.from({ length: 24 }, () => ({ study: 0, slack: 0, neutral: 0 })), top: {}, segs: [] };
      let cur = null;
      for (let i = 0; i < SLOTS; i++) {
        const x = S[i];
        if (x) {
          d[x.cat] += 0.5; d.hours[Math.floor(i / 120)][x.cat] += 0.5;
          const k = x.label + '|' + x.cat, tp = d.top[k] = d.top[k] || { label: x.label, cat: x.cat, cls: x.cls, min: 0, titles: [] };
          tp.min += 0.5; if (x.ti && tp.titles.length < 5 && !tp.titles.includes(x.ti)) tp.titles.push(x.ti);
        }
        const key = x ? x.label + '|' + (x.ti || '') + '|' + x.cat : null;
        if (cur && key === cur.key && i === cur.end) { cur.end = i + 1; continue; }
        if (cur) d.segs.push(cur);
        cur = x ? { key, start: i, end: i + 1, label: x.label, ti: x.ti || '', cat: x.cat, sid: x.sid || null, cls: x.cls, why: x.why || '', plat: x.plat, cr: x.cr } : null;
      }
      if (cur) d.segs.push(cur);
      d.segs = mergeGaps(d.segs).filter(s => s.end - s.start >= 2 || s.ti).map(s => ({ f: t0 + s.start * SLOT, t: t0 + s.end * SLOT, label: s.label, ti: s.ti, cat: s.cat, sid: s.sid, cls: s.cls, why: s.why, plat: s.plat, cr: s.cr }));
      if (d.segs.length > 400) d.segs = d.segs.slice(-400);
      d.top = Object.values(d.top).sort((a, b) => b.min - a.min).slice(0, 15);
      if (d.study + d.slack + d.neutral > 0) devs.push(d);
    }
    devs.sort((a, b) => (b.study + b.slack + b.neutral) - (a.study + a.slack + a.neutral));
    return { date, hours, tot, subj, devs };
  }
}

// 中间断开不到 1 分钟的同一件事连起来（切出去回个消息）
function mergeGaps(segs) {
  const out = [];
  for (const s of segs) {
    const p = out[out.length - 1];
    if (p && p.key === s.key && s.start - p.end <= 2) { p.end = s.end; continue; }
    out.push(Object.assign({}, s));
  }
  return out;
}
function strip(s) { const o = {}; for (const k of ['cat', 'sid', 'cls', 'label', 'ti', 'plat', 'cr', 'pulse', 'why', 'app']) if (s[k] != null && s[k] !== '') o[k] = s[k]; return o; }

module.exports = { StudyLog, dateOf, dayStart, addDays };
