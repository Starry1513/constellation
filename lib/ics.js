// 极简 iCalendar(.ics) 解析：够用来读 Google / Outlook / Apple 日历的"私密 iCal 地址"。
// 支持：DTSTART/DTEND/DURATION（UTC、TZID、全天）、RRULE（DAILY/WEEKLY，INTERVAL/BYDAY/UNTIL/COUNT）、EXDATE。
// TZID 的时间按本机时区理解（你和电脑都在悉尼，够用）。
function unfold(text) { return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, ''); }

function parseDate(v, params) {
  if (!v) return null;
  const allDay = /VALUE=DATE(?!-)/.test(params || '') || /^\d{8}$/.test(v);
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/);
  if (!m) return null;
  const [, Y, M, D, h = '0', mi = '0', s = '0', z] = m;
  const d = z ? new Date(Date.UTC(+Y, +M - 1, +D, +h, +mi, +s)) : new Date(+Y, +M - 1, +D, +h, +mi, +s);
  return { d, allDay };
}

function parseDuration(v) {
  const m = String(v || '').match(/P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/);
  if (!m) return 0;
  return ((+m[1] || 0) * 7 * 86400 + (+m[2] || 0) * 86400 + (+m[3] || 0) * 3600 + (+m[4] || 0) * 60 + (+m[5] || 0)) * 1000;
}

function parse(text) {
  const events = [];
  let cur = null;
  for (const raw of unfold(text).split('\n')) {
    const line = raw.trimEnd();
    if (line === 'BEGIN:VEVENT') { cur = { exdates: [] }; continue; }
    if (line === 'END:VEVENT') { if (cur && cur.start) events.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(':'); if (i < 0) continue;
    const head = line.slice(0, i), val = line.slice(i + 1);
    const [name, ...ps] = head.split(';'); const params = ps.join(';');
    const unesc = s => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1');
    if (name === 'SUMMARY') cur.title = unesc(val);
    else if (name === 'LOCATION') cur.location = unesc(val);
    else if (name === 'UID') cur.uid = val;
    else if (name === 'DTSTART') { const p = parseDate(val, params); cur.start = p.d; cur.allDay = p.allDay; }
    else if (name === 'DTEND') cur.end = parseDate(val, params).d;
    else if (name === 'DURATION') cur.dur = parseDuration(val);
    else if (name === 'RRULE') cur.rrule = Object.fromEntries(val.split(';').map(kv => kv.split('=')));
    else if (name === 'EXDATE') for (const v of val.split(',')) { const p = parseDate(v, params); if (p) cur.exdates.push(p.d.getTime()); }
    else if (name === 'RECURRENCE-ID') cur.recurrenceId = true;
    else if (name === 'STATUS') cur.status = val;
  }
  for (const e of events) e.dur = e.end ? e.end - e.start : (e.dur || (e.allDay ? 86400000 : 3600000));
  return events.filter(e => e.status !== 'CANCELLED');
}

const DAYS = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

// 展开到 [from, to) 之间的每一次发生：[{ title, start, end, location, allDay }]
function expand(events, from, to) {
  const out = [];
  const push = (e, s) => { if (s < to && s.getTime() + e.dur > from && !e.exdates.includes(s.getTime())) out.push({ title: e.title || '(无标题)', location: e.location || '', start: new Date(s), end: new Date(s.getTime() + e.dur), allDay: e.allDay, uid: e.uid }); };
  for (const e of events) {
    const r = e.rrule;
    if (!r) { push(e, e.start); continue; }
    const until = r.UNTIL ? parseDate(r.UNTIL).d : null;
    const count = r.COUNT ? +r.COUNT : Infinity;
    const iv = +(r.INTERVAL || 1);
    let n = 0;
    if (r.FREQ === 'DAILY') {
      for (let s = new Date(e.start); s < to && n < count; s.setDate(s.getDate() + iv)) {
        if (until && s > until) break; n++; push(e, s);
      }
    } else if (r.FREQ === 'WEEKLY') {
      const by = (r.BYDAY ? r.BYDAY.split(',').map(x => DAYS[x.slice(-2)]) : [e.start.getDay()]).sort();
      const week0 = new Date(e.start); week0.setDate(week0.getDate() - week0.getDay()); // 那周的周日
      for (let w = new Date(week0); w < to && n < count; w.setDate(w.getDate() + 7 * iv)) {
        for (const dw of by) {
          const s = new Date(w); s.setDate(w.getDate() + dw); s.setHours(e.start.getHours(), e.start.getMinutes(), e.start.getSeconds(), 0);
          if (s < e.start) continue;
          if (until && s > until) { n = Infinity; break; }
          if (n++ >= count) break;
          push(e, s);
        }
      }
    } else push(e, e.start); // 月/年重复：只认第一次（课表基本都是每周）
  }
  return out.sort((a, b) => a.start - b.start);
}

module.exports = { parse, expand };
