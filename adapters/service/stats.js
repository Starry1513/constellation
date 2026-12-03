// 能力：stats（各设备使用统计）。从 Play Trigger 的 /usage 接口拉（经 adb shell curl 到设备自身 127.0.0.1）。
// /usage 返回：{ days:[ { day, apps:[ {label, category, minutes} ] } ] }
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');

class StatsAdapter extends Adapter {
  constructor() { super('stats', ['stats']); this.cache = {}; this.at = {}; }
  async init(hub) { this.hub = hub; this.exe = hub.tool('adb'); }

  async probe() {
    const res = {};
    const adb = this.hub.adapter('adb');
    for (const d of this.hub.devices) {
      if (!d.playTrigger || !adb) continue;
      const serial = adb.serialFor(d.id);
      if (!serial) { if (this.cache[d.id]) res[d.id] = Object.assign({ stale: true }, this.cache[d.id]); continue; }
      if (this.cache[d.id] && Date.now() - this.at[d.id] < 60000) { res[d.id] = this.cache[d.id]; continue; }
      const r = await run(this.exe, ['-s', serial, 'shell', `curl -s -m 8 "http://127.0.0.1:${d.playTrigger}/usage?days=1"`], { timeoutMs: 15000 });
      const a = r.out.indexOf('{'), b = r.out.lastIndexOf('}');
      let s;
      try { s = a >= 0 && b > a ? summarize(JSON.parse(r.out.slice(a, b + 1))) : { note: '接口没就绪' }; }
      catch (e) { s = { note: '数据解析失败' }; }
      this.cache[d.id] = s; this.at[d.id] = Date.now();
      res[d.id] = s;
    }
    return res;
  }
}

function summarize(data) {
  const days = data.days || [];
  if (!days.length) return { note: '今天还没有数据' };
  const today = days[days.length - 1];
  const apps = (today.apps || []).map(x => ({ label: x.label, category: x.category, minutes: Math.round(+x.minutes || 0) }));
  let total = 0, study = 0, fun = 0;
  for (const x of apps) {
    total += x.minutes;
    if (/学习|study/i.test(x.category)) study += x.minutes;
    else if (/娱乐|fun|video|短视频/i.test(x.category)) fun += x.minutes;
  }
  apps.sort((p, q) => q.minutes - p.minutes);
  return { day: today.day, todayMin: total, studyMin: study, funMin: fun, top: apps.slice(0, 5) };
}

module.exports = StatsAdapter;
