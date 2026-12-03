// 能力：modules（平板要刷的 KernelSU/Magisk 模块、要装的自家 App）。
// 对比"电脑上的最新包"和"设备上装着的"，给出状态：未安装 / 已是最新 / 可更新 / 已禁用 / 重启后生效，并能一键刷入。
const Adapter = require('../../lib/adapter');
const { run, exists } = require('../../lib/run');
const { moduleProp, parseProp } = require('../../lib/zipprop');
const fs = require('fs');
const path = require('path');

class ModulesAdapter extends Adapter {
  constructor() { super('modules', ['modules']); this.cache = {}; this.at = {}; }

  async init(hub) {
    this.hub = hub;
    this.exe = hub.tool('adb');
    this.mods = (hub.cfg.modules || []).map(m => Object.assign({}, m, { zipPath: path.resolve(hub.root, m.zip) }));
    this.apps = (hub.cfg.apps || []).map(a => Object.assign({}, a, { dirPath: path.resolve(hub.root, a.apkDir) }));
  }

  localModule(m) {
    if (!exists(m.zipPath)) return null;
    try { const p = moduleProp(m.zipPath); return p ? { version: p.version, versionCode: +p.versionCode || 0 } : null; } catch (e) { return null; }
  }

  latestApk(a) {
    try {
      const re = new RegExp('^' + (a.apkPrefix || '') + '.*?([\\d.]+)\\.apk$', 'i');
      let best = null;
      for (const f of fs.readdirSync(a.dirPath)) {
        const m = f.match(re);
        if (m && (!best || cmpVer(m[1], best.version) > 0)) best = { version: m[1], file: path.join(a.dirPath, f) };
      }
      return best;
    } catch (e) { return null; }
  }

  async probe() {
    const adb = this.hub.adapter('adb');
    const res = {};
    const devs = new Set([...this.mods.map(m => m.device), ...this.apps.map(a => a.device)]);
    for (const id of devs) {
      const serial = adb && adb.serialFor(id);
      if (!serial) { res[id] = Object.assign({ offline: true }, this.cache[id] || this.view(id, null)); continue; }
      if (!this.cache[id] || Date.now() - this.at[id] > 60000) {
        this.cache[id] = this.view(id, await this.scan(serial, id));
        this.at[id] = Date.now();
      }
      res[id] = this.cache[id];
    }
    return res;
  }

  // 一次 adb 调用读完：root 管理器、全部模块、待生效的更新、App 版本
  async scan(serial, devId) {
    const pkgs = this.apps.filter(a => a.device === devId).map(a => a.pkg);
    const sh = [
      'R=none; [ -x /data/adb/ksud ] && R="KernelSU $(/data/adb/ksud -V 2>/dev/null | tail -1)"; [ "$R" = none ] && [ -d /data/adb/magisk ] && R="Magisk $(magisk -v 2>/dev/null)"; echo "R|$R"',
      'for d in /data/adb/modules/*; do [ -f $d/module.prop ] || continue; f=""; [ -f $d/disable ] && f="${f}D"; [ -f $d/remove ] && f="${f}X"; [ -f $d/update ] && f="${f}U"; echo "M|$(basename $d)|$f|$(grep -E "^(name|version|versionCode)=" $d/module.prop | tr "\\n" "\\t")"; done',
      'for d in /data/adb/modules_update/*; do [ -d $d ] && echo "P|$(basename $d)|$(grep -E "^(version|versionCode)=" $d/module.prop | tr "\\n" "\\t")"; done'
    ].join('; ');
    const r = await run(this.exe, ['-s', serial, 'shell', 'su -c \'' + sh.replace(/'/g, "'\\''") + '\''], { timeoutMs: 20000 });
    const out = { root: null, mods: {}, pending: {}, apps: {} };
    for (const line of r.out.split('\n')) {
      const [k, a, b, c] = line.split('|');
      if (k === 'R') out.root = a === 'none' ? null : a;
      if (k === 'M') { const p = parseProp(String(c || '').replace(/\t/g, '\n')); out.mods[a] = { name: p.name, version: p.version, versionCode: +p.versionCode || 0, disabled: b.includes('D'), remove: b.includes('X') }; }
      if (k === 'P') { const p = parseProp(String(b || '').replace(/\t/g, '\n')); out.pending[a] = { version: p.version, versionCode: +p.versionCode || 0 }; }
    }
    if (/not found|permission denied|inaccessible/i.test(r.out) && !out.root) out.noRoot = true;
    for (const pkg of pkgs) {
      const d = await run(this.exe, ['-s', serial, 'shell', `dumpsys package ${pkg} | grep -m2 -E "versionName|versionCode"`], { timeoutMs: 10000 });
      const vn = d.out.match(/versionName=(\S+)/);
      out.apps[pkg] = vn ? vn[1] : null;
    }
    return out;
  }

  view(devId, s) {
    const mods = this.mods.filter(m => m.device === devId).map(m => {
      const local = this.localModule(m);
      const inst = s && s.mods[m.id], pend = s && s.pending[m.id];
      let status = 'unknown';
      if (s) {
        if (pend && (!local || pend.versionCode >= local.versionCode)) status = 'pending';
        else if (!inst) status = 'missing';
        else if (inst.remove) status = 'removing';
        else if (local && local.versionCode > inst.versionCode) status = 'outdated';
        else if (inst.disabled) status = 'disabled';
        else status = 'ok';
      }
      return { id: m.id, name: m.name, why: m.why, local, installed: inst || null, pending: pend || null, status };
    });
    const others = s ? Object.entries(s.mods).filter(([id]) => !this.mods.some(m => m.id === id))
      .map(([id, v]) => ({ id, name: v.name || id, version: v.version, disabled: v.disabled })) : [];
    const apps = this.apps.filter(a => a.device === devId).map(a => {
      const latest = this.latestApk(a), inst = s ? s.apps[a.pkg] : undefined;
      const status = !s ? 'unknown' : !inst ? 'missing' : latest && cmpVer(latest.version, inst) > 0 ? 'outdated' : 'ok';
      return { pkg: a.pkg, name: a.name, installed: inst || null, latest: latest ? latest.version : null, status };
    });
    return { root: s ? s.root : null, noRoot: s ? !!s.noRoot : undefined, modules: mods, others, apps };
  }

  need(device) {
    const s = this.hub.adapter('adb') && this.hub.adapter('adb').serialFor(device);
    if (!s) throw new Error('这台设备的 adb 没连上');
    return s;
  }

  actions() {
    return {
      // 刷入/更新模块：推 zip → ksud（或 magisk）安装。重启后生效。
      flash: async ({ device, id }) => {
        const serial = this.need(device);
        const m = this.mods.find(x => x.id === id && x.device === device);
        if (!m || !exists(m.zipPath)) throw new Error('电脑上找不到这个模块的安装包');
        const tmp = '/data/local/tmp/' + path.basename(m.zipPath);
        const p = await run(this.exe, ['-s', serial, 'push', m.zipPath, tmp], { timeoutMs: 60000 });
        if (p.code !== 0) throw new Error('推送失败：' + p.out.trim().split('\n').pop());
        const r = await run(this.exe, ['-s', serial, 'shell',
          `su -c '[ -x /data/adb/ksud ] && /data/adb/ksud module install ${tmp} || magisk --install-module ${tmp}'`], { timeoutMs: 120000 });
        this.at[device] = 0;
        const ok = /success|Done|installed/i.test(r.out);
        if (!ok) throw new Error('安装没成功：' + r.out.trim().split('\n').slice(-3).join(' / '));
        return '已刷入 ' + m.name + '，重启平板后生效';
      },
      // 启用/禁用某个模块（重启生效）
      toggle: async ({ device, id, enable }) => {
        const serial = this.need(device);
        if (!/^[\w.-]+$/.test(id)) throw new Error('模块 id 不合法');
        const cmd = enable ? `rm -f /data/adb/modules/${id}/disable` : `touch /data/adb/modules/${id}/disable`;
        await run(this.exe, ['-s', serial, 'shell', `su -c '${cmd}'`], { timeoutMs: 10000 });
        this.at[device] = 0;
        return (enable ? '已启用' : '已禁用') + '，重启后生效';
      },
      // 安装/更新自家 App
      install: async ({ device, pkg }) => {
        const serial = this.need(device);
        const a = this.apps.find(x => x.pkg === pkg && x.device === device);
        const latest = a && this.latestApk(a);
        if (!latest) throw new Error('电脑上找不到安装包');
        const r = await run(this.exe, ['-s', serial, 'install', '-r', latest.file], { timeoutMs: 180000 });
        this.at[device] = 0;
        if (!/Success/.test(r.out)) throw new Error('安装失败：' + r.out.trim().split('\n').pop());
        return `${a.name} 已更新到 ${latest.version}`;
      },
      reboot: async ({ device }) => {
        await run(this.exe, ['-s', this.need(device), 'shell', 'su -c "svc power reboot || reboot"'], { timeoutMs: 10000 });
        return '平板正在重启，大约 1 分钟后自动重连';
      },
      rescan: async ({ device }) => { this.at[device] = 0; return '已刷新'; }
    };
  }
}

function cmpVer(a, b) {
  const x = String(a).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const y = String(b).replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; }
  return 0;
}

module.exports = ModulesAdapter;
