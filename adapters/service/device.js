// 能力：detail（设备详情）+ perm（权限管家，从 Play Trigger 搬过来）+ summary（综合信息）。
// · 设备详情：点开设备卡才去读（不放进每轮轮询），安卓走 adb，电脑读本机。每台设备各看各的。
// · 权限管家：
//     无障碍保活 —— 勾上的无障碍服务被系统关掉后，群星 30 秒内经 adb 重新打开（每台设备单独一份名单）
//     免确认截屏 —— 给某个 App 设 appops PROJECT_MEDIA allow，它截屏/录音时不再弹"开始录制"确认框
//     保持运行 —— 勾上的 App 进程被系统清掉后，群星 30 秒内用 root 发一条无害的组件广播把它拉起来（不弹界面）。
//                 ColorOS 会拦 App 之间的"关联启动"，但不拦 root，所以群星取词叫不醒欧路时靠这个兜底
//     无障碍保活还会检查进程：开关还开着、进程却没了（系统把它记成"崩溃"、不再重新绑定）时，关一下再开，逼系统重新拉起
//     需要 root（平板有）。
// · 综合：各设备今天的使用时间（平板来自 Play Trigger、电脑来自托盘的使用统计）+ 学习计时 + 电量。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const fs = require('fs');
const path = require('path');
const os = require('os');

const q = s => "'" + String(s).replace(/'/g, "'\\''") + "'";

class DeviceAdapter extends Adapter {
  constructor() { super('device', ['detail', 'perm', 'summary']); this.keepAt = 0; this.keepLog = {}; }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('adb');
    this.file = path.join(hub.root, 'data', 'perm.json');
    try { this.perm = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.perm = {}; }   // { 设备id: { keep: [组件…] } }
    this.usageDir = path.join(path.dirname(hub.root), 'adb', 'usage');
    setInterval(() => this.keeper().catch(() => {}), 15000);
  }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.perm, null, 1)); } catch (e) {} }

  serial(id) { const a = this.hub.adapter('adb'); const s = a && a.serialFor(id); if (!s) throw new Error('这台设备现在连不上 adb'); return s; }
  async sh(id, cmd, root, ms) {
    const r = await run(this.exe, ['-s', this.serial(id), 'shell', root ? 'su -c ' + q(cmd) : cmd], { timeoutMs: ms || 25000 });
    return r.out;
  }

  // ---------- 安卓设备详情：一次 adb 把要的都读回来 ----------
  async android(id) {
    const script = [
      'echo "@model=$(getprop ro.product.marketname || true)|$(getprop ro.product.model)|$(getprop ro.product.brand)"',
      'echo "@android=$(getprop ro.build.version.release)|$(getprop ro.build.version.sdk)|$(getprop ro.build.version.security_patch)|$(getprop ro.build.display.id)"',
      'echo "@soc=$(getprop ro.soc.model)|$(nproc)|$(uname -r)"',
      'echo "@uptime=$(cut -d. -f1 /proc/uptime)"',
      'echo "@mem=$(grep -E \'^(MemTotal|MemAvailable|SwapTotal|SwapFree):\' /proc/meminfo | tr -s \' \' | tr \'\\n\' \'|\')"',
      'echo "@disk=$(df /data | tail -1 | tr -s \' \')"',
      'echo "@bat=$(dumpsys battery | grep -E \'^  (level|temperature|health|voltage|status|AC powered|USB powered|Wireless powered):\' | tr -s \' \' | tr \'\\n\' \'|\')"',
      'echo "@thermal=$(cat /sys/class/thermal/thermal_zone*/temp 2>/dev/null | sort -n | tail -1)"',
      'echo "@display=$(wm size | tail -1)|$(wm density | tail -1)|$(settings get system screen_brightness)|$(settings get system screen_brightness_mode)|$(settings get system screen_off_timeout)|$(settings get system accelerometer_rotation)"',
      'echo "@toggles=$(settings get global wifi_on)|$(settings get global bluetooth_on)|$(settings get global airplane_mode_on)|$(settings get global zen_mode)|$(settings get secure location_mode)|$(settings get global adb_wifi_enabled)"',
      'echo "@net=$(ip -4 addr show wlan0 2>/dev/null | grep -o \'inet [0-9.]*\' | cut -d\' \' -f2)|$(dumpsys wifi 2>/dev/null | grep -m1 -o \'SSID: [^,]*\' | cut -c7-)"',
      'echo "@apps=$(pm list packages -3 | wc -l)|$(pm list packages | wc -l)"',
      'echo "@a11yOn=$(settings get secure enabled_accessibility_services)"',
      'echo "@a11yAll=$(cmd package query-services -a android.accessibilityservice.AccessibilityService --brief 2>/dev/null | grep / | tr \'\\n\' \' \')"',
      'echo "@proj=$(appops query-op --user 0 PROJECT_MEDIA allow 2>/dev/null | tr \'\\n\' \' \')"',
      'echo "@root=$(su -c id 2>/dev/null | grep -c uid=0)"',
      'echo "@alive=' + ((this.perm[id] && this.perm[id].alive) || []).map(p => p + ':$(pidof ' + p + ' >/dev/null && echo 1 || echo 0)').join(' ') + '"'
    ].join('; ');
    const out = await this.sh(id, script, false, 30000);
    const v = {};
    for (const line of out.split('\n')) { const m = line.match(/^@(\w+)=(.*)$/); if (m) v[m[1]] = m[2].trim(); }
    const sp = k => (v[k] || '').split('|');
    const kv = s => Object.fromEntries((s || '').split('|').filter(Boolean).map(x => { const i = x.indexOf(':'); return [x.slice(0, i).trim(), x.slice(i + 1).trim()]; }));
    const [mkt, model, brand] = sp('model'), [rel, sdk, patch, build] = sp('android'), [soc, cores, kernel] = sp('soc');
    const mem = kv(v.mem), bat = kv(v.bat), [, size, used, avail, pct] = (v.disk || '').split(' ');
    const [res, dens, bright, bmode, timeout, rot] = sp('display'), [wifi, bt, air, zen, loc, adbw] = sp('toggles'), [ip, ssid] = sp('net'), [apps3, appsAll] = sp('apps');
    const KB = x => (parseInt(x) || 0) * 1024;   // meminfo 是 kB
    const enabled = (v.a11yOn && v.a11yOn !== 'null') ? v.a11yOn.split(':').filter(Boolean) : [];
    const all = (v.a11yAll || '').split(/\s+/).filter(x => x.includes('/'));
    const keep = (this.perm[id] && this.perm[id].keep) || [];
    const proj = (v.proj || '').split(/\s+/).filter(x => /^[\w.]+$/.test(x));
    const NAMES = appNames(this.hub.root);
    return {
      kind: 'android',
      sections: [
        { title: '系统', rows: [['型号', [mkt && mkt !== model ? mkt : '', model, brand].filter(Boolean).join(' · ')], ['安卓', `Android ${rel}（SDK ${sdk}）`], ['安全补丁', patch], ['版本号', build], ['处理器', `${soc || '?'} · ${cores} 核`], ['内核', kernel], ['已开机', dur(+v.uptime)], ['Root', v.root === '1' ? '有' : '没有']] },
        { title: '电池', rows: [['电量', (bat.level || '?') + '%'], ['状态', ({ 2: '充电中', 3: '放电', 4: '未充电', 5: '已充满' })[bat.status] || bat.status], ['电源', bat['AC powered'] === 'true' ? '充电器' : bat['USB powered'] === 'true' ? 'USB' : bat['Wireless powered'] === 'true' ? '无线' : '电池'], ['温度', bat.temperature ? (bat.temperature / 10).toFixed(1) + '°C' : '?'], ['电压', bat.voltage ? (bat.voltage / 1000).toFixed(2) + ' V' : '?'], ['健康', ({ 2: '良好', 3: '过热', 4: '损坏', 5: '过压', 7: '过冷' })[bat.health] || bat.health]] },
        { title: '存储与内存', rows: [['内存', `可用 ${gb(KB(mem.MemAvailable))} / 共 ${gb(KB(mem.MemTotal))}`], ['虚拟内存', KB(mem.SwapTotal) ? `已用 ${gb(KB(mem.SwapTotal) - KB(mem.SwapFree))} / ${gb(KB(mem.SwapTotal))}` : '—'], ['存储', size ? `已用 ${gb(+used * 1024)} / ${gb(+size * 1024)}（${pct}）` : '?'], ['最高温度', v.thermal ? (Math.round(+v.thermal / (+v.thermal > 1000 ? 1000 : 1))) + '°C' : '?'], ['应用', `${apps3} 个自己装的 / 共 ${appsAll}`]] },
        { title: '屏幕与网络', rows: [['分辨率', (res || '').replace(/.*: /, '') + ' · ' + (dens || '').replace(/.*: /, '') + 'dpi'], ['亮度', bmode === '1' ? `自动（${bright}）` : bright], ['自动息屏', timeout ? Math.round(timeout / 1000) + ' 秒' : '?'], ['Wi-Fi', wifi === '1' ? `开 · ${ssid || ''} · ${ip || ''}` : '关'], ['蓝牙', bt === '1' ? '开' : '关'], ['飞行模式', air === '1' ? '开' : '关'], ['勿扰', zen && zen !== '0' ? '开' : '关'], ['定位', loc && loc !== '0' ? '开' : '关'], ['无线调试', adbw === '1' ? '开' : '关']] }
      ],
      controls: { rotation: rot === '1', zen: !!(zen && zen !== '0'), bluetooth: bt === '1', autoBright: bmode === '1' },
      perm: {
        root: v.root === '1',
        a11y: all.map(c => ({ comp: c, pkg: c.split('/')[0], name: NAMES[c.split('/')[0]] || c.split('/')[0], on: enabled.some(e => same(e, c)), keep: keep.some(k => same(k, c)) }))
          .sort((a, b) => (b.keep - a.keep) || (b.on - a.on) || a.pkg.localeCompare(b.pkg)),
        proj,
        alive: (v.alive || '').split(/\s+/).filter(Boolean).map(x => { const [pkg, r] = x.split(':'); return { pkg, name: NAMES[pkg] || pkg, running: r === '1' }; })
      }
    };
  }

  async pc() {
    const sys = this.hub.adapter('system'), env = (sys && sys._env) || {};
    let disks = [];
    if (process.platform === 'darwin') {
      disks = (await require('../../lib/mac').disks()).map(x => [x.name, `已用 ${gb(x.used)} / ${gb(x.used + x.free)}`]);
    } else if (process.platform === 'win32') {
      const r = await run('powershell.exe', ['-NoProfile', '-Command', "Get-PSDrive -PSProvider FileSystem | Where-Object {$_.Used -ne $null} | ForEach-Object { '{0}|{1}|{2}' -f $_.Name,$_.Used,$_.Free }"], { timeoutMs: 15000 });
      disks = r.out.trim().split('\n').map(l => l.trim().split('|')).filter(x => x.length === 3).map(([n, u, f]) => [n + ': 盘', `已用 ${gb(+u)} / ${gb(+u + +f)}`]);
    }
    const tot = os.totalmem(), free = os.freemem();
    const hw = String(env.hw || '').split('\n');
    return {
      kind: 'pc',
      sections: [
        { title: '系统', rows: [['电脑名', os.hostname()], ['系统', env.os || os.release()], ['处理器', hw[1] || (os.cpus()[0] || {}).model], ['核心', os.cpus().length + ' 线程'], ['显卡', env.nvidia || hw[0] || '?'], ['已开机', dur(os.uptime())]] },
        { title: '内存与磁盘', rows: [['内存', `可用 ${gb(free)} / 共 ${gb(tot)}`], ...disks] },
        { title: '网络', rows: Object.entries(os.networkInterfaces()).flatMap(([n, l]) => l.filter(a => a.family === 'IPv4' && !a.internal).map(a => [n, a.address])).slice(0, 8) }
      ]
    };
  }

  async detail({ device }) {
    const d = this.hub.device(device);
    if (!d) throw new Error('没有这台设备');
    const base = { id: d.id, name: d.name, type: d.type, reach: this.hub.get(d.id, 'reach', 'channels') || null };
    if (d.self) return Object.assign(base, await this.pc());
    const adb = this.hub.adapter('adb');
    if (adb && adb.serialFor(d.id)) return Object.assign(base, await this.android(d.id));
    // 没有 adb：手机上装了群星（含群星链接）并配好对 → 让它自己报本机信息
    const sl = this.hub.adapter('starlink');
    const rep = sl && sl.report ? await sl.report(d.id).catch(() => null) : null;
    if (rep && rep.sections && rep.sections.length) {
      const age = Math.round((Date.now() - rep.ts) / 60000);
      return Object.assign(base, { kind: 'starlink', sections: rep.sections.concat(rep.cached ? [{ title: '说明', rows: [['数据', '手机现在不在线，这是 ' + (age < 1 ? '刚才' : age + ' 分钟前') + '的']] }] : []) });
    }
    return Object.assign(base, { kind: 'basic', sections: [{ title: '状态', rows: [['连接', (this.hub.get(d.id, 'reach', 'label')) || '离线'], ['地址', this.hub.get(d.id, 'reach', 'host') || this.hub.get(d.id, 'tailscale', 'ip') || '—'], ['系统', this.hub.get(d.id, 'tailscale', 'os') || '—'], ['说明', d.agent ? '这台是群星代理设备（剪贴板/文件），详细信息还没接' : '这台设备没连 adb，只能看到联网状态']] }] });
  }

  // ---------- 权限管家 ----------
  async a11y({ device, comp, on, keep }) {
    const out = await this.sh(device, 'settings get secure enabled_accessibility_services', false);
    let list = out.trim() === 'null' ? [] : out.trim().split(':').filter(Boolean);
    if (keep !== undefined) {
      const p = this.perm[device] = this.perm[device] || { keep: [] };
      p.keep = p.keep.filter(k => !same(k, comp));
      if (keep) p.keep.push(comp);
      this.save();
      if (keep) on = true;          // 保活 = 先打开
    }
    if (on !== undefined) {
      list = list.filter(x => !same(x, comp));
      if (on) list.push(comp);
      await this.sh(device, `settings put secure enabled_accessibility_services ${q(list.join(':'))}; settings put secure accessibility_enabled ${list.length ? 1 : 0}`, true);
    }
    return keep !== undefined ? (keep ? '已打开并保活：掉了 30 秒内自动重开' : '不再保活（没有把它关掉）') : (on ? '已打开' : '已关闭');
  }

  async projection({ device, pkg, on }) {
    if (!/^[\w.]+$/.test(pkg || '')) throw new Error('包名不对');
    await this.sh(device, `appops set ${pkg} PROJECT_MEDIA ${on ? 'allow' : 'default'}`, true);
    return on ? '已免确认：截屏 / 录音时不再弹确认框' : '已恢复确认';
  }

  async alive({ device, pkg, on }) {
    if (!/^[\w.]+$/.test(pkg || '')) throw new Error('包名不对');
    const p = this.perm[device] = this.perm[device] || { keep: [] };
    p.alive = (p.alive || []).filter(x => x !== pkg);
    if (on) p.alive.push(pkg);
    this.save();
    if (on) { const r = await this.wake(device, pkg); return '已加入「保持运行」' + (r ? '，' + r : ''); }
    return '不再保持运行（没有把它关掉）';
  }
  // 进程不在就用 root 发一条无害的组件广播（androidx 的 ProfileInstallReceiver，几乎每个 App 都有，收到 BENCHMARK_OPERATION 不带参数什么都不做）
  async wake(device, pkg) {
    const out = await this.sh(device, `pidof ${pkg} >/dev/null && echo RUN || { ${wakeCmd(pkg)}; sleep 3; pidof ${pkg} >/dev/null && echo UP || echo FAIL; }`, true, 20000);
    return /RUN/.test(out) ? '它正在运行' : /UP/.test(out) ? '已拉起' : '拉不起来（这个 App 可能没有可用的组件）';
  }

  async apps({ device }) {
    const out = await this.sh(device, 'pm list packages -3', false);
    return out.split('\n').map(l => l.replace('package:', '').trim()).filter(Boolean).sort();
  }

  async setting({ device, key, value }) {
    const cmds = {
      rotation: v => `settings put system accelerometer_rotation ${v ? 1 : 0}`,
      zen: v => `cmd notification set_dnd ${v ? 'priority' : 'off'}`,
      bluetooth: v => `svc bluetooth ${v ? 'enable' : 'disable'}`,
      autoBright: v => `settings put system screen_brightness_mode ${v ? 1 : 0}`
    };
    if (!cmds[key]) throw new Error('不支持改这一项');
    await this.sh(device, cmds[key](value), true);
    return '已设置';
  }

  // 每 30 秒：每台设备检查一遍要保活的无障碍服务，掉了就重新打开
  async keeper() {
    const adb = this.hub.adapter('adb');
    for (const [id, p] of Object.entries(this.perm)) {
      if (!p.keep || !p.keep.length || !adb || !adb.serialFor(id)) continue;
      try {
        const cur = (await this.sh(id, 'settings get secure enabled_accessibility_services', false)).trim();
        const list = cur === 'null' ? [] : cur.split(':').filter(Boolean);
        const miss = p.keep.filter(k => !list.some(x => same(x, k)));
        if (miss.length) {
          const next = list.concat(miss);
          await this.sh(id, `settings put secure enabled_accessibility_services ${q(next.join(':'))}; settings put secure accessibility_enabled 1`, true);
          this.keepLog[id] = { at: Date.now(), revived: miss };
        }
        // 开关开着但进程没了：系统把它当"崩溃"不再绑定 → 关一下再开
        const on = p.keep.filter(k => list.some(x => same(x, k)));
        if (on.length) {
          const st = await this.sh(id, on.map(k => `pidof ${k.split('/')[0]} >/dev/null || echo DEAD:${k}`).join('; '), false);
          const dead = (st.match(/DEAD:\S+/g) || []).map(x => x.slice(5));
          if (dead.length) {
            const without = list.filter(x => !dead.some(d => same(x, d)));
            await this.sh(id, `settings put secure enabled_accessibility_services ${q(without.join(':') || 'null')}; sleep 1; settings put secure enabled_accessibility_services ${q(list.join(':'))}; settings put secure accessibility_enabled 1`, true);
            this.keepLog[id] = { at: Date.now(), rebound: dead };
          }
        }
      } catch (e) {}
    }
    for (const [id, p] of Object.entries(this.perm)) {
      if (!p.alive || !p.alive.length || !adb || !adb.serialFor(id)) continue;
      try {
        const out = await this.sh(id, p.alive.map(pkg => `pidof ${pkg} >/dev/null || { ${wakeCmd(pkg)}; echo WOKE:${pkg}; }`).join('; '), true);
        const woke = (out.match(/WOKE:\S+/g) || []).map(x => x.slice(5));
        if (woke.length) this.keepLog[id] = Object.assign({}, this.keepLog[id], { at: Date.now(), woke });
      } catch (e) {}
    }
  }

  // ---------- 综合 ----------
  pcUsage(day) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(this.usageDir, 'pc', day + '.json'), 'utf8'));
      let cats = {}; try { cats = JSON.parse(fs.readFileSync(path.join(this.usageDir, 'categories.json'), 'utf8')); } catch (e) {}
      const cat = n => { for (const [c, ks] of Object.entries(cats)) if (Array.isArray(ks) && ks.some(k => n.toLowerCase().includes(String(k).toLowerCase()))) return c; return '其他'; };
      const apps = Object.entries(j.apps || {}).map(([n, s]) => ({ label: n, min: Math.round(s / 60), category: cat(n) })).sort((a, b) => b.min - a.min);
      const sum = c => apps.filter(a => !c || a.category === c).reduce((t, a) => t + a.min, 0);
      return { totalMin: sum(), studyMin: sum('学习'), funMin: sum('娱乐'), top: apps.slice(0, 5) };
    } catch (e) { return null; }
  }

  async probe() {
    const now = new Date(), day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const usage = {};
    const self = this.hub.devices.find(d => d.self);
    const pcu = this.pcUsage(day);
    if (self && pcu) usage[self.id] = pcu;
    for (const d of this.hub.devices) {
      const st = this.hub.get(d.id, 'stats', 'todayMin');
      if (st != null) usage[d.id] = { totalMin: st, studyMin: this.hub.get(d.id, 'stats', 'studyMin') || 0, funMin: this.hub.get(d.id, 'stats', 'funMin') || 0, top: (this.hub.get(d.id, 'stats', 'top') || []).map(x => ({ label: x.label, min: x.minutes, category: x.category })) };
    }
    return { _note: { day, usage, keep: Object.fromEntries(Object.entries(this.perm).map(([k, v]) => [k, (v.keep || []).length])), keepLog: this.keepLog } };
  }

  actions() {
    return {
      detail: a => this.detail(a || {}),
      a11y: a => this.a11y(a || {}),
      projection: a => this.projection(a || {}),
      alive: a => this.alive(a || {}),
      apps: a => this.apps(a || {}),
      setting: a => this.setting(a || {})
    };
  }
}

// 拉起一个 App 的进程（root）。玩游戏时 ColorOS 开「严格模式」，连 root 发的广播都会被拦（prevent start … strict mode = true），
// 但 am startservice 拉它自己的服务不拦，所以已知的 App 先用服务，再用广播兜底
const WAKE_SVC = { 'com.eusoft.eudic': 'com.eusoft.dict.service.WordCardPlayService' };
function wakeCmd(pkg) {
  const b = `am broadcast -n ${pkg}/androidx.profileinstaller.ProfileInstallReceiver -a androidx.profileinstaller.action.BENCHMARK_OPERATION >/dev/null 2>&1`;
  return WAKE_SVC[pkg] ? `am startservice -n ${pkg}/${WAKE_SVC[pkg]} >/dev/null 2>&1; sleep 1; pidof ${pkg} >/dev/null || ${b}` : b;
}

// 常用 App 的中文名（复用内存管家那张表）
let _names = null;
function appNames(root) {
  if (_names) return _names;
  _names = { 'com.starry.lookup': '群星取词', 'com.eusoft.eudic': '欧路词典', 'com.starry.notebook': '收进群星', 'com.starry.caption': '群星字幕', 'com.quickcursor': 'Quick Cursor', 'net.dinglisch.android.taskerm': 'Tasker', 'io.github.mangi.eta': 'Eta',
    'com.pranavpandey.rotation': 'Rotation', 'com.camel.corp.universalcopy': 'Universal Copy', 'bin.mt.plus.canary': 'MT 管理器', 'com.omarea.vtools': 'Scene' };
  try {
    const src = fs.readFileSync(path.join(root, 'adapters', 'memory.js'), 'utf8');
    for (const m of src.matchAll(/'([\w.]+)':\s*'([^']+)'/g)) if (!_names[m[1]]) _names[m[1]] = m[2];
  } catch (e) {}
  return _names;
}

function same(a, b) {   // 无障碍组件名有两种写法：pkg/.Svc 和 pkg/pkg.Svc
  const n = s => { const [p, c] = String(s).split('/'); return p + '/' + (c && c.startsWith('.') ? p + c : c); };
  return n(a).toLowerCase() === n(b).toLowerCase();
}
const gb = b => (b / 1073741824 >= 100 ? Math.round(b / 1073741824) : (b / 1073741824).toFixed(1)) + ' GB';
const dur = s => { s = +s || 0; const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60; return (d ? d + ' 天 ' : '') + (h ? h + ' 小时 ' : '') + m + ' 分'; };

module.exports = DeviceAdapter;
