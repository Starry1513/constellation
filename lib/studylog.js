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
      if (hasAw) for (const e of v.aw) { const c = R.aw(e, id); if (c) put(e.f, e.t, Object.assign({ pkg: e.pkg || '' }, c)); }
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
      for (const g of v.away || []) put(g.f, g.t, { cat: g.cat, sid: g.sid || null, cls: g.cat === 'study' ? '工作/学习 > 离开电脑时' : '其他 > 休息', label: g.label, why: '你选的' });
      out[id] = S;
    }
    return out;
  }

  // 一天的统计：每小时分布（几台设备合起来：同一格有设备在摸鱼就算摸鱼，其次学习）、合并 24h 色带、深度心流指标、每台设备、时间线
  day(date, R, names) {
    const sl = this.slots(date, R), hours = Array.from({ length: 24 }, () => ({ study: 0, slack: 0, neutral: 0 }));
    const tot = { study: 0, slack: 0, neutral: 0 }, subj = {}, devs = [];
    const devEntries = Object.entries(sl);
    const merged = new Array(SLOTS).fill(null);
    for (let i = 0; i < SLOTS; i++) {
      let best = null, bestDev = null;
      for (const [id, S] of devEntries) {
        const x = S[i];
        if (x && (!best || PRI[x.cat] > PRI[best.cat])) { best = x; bestDev = id; }
      }
      if (!best) continue;
      merged[i] = { x: best, devId: bestDev };
      hours[Math.floor(i / 120)][best.cat] += 0.5; tot[best.cat] += 0.5;
      if (best.cat === 'study' && best.sid) subj[best.sid] = (subj[best.sid] || 0) + 0.5;
    }
    const t0 = dayStart(date);
    const ribbon = buildRibbon(merged, t0, names);
    const focus = computeFocus(merged, hours, t0);
    for (const [id, S] of devEntries) {
      const d = { id, name: (names && names[id]) || id, study: 0, slack: 0, neutral: 0, hours: Array.from({ length: 24 }, () => ({ study: 0, slack: 0, neutral: 0 })), top: {}, segs: [] };
      let cur = null;
      for (let i = 0; i < SLOTS; i++) {
        const x = S[i];
        if (x) {
          d[x.cat] += 0.5; d.hours[Math.floor(i / 120)][x.cat] += 0.5;
          const k = x.label + '|' + x.cat;
          const tp = d.top[k] = d.top[k] || { label: x.label, cat: x.cat, cls: x.cls, min: 0, titles: [], url: x.url || '', pkg: x.app || x.pkg || '', plat: x.plat || '', cr: x.cr || '' };
          tp.min += 0.5;
          if (x.ti && tp.titles.length < 5 && !tp.titles.includes(x.ti)) tp.titles.push(x.ti);
          if (x.url && !tp.url) tp.url = x.url;
          if ((x.app || x.pkg) && !tp.pkg) tp.pkg = x.app || x.pkg;
          if (x.plat && !tp.plat) tp.plat = x.plat;
          if (x.cr && !tp.cr) tp.cr = x.cr;
        }
        const key = x ? x.label + '|' + (x.ti || '') + '|' + x.cat : null;
        if (cur && key === cur.key && i === cur.end) { cur.end = i + 1; continue; }
        if (cur) d.segs.push(cur);
        cur = x ? { key, start: i, end: i + 1, label: x.label, ti: x.ti || '', url: x.url || '', cat: x.cat, sid: x.sid || null, cls: x.cls, why: x.why || '', plat: x.plat, cr: x.cr } : null;
      }
      if (cur) d.segs.push(cur);
      d.segs = mergeGaps(d.segs).filter(s => s.end - s.start >= 2 || s.ti).map(s => ({ f: t0 + s.start * SLOT, t: t0 + s.end * SLOT, label: s.label, ti: s.ti, url: s.url || '', cat: s.cat, sid: s.sid, cls: s.cls, why: s.why, plat: s.plat, cr: s.cr }));
      if (d.segs.length > 400) d.segs = d.segs.slice(-400);
      d.top = Object.values(d.top).sort((a, b) => b.min - a.min).slice(0, 20);
      if (d.study + d.slack + d.neutral > 0) devs.push(d);
    }
    devs.sort((a, b) => (b.study + b.slack + b.neutral) - (a.study + a.slack + a.neutral));
    return { date, hours, tot, subj, devs, ribbon, focus };
  }
}

// 24h 合并色带：把多设备融合后的 2880 格压成清晰色块，悬停可直接看起止时段、主应用与设备
function buildRibbon(merged, t0, names) {
  const raw = [];
  let cur = null;
  for (let i = 0; i < SLOTS; i++) {
    const m = merged[i];
    if (!m) { if (cur) { raw.push(cur); cur = null; } continue; }
    const x = m.x, key = x.cat + '|' + x.label + '|' + m.devId;
    if (cur && cur.key === key && i === cur.e) {
      cur.e = i + 1;
      if (x.ti && !cur.ti) cur.ti = x.ti;
      continue;
    }
    if (cur) raw.push(cur);
    cur = { key, s: i, e: i + 1, cat: x.cat, label: x.label || '', cls: x.cls || '', ti: x.ti || '', devId: m.devId };
  }
  if (cur) raw.push(cur);
  // 桥接同类别且间隔 <= 1 分钟的空隙（不跨越摸鱼/不同类别）
  const bridged = [];
  for (const b of raw) {
    const p = bridged[bridged.length - 1];
    if (p && p.cat === b.cat && p.label === b.label && b.s - p.e <= 2) { p.e = b.e; if (!p.ti && b.ti) p.ti = b.ti; continue; }
    bridged.push(Object.assign({}, b));
  }
  // 再按大类合并极短的同色碎片（<= 2 分钟的同类块连成连续色带，保留主导应用）
  const out = [];
  for (const b of bridged) {
    const p = out[out.length - 1];
    if (p && p.cat === b.cat && b.s - p.e <= 1) {
      const pDur = p.e - p.s, bDur = b.e - b.s;
      p.e = b.e;
      if (bDur > pDur) { p.label = b.label; p.cls = b.cls; p.ti = b.ti || p.ti; p.devId = b.devId; }
      continue;
    }
    out.push(Object.assign({}, b));
  }
  return out
    .filter(b => b.e - b.s >= 2 || out.length <= 80)
    .slice(0, 260)
    .map(b => ({
      s: b.s,
      e: b.e,
      f: t0 + b.s * SLOT,
      t: t0 + b.e * SLOT,
      min: Math.round((b.e - b.s) * 0.5),
      cat: b.cat,
      label: b.label,
      cls: b.cat === 'slack' ? '摸鱼' : (b.cls || '其他'),
      ti: b.ti || '',
      devId: b.devId,
      dev: (names && names[b.devId]) || b.devId,
    }));
}

// 深度专注质量指标（Rize / Dayflow 风格，纯从 30 秒格子计算）
// · 心流段：连续 study 格，中间允许 <= 3 分钟（6 格）的 neutral/空白（回消息/喝水），遇到 slack 或 >3 分钟空白即断开
// · 深度块：单段有效学习 >= 25 分钟
// · 摸鱼打断：学习后 5 分钟（10 格）内切入摸鱼的次数（仅计入从学习被打断，不把晚上纯休闲算成打断）
function computeFocus(merged, hours, t0) {
  const MAX_GAP_SLOTS = 6;     // 3 分钟
  const INTERRUPT_WIN = 10;    // 5 分钟
  const DEEP_MIN = 25;
  let longestMin = 0, longestSpan = null;
  let deepBlocks = 0, deepMin = 0, studyBlocks = 0;
  let curStart = -1, curLastStudy = -1, curStudySlots = 0;
  let lastStudySlot = -999, inSlackRun = false, interrupts = 0;

  const flush = () => {
    if (curStudySlots <= 0) return;
    const activeMin = curStudySlots * 0.5;
    if (activeMin >= 2) studyBlocks++;
    if (activeMin > longestMin) {
      longestMin = activeMin;
      longestSpan = { f: t0 + curStart * SLOT, t: t0 + (curLastStudy + 1) * SLOT };
    }
    if (activeMin >= DEEP_MIN) {
      deepBlocks++;
      deepMin += activeMin;
    }
    curStart = -1; curLastStudy = -1; curStudySlots = 0;
  };

  for (let i = 0; i < SLOTS; i++) {
    const m = merged[i], cat = m ? m.x.cat : null;
    if (cat === 'study') {
      if (curStart < 0 || i - curLastStudy > MAX_GAP_SLOTS + 1) {
        flush();
        curStart = i;
      }
      curLastStudy = i;
      curStudySlots++;
      lastStudySlot = i;
      inSlackRun = false;
    } else if (cat === 'slack') {
      flush();
      if (!inSlackRun && i - lastStudySlot <= INTERRUPT_WIN) interrupts++;
      inSlackRun = true;
    } else {
      if (curStart >= 0 && i - curLastStudy > MAX_GAP_SLOTS) flush();
      if (cat === 'neutral' && i - lastStudySlot > INTERRUPT_WIN) inSlackRun = false;
    }
  }
  flush();

  let peakHour = null, peakMin = 0;
  for (let h = 0; h < 24; h++) {
    const v = hours[h] ? hours[h].study : 0;
    if (v > peakMin) { peakMin = v; peakHour = h; }
  }
  const totalStudy = hours.reduce((a, h) => a + (h.study || 0), 0);
  return {
    longestMin: Math.round(longestMin),
    longestSpan,
    deepBlocks,
    deepMin: Math.round(deepMin),
    deepPct: totalStudy > 0 ? Math.round(deepMin / totalStudy * 100) : 0,
    studyBlocks,
    interrupts,
    peakHour: peakMin >= 5 ? peakHour : null,
    peakMin: Math.round(peakMin),
  };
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
function strip(s) { const o = {}; for (const k of ['cat', 'sid', 'cls', 'label', 'ti', 'url', 'plat', 'cr', 'pulse', 'why', 'app']) if (s[k] != null && s[k] !== '') o[k] = s[k]; return o; }

module.exports = { StudyLog, dateOf, dayStart, addDays };
