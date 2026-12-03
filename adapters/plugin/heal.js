// 自愈：设备连上 adb 后检查指定 App，被系统退回旧版时自动用 adb 重新装上（不需要 root）。
// 用途：PMA110（ColorOS 17 CN）每次重启/软重启都会把 Play 商店退回出厂的空壳版。
// config：设备里写 "heal": [{ "pkg": "...", "minVersion": 84000000, "apk": "/data/local/tmp/x.apk", "pcApk": "D:\\...\\x.apk" }]
const Adapter = require('../../lib/adapter');

class HealAdapter extends Adapter {
  constructor() { super('heal', ['heal']); this.last = {}; this.status = {}; }

  async probe() {
    const adb = this.hub.adapter('adb');
    if (!adb) return {};
    const res = {};
    for (const d of this.hub.devices) {
      if (!Array.isArray(d.heal)) continue;
      const serial = adb.serialFor(d.id);
      if (!serial) continue;
      for (const h of d.heal) {
        const key = d.id + '/' + h.pkg;
        if (Date.now() - (this.last[key] || 0) < 120000) continue; // 每 2 分钟最多查一次
        this.last[key] = Date.now();
        const r = await adb.adb(['-s', serial, 'shell', `dumpsys package ${h.pkg} | grep -m1 versionCode`], { timeoutMs: 15000 });
        const v = +((r.out.match(/versionCode=(\d+)/) || [])[1] || 0);
        if (v >= h.minVersion) { this.status[key] = { ok: true, version: v, at: Date.now() }; continue; }
        // 手机上的安装包没了就从电脑推一份
        const has = await adb.adb(['-s', serial, 'shell', `ls ${h.apk}`], { timeoutMs: 8000 });
        if (!/\.apk/.test(has.out) && h.pcApk) await adb.adb(['-s', serial, 'push', h.pcApk, h.apk], { timeoutMs: 180000 });
        const ins = await adb.adb(['-s', serial, 'shell', `pm install -r ${h.apk}`], { timeoutMs: 180000 });
        const ok = /Success/.test(ins.out);
        this.status[key] = { ok, healed: ok, was: v, at: Date.now(), msg: ins.out.trim().slice(0, 200) };
        console.log(`[heal] ${key} 版本 ${v} < ${h.minVersion}，重新安装：${ok ? '成功' : '失败 ' + ins.out.trim()}`);
      }
      res[d.id] = Object.fromEntries(d.heal.map(h => [h.pkg, this.status[d.id + '/' + h.pkg] || null]));
    }
    return res;
  }

  actions() {
    return { recheck: async () => { this.last = {}; return { ok: true }; } };
  }
}
module.exports = HealAdapter;
