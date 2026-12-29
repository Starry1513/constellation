// 能力：星链控制 —— 把三条路拼成一个控制系统：群星链接（星链，不用 adb）、无线 ADB、手机上的「群星 · 星链控制」无障碍服务（原 Play Trigger 控制）
// 读屏幕（控件文字列表）、按文字点、输入、返回 / 主屏、滑动、截屏、打开 App。自动挑能用的路：
//   ① 星链：已配对在线 → 包 starry.ctl.request，手机上的无障碍服务执行（局域网 / Tailscale 都行）
//   ② 无线 ADB → adb forward 到手机的 starry_ctl 套接字，同一个无障碍服务执行
//   ③ 无障碍没开、只有 adb → 退回 adb 的 input / screencap（只能按坐标，读不了控件）
const Adapter = require('../../lib/adapter');
const net = require('net');
const os = require('os');
const { run } = require('../../lib/run');
const mac = require('../../lib/mac');
const win = require('../../lib/win');

const KEYS = { back: 'input keyevent 4', home: 'input keyevent 3', recents: 'input keyevent 187', notifications: 'cmd statusbar expand-notifications', quick: 'cmd statusbar expand-settings', power: 'input keyevent 26', lock: 'input keyevent 223' };
const NOTIF_COMP = 'com.starry.link/com.starry.link.android.NotifListener';
const CTL_COMP = 'com.starry.link/com.starry.link.android.Ctl';
// 先把它从列表里拿掉再加回去：服务被系统杀过两次会被标成「崩溃」不再自动绑定，重新写一次设置就会重新绑定
const ENABLE = `C=${CTL_COMP}; cur=$(settings get secure enabled_accessibility_services); [ "$cur" = null ] && cur=; rest=$(echo "$cur" | tr ':' '\\n' | grep -v -x "$C" | paste -sd: -); settings put secure enabled_accessibility_services "$rest"; sleep 1; settings put secure enabled_accessibility_services "\${rest:+$rest:}$C"; settings put secure accessibility_enabled 1; pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS 2>/dev/null; echo ok`;

// 单条 adb shell 批量探测手机端 6 项核心权限（< 300ms）
const PHONE_PERM_PROBE = [
  'echo "A11Y_EN=$(settings get secure accessibility_enabled 2>/dev/null)"',
  'echo "A11Y_SVCS=$(settings get secure enabled_accessibility_services 2>/dev/null)"',
  'echo "NOTIF=$(settings get secure enabled_notification_listeners 2>/dev/null)"',
  'echo "WSS=$(dumpsys package com.starry.link 2>/dev/null | grep "WRITE_SECURE_SETTINGS:" | head -n 1)"',
  'echo "WCLIP=$(appops get com.starry.link WRITE_CLIPBOARD 2>&1 | head -n 1)"',
  'echo "RCLIP=$(appops get com.starry.link READ_CLIPBOARD 2>&1 | head -n 1)"',
  'echo "SENS=$(appops get com.starry.link RECEIVE_SENSITIVE_NOTIFICATIONS 2>&1 | head -n 1)"',
  'echo "CLIPD=$(pgrep -f starry_clipd 2>/dev/null | head -n 1)"',
  'echo "IDLE=$(dumpsys deviceidle whitelist 2>/dev/null | grep com.starry.link | head -n 1)"',
  'echo "WADB_EN=$(settings get global adb_wifi_enabled 2>/dev/null)"',
  'echo "WADB_TIME=$(settings get global adb_allowed_connection_time 2>/dev/null)"',
  'echo "ROOT=$(su -c id 2>/dev/null | head -n 1)"',
  'echo "SHIZUKU=$(pm path moe.shizuku.privileged.api 2>/dev/null | head -n 1)"',
  'echo "KEEPER=$(su -c "ls -d /data/adb/modules/adb_wifi_keeper 2>/dev/null" 2>/dev/null | head -n 1)"'
].join('; ');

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

  // 挑一台默认安卓设备（优先在线 ADB / 星链）
  resolveAndroidDevice(device) {
    if (device) return this.hub.device(device);
    const list = (this.hub.devices || []).filter(d => !d.self && d.type !== 'pc' && !/:/.test(d.id));
    return list.find(d => this.serial(d.id)) || list.find(d => this.st[d.id] && this.st[d.id].sl) || list[0] || null;
  }

  async inspectPhonePerms(device) {
    const d = this.resolveAndroidDevice(device);
    if (!d) throw new Error('未找到可检测的安卓设备');
    const devId = d.id;
    const serial = this.serial(devId);
    const st = this.st[devId] || {};
    const sl = this.sl();
    const slOnline = !!(sl && sl.linkOnline && sl.linkOnline(devId));
    const via = this.adbVia(devId) || (slOnline ? 'starlink' : null);

    if (!serial) {
      // ADB 离线时优雅降级：展示星链/无障碍已知状态，并引导在同页连接无线 ADB
      const a11ySt = st.svc === true ? 'ok' : (st.svc === false ? 'fail' : 'warn');
      const items = [
        {
          id: 'a11y',
          name: '无障碍控制（群星 · 星链控制）',
          status: a11ySt,
          detail: st.svc === true ? '星链控制服务运行中（经星链直连）' : (st.svc === false ? '无障碍服务未开启，请先连无线 ADB 一键开启或在手机系统设置打开' : 'ADB 离线，无法读取详细开关状态'),
          fixable: false
        },
        {
          id: 'wss',
          name: '系统安全设置（WRITE_SECURE_SETTINGS）',
          status: 'warn',
          detail: '需要无线 / 有线 ADB 在线才能检测与授权（授权后支持无障碍被杀自愈）',
          fixable: false
        },
        {
          id: 'clip',
          name: '剪贴板读写与后台守护（starry_clipd）',
          status: 'warn',
          detail: '需要无线 / 有线 ADB 在线才能检测剪贴板权限与守护进程',
          fixable: false
        },
        {
          id: 'notif',
          name: '通知使用权与敏感通知（验证码 / 私信）',
          status: 'warn',
          detail: '需要无线 / 有线 ADB 在线才能检测通知监听与敏感通知权限',
          fixable: false
        },
        {
          id: 'battery',
          name: '后台保活（电池优化白名单）',
          status: 'warn',
          detail: '需要无线 / 有线 ADB 在线才能检测电池优化白名单',
          fixable: false
        },
        {
          id: 'wadb',
          name: '无线调试与免过期保活',
          status: 'fail',
          detail: slOnline ? '星链在线，但当前未连 ADB；可在下方「无线 ADB」一键连接并检测全部权限' : '当前未连 ADB，请先在下方「无线 ADB」完成配对或连接',
          fixable: false
        }
      ];
      return {
        device: devId,
        name: d.name,
        adbOnline: false,
        slOnline,
        via,
        checkedAt: Date.now(),
        root: false,
        shizuku: false,
        keeper: false,
        summary: {
          ok: items.filter(x => x.status === 'ok').length,
          warn: items.filter(x => x.status === 'warn').length,
          fail: items.filter(x => x.status === 'fail').length,
          total: items.length
        },
        items
      };
    }

    const r = await this.adb(['-s', serial, 'shell', PHONE_PERM_PROBE], 15000);
    const parsed = CtlAdapter.parsePhonePerms(r.out || '', { svcLive: st.svc });
    return Object.assign({
      device: devId,
      name: d.name,
      adbOnline: true,
      slOnline,
      serial,
      via,
      checkedAt: Date.now()
    }, parsed);
  }

  async repairPhonePerms(device, only) {
    const d = this.resolveAndroidDevice(device);
    if (!d) throw new Error('未找到可修复的安卓设备');
    const devId = d.id;
    const serial = this.serial(devId);
    if (!serial) throw new Error(`${d.name} 未连接 ADB，请先在下方「无线 ADB」连上后再一键修复`);
    const target = only ? String(only) : 'all';
    const done = [];

    if (target === 'all' || target === 'a11y') {
      const r = await this.adb(['-s', serial, 'shell', ENABLE], 20000);
      if (/ok/.test(r.out || '')) done.push('无障碍控制');
      if (this.st[devId]) this.st[devId].chk = 0;
    }
    if (target === 'all' || target === 'wss') {
      await this.adb(['-s', serial, 'shell', 'pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS 2>/dev/null; echo ok'], 12000);
      done.push('WRITE_SECURE_SETTINGS');
    }
    if (target === 'all' || target === 'clip') {
      await this.adb(['-s', serial, 'shell', 'appops set com.starry.link WRITE_CLIPBOARD allow 2>/dev/null; appops set com.starry.link READ_CLIPBOARD allow 2>/dev/null; echo ok'], 12000);
      try {
        if (this.hub.adapter('clip')) await this.hub.action('clip', 'fixPhoneClip', { device: devId });
      } catch (e) {}
      done.push('剪贴板读写与守护');
    }
    if (target === 'all' || target === 'notif') {
      await this.adb(['-s', serial, 'shell', `cmd notification allow_listener ${NOTIF_COMP} 2>/dev/null; appops set com.starry.link RECEIVE_SENSITIVE_NOTIFICATIONS allow 2>/dev/null; echo ok`], 12000);
      done.push('通知使用权与敏感通知');
    }
    if (target === 'all' || target === 'battery') {
      await this.adb(['-s', serial, 'shell', 'dumpsys deviceidle whitelist +com.starry.link 2>/dev/null; echo ok'], 12000);
      done.push('电池优化白名单');
    }
    if (target === 'all' || target === 'wadb') {
      await this.adb(['-s', serial, 'shell', 'settings put global adb_allowed_connection_time 0 2>/dev/null; settings put global adb_enabled 1 2>/dev/null; settings put global adb_wifi_enabled 1 2>/dev/null; echo ok'], 12000);
      done.push('无线调试免过期');
    }

    const report = await this.inspectPhonePerms(devId);
    const msg = `${d.name} 已修复：${done.join('、')}（${report.summary.ok}/${report.summary.total} 项正常）`;
    this.L(msg);
    return { message: msg, report };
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
      // 桌面本机权限与运行环境检测（Mac / Windows 星枢顶部卡片共用）
      macPerms: async () => {
        if (mac.MAC) return mac.checkPerms(this.hub);
        if (win.WIN) return win.checkPerms(this.hub);
        // 其他桌面平台的兜底诊断
        const adbOk = !!this.hub.tool('adb');
        const items = [
          { id: 'hub', name: '群星中台服务', status: 'ok', detail: `${process.platform} · ${os.hostname()} 运行中` },
          { id: 'tools', name: '本机 ADB 工具链', status: adbOk ? 'ok' : 'fail', detail: adbOk ? 'adb 已就绪' : '未找到 adb' }
        ];
        return {
          platform: process.platform,
          host: os.hostname(),
          checkedAt: Date.now(),
          summary: { ok: items.filter(x => x.status === 'ok').length, warn: 0, fail: items.filter(x => x.status === 'fail').length, total: items.length },
          items
        };
      },
      openMacPerm: async ({ key }) => (mac.MAC ? mac.openPermSettings(key) : (win.WIN ? win.openPermSettings(key) : mac.openPermSettings(key))),
      fixWinFirewall: async () => win.fixFirewall(),
      // 手机本机权限检测（手机端星枢顶部卡片，也可在 Mac 端抽查指定手机）
      phonePerms: async ({ device } = {}) => this.inspectPhonePerms(device),
      fixPhonePerms: async ({ device, only } = {}) => this.repairPhonePerms(device, only),
    };
  }
}

// 解析单条 adb shell 手机权限探测输出 → 6 项标准化体检清单
CtlAdapter.parsePhonePerms = function (raw, ctx = {}) {
  const kv = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const a11yEn = kv.A11Y_EN === '1';
  const a11yHas = (kv.A11Y_SVCS || '').includes(CTL_COMP);
  const a11yOk = a11yEn && a11yHas;

  const wssOk = /granted=true/i.test(kv.WSS || '');

  const wclipOk = /\ballow\b/i.test(kv.WCLIP || '');
  const rclipOk = /\ballow\b/i.test(kv.RCLIP || '');
  const clipdPid = /^\d+/.test(kv.CLIPD || '') ? kv.CLIPD.match(/^\d+/)[0] : '';
  const clipStatus = (wclipOk && rclipOk && clipdPid) ? 'ok' : ((wclipOk && rclipOk) ? 'warn' : 'fail');

  const notifHas = (kv.NOTIF || '').includes(NOTIF_COMP);
  const sensOk = /\ballow\b/i.test(kv.SENS || '');
  const notifStatus = (notifHas && sensOk) ? 'ok' : (notifHas ? 'warn' : 'fail');

  const batteryOk = (kv.IDLE || '').includes('com.starry.link');

  const wadbEn = kv.WADB_EN === '1';
  const wadbNeverExpire = kv.WADB_TIME === '0';
  const hasRoot = /uid=0\b/.test(kv.ROOT || '');
  const hasShizuku = /^package:/i.test(kv.SHIZUKU || '');
  const hasKeeper = /adb_wifi_keeper/.test(kv.KEEPER || '');
  const wadbStatus = (wadbEn && wadbNeverExpire) ? 'ok' : (wadbEn || wadbNeverExpire ? 'warn' : 'fail');

  const envTags = [
    wadbEn ? '无线调试已开' : '无线调试未开',
    wadbNeverExpire ? '配对永不过期' : '未设免 7 天过期',
    hasRoot ? (hasKeeper ? 'Root 守护已装' : 'Root 可用') : null,
    hasShizuku ? 'Shizuku 已装' : null
  ].filter(Boolean);

  const items = [
    {
      id: 'a11y',
      name: '无障碍控制（群星 · 星链控制）',
      status: a11yOk ? 'ok' : 'fail',
      detail: a11yOk
        ? (ctx.svcLive === false ? '系统已勾选，正在等待服务重新绑定（可点修复重拉）' : '已开启：支持星链免 ADB 读屏、点按与中文输入')
        : '未开启：仅能用基础 ADB 坐标点击，无法读控件树与星链操控',
      fixable: true
    },
    {
      id: 'wss',
      name: '系统安全设置（WRITE_SECURE_SETTINGS）',
      status: wssOk ? 'ok' : 'fail',
      detail: wssOk
        ? '已授权：无障碍被杀或切网后手机可自动自愈恢复'
        : '未授权：授予后无需连电脑即可自愈无障碍与免 Root 无线调试保活',
      fixable: true
    },
    {
      id: 'clip',
      name: '剪贴板读写与后台守护（starry_clipd）',
      status: clipStatus,
      detail: clipStatus === 'ok'
        ? `读写均已放行 · 守护进程运行中（PID ${clipdPid}），支持自动同步剪贴板`
        : (wclipOk && rclipOk
          ? '读写权限已放行，但 starry_clipd 守护未运行（点修复自动拉起）'
          : `剪贴板权限缺失（写：${wclipOk ? '允许' : '拒绝'} / 读：${rclipOk ? '允许' : '拒绝'}）`),
      fixable: true
    },
    {
      id: 'notif',
      name: '通知使用权与敏感通知（验证码 / 私信）',
      status: notifStatus,
      detail: notifStatus === 'ok'
        ? '通知监听与敏感通知（OTP 验证码）均已放行'
        : (notifHas
          ? '通知监听已开，但敏感通知受限（可能导致手机验证码被系统隐藏）'
          : '未开启通知使用权：电脑无法接收和回复手机通知'),
      fixable: true
    },
    {
      id: 'battery',
      name: '后台保活（电池优化白名单）',
      status: batteryOk ? 'ok' : 'warn',
      detail: batteryOk
        ? '已加入系统电池优化白名单，息屏与后台连接更稳定'
        : '未加入电池优化白名单：锁屏或久放后台容易被系统杀掉断连',
      fixable: true
    },
    {
      id: 'wadb',
      name: '无线调试与免过期保活',
      status: wadbStatus,
      detail: envTags.join(' · '),
      fixable: true
    }
  ];

  return {
    root: hasRoot,
    shizuku: hasShizuku,
    keeper: hasKeeper,
    summary: {
      ok: items.filter(x => x.status === 'ok').length,
      warn: items.filter(x => x.status === 'warn').length,
      fail: items.filter(x => x.status === 'fail').length,
      total: items.length
    },
    items
  };
};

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
