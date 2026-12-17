// 能力：星链控制 —— 把三条路拼成一个控制系统：群星链接（星链，不用 adb）、无线 ADB、手机上的「群星 · 星链控制」无障碍服务（原 Play Trigger 控制）
// 读屏幕（控件文字列表）、按文字点、输入、返回 / 主屏、滑动、截屏、打开 App。自动挑能用的路：
//   ① 星链：已配对在线 → 包 starry.ctl.request，手机上的无障碍服务执行（局域网 / Tailscale 都行）
//   ② 无线 ADB → adb forward 到手机的 starry_ctl 套接字，同一个无障碍服务执行
//   ③ 无障碍没开、只有 adb → 退回 adb 的 input / screencap（只能按坐标，读不了控件）
const Adapter = require('../../lib/adapter');
const net = require('net');
const { run } = require('../../lib/run');

const KEYS = { back: 'input keyevent 4', home: 'input keyevent 3', recents: 'input keyevent 187', notifications: 'cmd statusbar expand-notifications', quick: 'cmd statusbar expand-settings', power: 'input keyevent 26', lock: 'input keyevent 223' };
// 先把它从列表里拿掉再加回去：服务被系统杀过两次会被标成「崩溃」不再自动绑定，重新写一次设置就会重新绑定
const ENABLE = `C=com.starry.link/com.starry.link.android.Ctl; cur=$(settings get secure enabled_accessibility_services); [ "$cur" = null ] && cur=; rest=$(echo "$cur" | tr ':' '\\n' | grep -v -x "$C" | paste -sd: -); settings put secure enabled_accessibility_services "$rest"; sleep 1; settings put secure enabled_accessibility_services "\${rest:+$rest:}$C"; settings put secure accessibility_enabled 1; pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS 2>/dev/null; echo ok`;

class CtlAdapter extends Adapter {
  constructor() { super('ctl', ['control']); }
  async init(hub) { await super.init(hub); this.fw = {}; this.st = {}; this.logs = []; }
  L(m) { this.logs.push(new Date().toTimeString().slice(0, 8) + ' ' + m); if (this.logs.length > 60) this.logs.splice(0, 20); }
  sl() { const a = this.hub.adapter('starlink'); return a && a.ctl ? a : null; }
  serial(dev) { const a = this.hub.adapter('adb'); return a && a.serialFor ? a.serialFor(dev) : null; }
  adbVia(dev) { const a = this.hub.adapter('adb'); return a && a.via ? a.via[dev] || null : null; }
  adb(args, t) { return run(this.hub.tool('adb'), args, { timeoutMs: t || 15000 }); }

  // adb 那条路：forward 一个本地端口到手机的 starry_ctl，一行 JSON 进一行出
  async sock(serial, op, args, retry) {
    let port = this.fw[serial];
    if (!port) {
      const r = await this.adb(['-s', serial, 'forward', 'tcp:0', 'localabstract:starry_ctl']);
      port = this.fw[serial] = parseInt(r.out.trim(), 10);
      if (!port) throw new Error('adb forward 失败：' + r.out.trim());
    }
    try {
      return await new Promise((ok, no) => {
        const s = net.connect(port, '127.0.0.1'); let buf = '';
        s.setTimeout(15000, () => s.destroy(new Error('超时')));
        s.on('connect', () => s.write(JSON.stringify({ op, args: args || {} }) + '\n'));
        s.on('data', c => { buf += c; });
        s.on('end', () => { if (!buf.trim()) return no(new Error('empty')); try { ok(JSON.parse(buf)); } catch (e) { no(e); } });
        s.on('error', no);
      });
    } catch (e) {
      delete this.fw[serial];
      if (!retry) return this.sock(serial, op, args, true);   // 重连 / 换端口了：重新 forward 一次
      throw e;
    }
  }

  // 退回 adb 原生命令（无障碍没开时）
  async raw(serial, op, a) {
    const sh = cmd => this.adb(['-s', serial, 'shell', cmd], 20000).then(r => r.out);
    const N = v => Math.round(+v);
    if (op === 'tap' && a.x != null) { await sh(a.long ? `input swipe ${N(a.x)} ${N(a.y)} ${N(a.x)} ${N(a.y)} 700` : `input tap ${N(a.x)} ${N(a.y)}`); return '点了 (' + a.x + ',' + a.y + ')'; }
    if (op === 'key') { if (!KEYS[a.key]) throw new Error('不认识的键：' + a.key); await sh(KEYS[a.key]); return '按了 ' + a.key; }
    if (op === 'swipe') { await sh(`input swipe ${N(a.x1)} ${N(a.y1)} ${N(a.x2)} ${N(a.y2)} ${N(a.ms || 300)}`); return '滑了'; }
    if (op === 'open') { if (!/^[\w.]+$/.test(a.pkg || '')) throw new Error('包名不对'); await sh(`monkey -p ${a.pkg} -c android.intent.category.LAUNCHER 1`); return '打开了 ' + a.pkg; }
    if (op === 'input') { const v = String(a.value || ''); if (/[^\x20-\x7e]/.test(v)) throw new Error('没开星链控制时只能输入英文 / 数字'); await sh(`input text '${v.replace(/'/g, `'\\''`).replace(/ /g, '%s')}'`); return '已输入'; }
    if (op === 'shot') return { png: await this.hub.action('adb', 'screencap', { device: a._dev }) };
    if (op === 'info') { const o = await sh('wm size; dumpsys window | grep -m1 mCurrentFocus'); const m = o.match(/(\d+)x(\d+)/), p = o.match(/ ([\w.]+)\/[\w.$]+\}/); return { w: m ? +m[1] : 0, h: m ? +m[2] : 0, pkg: p ? p[1] : '' }; }
    throw new Error('这个操作要先在设备上打开「群星 · 星链控制」无障碍（或点「一键开启」）');
  }

  /** 用 adb + su 起后台屏守护进程（手机上的群星链接没拿到 su 授权时走这条） */
  async startVd(serial) {
    const sh = cmd => this.adb(['-s', serial, 'shell', cmd], 20000).then(r => r.out);
    const apk = (await sh('pm path com.starry.link')).trim().split('\n')[0].replace(/^package:/, '').trim();
    const uid = ((await sh('dumpsys package com.starry.link | grep -m1 userId=')).match(/userId=(\d+)/) || [])[1];
    const size = await sh('wm size; wm density');
    const m = size.match(/Physical size: (\d+)x(\d+)/), d = (size.match(/Physical density: (\d+)/) || [])[1] || '400';
    if (!apk || !uid || !m) throw new Error('读不到群星链接的安装信息');
    const w = Math.min(+m[1], +m[2]), h = Math.max(+m[1], +m[2]);
    await sh(`su -c "pkill -f com.starry.link.android.V[d]"`).catch(() => {});   // 单独一条：和启动命令写在一起会把自己也杀掉
    const out = await sh(`su -c "CLASSPATH=${apk} nohup app_process /system/bin com.starry.link.android.Vd ${w} ${h} ${d} ${uid} >/data/local/tmp/starry_vd.log 2>&1 & for i in 1 2 3 4 5 6 7 8; do sleep 0.5; grep -q STARRY_VD /data/local/tmp/starry_vd.log && break; done; cat /data/local/tmp/starry_vd.log"`);
    if (!/STARRY_VD_READY/.test(out)) throw new Error('后台屏没起来：' + out.trim().slice(0, 200));
    this.L('经 adb 起了后台屏 ' + out.trim());
  }

  /** 对一台设备做一个操作：自动挑路 → { via, result } */
  async exec(dev, op, args) {
    args = args || {};
    // 后台屏：adb 连着就先用 adb + su 确保守护进程在跑（手机上的群星链接多半没有 su 授权）
    if ((args.bg || /^bg\./.test(op)) && op !== 'bg.stop') {
      const serial = this.serial(dev);
      if (serial) {
        const up = (await this.adb(['-s', serial, 'shell', 'su -c "pgrep -f com.starry.link.android.V[d]"'], 10000).catch(() => ({ out: '' }))).out.trim();
        if (!/^\d+/.test(up)) await this.startVd(serial);
      }
    }
    const d = this.hub.device(dev); if (!d) throw new Error('没有设备 ' + dev);
    const errs = [];
    const sl = this.sl();
    if (sl && sl.ctlReady(dev)) {
      const r = await sl.ctl(dev, op, args);
      if (r && r.ok) return this.done(dev, 'starlink', op, r.result);
      if (r && !/^off/.test(r.error || '')) throw new Error(r.error);
      errs.push(r ? '星链：手机上没开星链控制' : '星链：没回应');
    }
    const serial = this.serial(dev);
    if (serial) {
      const tag = this.adbVia(dev) === 'usb' ? 'adb-usb' : 'adb';
      try {
        const r = await this.sock(serial, op, args);
        if (r.ok) return this.done(dev, tag, op, r.result);
        if (!/^off/.test(r.error || '')) throw new Error(r.error);
      } catch (e) { if (!/ECONNREFUSED|empty|ECONNRESET|超时|forward/.test(e.message)) throw e; }
      return this.done(dev, 'adb-raw', op, await this.raw(serial, op, Object.assign({ _dev: dev }, args)));
    }
    throw new Error(d.name + ' 现在控制不了：' + (errs.join('；') || '星链、有线 ADB 和无线 ADB 都没连上'));
  }
  done(dev, via, op, result) { this.st[dev] = Object.assign(this.st[dev] || {}, { via, at: Date.now(), svc: via !== 'adb-raw' }); return { via, result }; }

  async probe() {
    const sl = this.sl(), adbA = this.hub.adapter('adb'), out = {};
    for (const d of this.hub.devices) {
      if (d.self || d.type === 'pc' || /:/.test(d.id)) continue;
      const s = this.st[d.id] = this.st[d.id] || {};
      s.sl = !!(sl && sl.ctlReady(d.id));
      s.usb = !!(adbA && adbA.usbFor && adbA.usbFor(d.id));
      s.wifi = !!(adbA && adbA.wifiFor && adbA.wifiFor(d.id));
      s.adb = !!(s.usb || s.wifi || this.serial(d.id));
      // 每 30 秒问一次无障碍开没开（顺便拿当前 App）
      if ((s.sl || s.adb) && !s.busy && Date.now() - (s.chk || 0) > 30e3) {
        s.busy = true; s.chk = Date.now();
        this.exec(d.id, 'info').then(r => { s.svc = r.via !== 'adb-raw'; s.pkg = r.result && r.result.pkg; s.size = r.result && r.result.w ? r.result.w + '×' + r.result.h : s.size; s.err = null; })
          .catch(e => { s.err = e.message; }).finally(() => { s.busy = false; });
      }
      if (!s.sl && !s.adb) s.svc = null;
      if (s.svc === false && s.adb && Date.now() - (s.fixAt || 0) > 10 * 60e3) { s.fixAt = Date.now(); this.actions().enable({ device: d.id }).then(() => this.L(d.name + '：控制服务掉了，已自动重开')).catch(() => {}); }
      const slOn = !!(sl && sl.linkOnline && sl.linkOnline(d.id));
      if (slOn && !s.sl && !s.adb) { s.svc = false; s.err = '星链连着，但这台的群星链接太旧，更新到 0.6.0'; }
      out[d.id] = { sl: slOn, old: slOn && !s.sl, adb: s.adb, usb: s.usb, wifi: s.wifi, svc: s.svc == null ? null : !!s.svc, via: s.via || null, pkg: s.pkg || null, size: s.size || null, err: s.err || null };
    }
    out._note = { log: this.logs.slice(-20) };
    return out;
  }

  actions() {
    const X = op => async ({ device, ...a }) => { const r = await this.exec(device, op, a); this.L(device + ' ' + op + ' → ' + r.via); return r; };
    return {
      bgStart: X('bg.start'), bgStop: X('bg.stop'), bgToMain: X('bg.tomain'),
      info: X('info'), ui: X('ui'), tap: X('tap'), input: X('input'), key: X('key'), swipe: X('swipe'), open: X('open'), shot: X('shot'),
      // 用 adb 一键打开手机上的「星链控制」无障碍（root 不需要；adb shell 就有权限）
      enable: async ({ device }) => {
        const s = this.serial(device); if (!s) throw new Error('要 adb 连着才能一键开启；不然在手机上 设置 → 无障碍 → 群星 · 星链控制 打开');
        const r = await this.adb(['-s', s, 'shell', ENABLE]);
        if (!/ok/.test(r.out)) throw new Error(r.out.trim());
        if (this.st[device]) this.st[device].chk = 0;
        return '已打开星链控制（手机上要装群星链接 0.6.0 以上）';
      },
    };
  }
}

// 控件列表 → 给人 / AI 看的文字：每行一个，[可点] 文字 (id) @中心坐标
CtlAdapter.uiText = function (r) {
  const L = [(r.pkg ? '当前 App：' + r.pkg : '')];
  for (const n of r.nodes || []) {
    const b = n.b || [0, 0, 0, 0], cx = (b[0] + b[2]) >> 1, cy = (b[1] + b[3]) >> 1;
    const f = n.f || '', tag = (f.includes('c') ? '点' : '') + (f.includes('e') ? '输' : '') + (f.includes('s') ? '滚' : '') + (f.includes('X') ? '✓' : f.includes('x') ? '□' : '');
    const label = n.text || n.desc || ''; if (!label && !tag) continue;
    L.push((tag ? '[' + tag + '] ' : '') + (label || '(' + (n.cls || '控件') + ')') + (n.text && n.desc && n.desc !== n.text ? ' ｜' + n.desc : '') + (n.id ? ' #' + n.id : '') + ' @' + cx + ',' + cy);
  }
  return L.filter(Boolean).join('\n');
};

module.exports = CtlAdapter;
