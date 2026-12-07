// 能力：异常提醒 —— 设备掉线、电量低、存储快满、无线 ADB 断了、星链控制被系统关了 → 电脑弹通知 + 发到在线的手机 / 平板
// 同一件事只提醒一次（恢复正常后再出问题才会再提醒），在「设置 → 异常提醒」里能逐项开关
const Adapter = require('../../lib/adapter');
const fs = require('fs'), path = require('path');

const KINDS = {
  offline: '设备掉线（10 分钟连不上）',
  battery: '电量低于 20%（没在充电）',
  storage: '存储剩余不到 5 GB',
  adb: '无线 ADB 断了（设备在线但 adb 连不上 15 分钟）',
  ctl: '星链控制被系统关了（5 分钟没恢复）'
};

class AlertsAdapter extends Adapter {
  constructor() { super('alerts', ['alerts']); }
  async init(hub) {
    await super.init(hub);
    this.file = path.join(hub.root, 'data', 'alerts.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = {}; }
    this.db.on = Object.assign(Object.fromEntries(Object.keys(KINDS).map(k => [k, true])), this.db.on || {});
    this.db.log = this.db.log || [];
    this.since = {};     // key → 第一次发现异常的时间
    this.fired = {};     // key → 已经提醒过（恢复后清掉）
    this.store = {};     // 设备 → { at, freeGB }
    this.t0 = Date.now();
  }
  save() { try { fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.db, null, 1)); fs.renameSync(this.file + '.tmp', this.file); } catch (e) {} }

  /** 条件成立持续 holdMs 才提醒；条件消失就复位 */
  check(key, kind, bad, holdMs, msg) {
    const now = Date.now();
    if (!bad) { delete this.since[key]; if (this.fired[key]) { delete this.fired[key]; } return; }
    if (!this.since[key]) this.since[key] = now;
    if (this.fired[key] || now - this.since[key] < holdMs || !this.db.on[kind]) return;
    if (now - this.t0 < 3 * 60e3) return;   // 中台刚启动的前 3 分钟不报（各连接还在恢复）
    this.fired[key] = now;
    this.fire(kind, msg);
  }

  fire(kind, msg) {
    this.db.log.unshift({ at: Date.now(), kind, msg }); this.db.log.length = Math.min(this.db.log.length, 60); this.save();
    const sl = this.hub.adapter('starlink');
    if (sl && sl.toast) try { sl.toast('群星 · 异常提醒', msg); } catch (e) {}
    // 发到其它在线的手机 / 平板（星链 Ping 在手机上就是一条通知）
    for (const d of this.hub.devices) {
      if (d.self || d.type === 'pc' || !sl || !sl.linkOnline || !sl.linkOnline(d.id)) continue;
      if (msg.startsWith(d.name)) continue;   // 不发给出问题的那台自己（多半也收不到）
      this.hub.action('starlink', 'ping', { device: d.id, msg: '群星提醒：' + msg }).catch(() => {});
    }
  }

  async probe() {
    const st = this.hub.state || { devices: {} }, sl = this.hub.adapter('starlink'), adb = this.hub.adapter('adb');
    const slDevs = sl && this.hub.state.adapters && this.hub.state.adapters.starlink && this.hub.state.adapters.starlink.note ? this.hub.state.adapters.starlink.note.devices || [] : [];
    for (const d of this.hub.devices) {
      if (d.self || /:/.test(d.id)) continue;
      const s = st.devices[d.id] || {}, name = d.name;
      const reach = s.reach && s.reach.online, slOn = !!(sl && sl.linkOnline && sl.linkOnline(d.id)), adbOn = s.adb && s.adb.state === 'connected';
      const everOnline = this.seen = this.seen || {}; if (reach || slOn || adbOn) everOnline[d.id] = true;
      // 掉线：之前在线过、现在哪条路都不通
      this.check(d.id + ':offline', 'offline', everOnline[d.id] && !reach && !slOn && !adbOn, 10 * 60e3, `${name} 掉线了，10 分钟都连不上（关机 / 没网 / 群星被系统杀了？）`);
      // 电量：adb 或星链报的
      const slD = slDevs.find(x => sl.hubIdOf && sl.hubIdOf(x.id) === d.id);
      const bat = s.adb && s.adb.battery != null ? { level: s.adb.battery, charging: s.adb.charging } : slD && slD.battery ? slD.battery : null;
      if (bat) this.check(d.id + ':battery', 'battery', bat.level <= 20 && !bat.charging, 0, `${name} 电量只剩 ${bat.level}%，记得充电`);
      // 无线 ADB：配置了 adb、设备在线，但 adb 没连上
      if (d.adb) this.check(d.id + ':adb', 'adb', (reach || slOn) && !adbOn, 15 * 60e3, `${name} 的无线 ADB 断了 15 分钟（设备在线），群星的截屏 / 投屏 / 使用记录会受影响`);
      // 星链控制：设备在线，但控制服务没开
      if (s.ctl) this.check(d.id + ':ctl', 'ctl', (s.ctl.sl || s.ctl.adb) && s.ctl.svc === false, 5 * 60e3, `${name} 上的「星链控制」被系统关了，5 分钟没自动恢复。去 设置 → 无障碍 打开，或者在群星「星链」页点一键开启`);
      // 存储：每小时经 adb 看一次 /data 剩余空间
      if (adbOn && adb && (!this.store[d.id] || Date.now() - this.store[d.id].at > 3600e3)) {
        this.store[d.id] = { at: Date.now(), freeGB: (this.store[d.id] || {}).freeGB };
        adb.adb(['-s', adb.serialFor(d.id), 'shell', 'df -k /data | tail -n 1'], { timeoutMs: 15000 }).then(r => {
          const m = r.out.trim().split(/\s+/); const free = +m[3]; if (free > 0) this.store[d.id].freeGB = Math.round(free / 1048576 * 10) / 10;
        }).catch(() => {});
      }
      const fg = (this.store[d.id] || {}).freeGB;
      if (fg != null) this.check(d.id + ':storage', 'storage', fg < 5, 0, `${name} 存储只剩 ${fg} GB 了`);
    }
    return { _note: { on: this.db.on, kinds: KINDS, log: this.db.log.slice(0, 20), storage: this.store, active: Object.keys(this.fired) } };
  }

  actions() {
    return {
      set: async ({ kind, on }) => { if (!KINDS[kind]) throw new Error('没有这一项'); this.db.on[kind] = !!on; this.save(); return (on ? '打开了：' : '关掉了：') + KINDS[kind]; },
      clear: async () => { this.db.log = []; this.save(); return '已清空提醒记录'; },
      test: async () => { this.fire('test', '这是一条测试提醒：电脑和在线的手机 / 平板都应该收到'); return '已发测试提醒'; }
    };
  }
}
module.exports = AlertsAdapter;
