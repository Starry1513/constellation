// 群星 · 各设备的 App 版本 + 一键更新
//   · 电脑上的 APK：扫 D:\android 下的 *.apk（不扫 _archive / _to_delete，跳过 60MB 以上的），读出包名和版本号，每个包只留版本最高的
//   · 设备上的：每台连着 adb 的设备，列出装着的群星系 App（com.starry.*）和版本
//   · 设备上的比电脑上的旧 → 显示「更新到 x」；「全部更新」= 每台设备上每个旧的都 adb install -r
const fs = require('fs');
const path = require('path');
const { apkInfo } = require('./apkinfo');

const SKIP_DIR = /^(_archive|_to_delete|node_modules|build|\.git|临时.*)$/i, MAX_APK = 60e6, PREFIX = 'com.starry.';

class AppSync {
  constructor(adb) {
    this.a = adb; this.hub = adb.hub; this.home = path.dirname(this.hub.root); this.cache = {}; this.dev = {}; this.busy = {}; this.logs = []; this.cat = null;
    // 扫 APK 第一次要读文件（几秒），放后台：启动 15 秒后一次，之后每 5 分钟（文件没变就只看修改时间，很快）
    setTimeout(() => this.bg(), 15e3); setInterval(() => this.bg(), 5 * 60e3);
  }
  bg() { setImmediate(() => { try { this.catAt = 0; this.catalog(); } catch (e) {} }); for (const d of this.hub.devices) if (d.adb && this.a.serialFor(d.id)) this.deviceApps(d.id).catch(() => {}); }
  L(m) { const d = new Date(); this.logs.push(String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ' ' + m); if (this.logs.length > 60) this.logs.splice(0, 20); }

  // 电脑上的 APK：{ pkg → {file, versionCode, versionName} }（最高版本）
  catalog() {
    if (this.catAt && Date.now() - this.catAt < 60e3) return this.cat;
    const best = {};
    const walk = (dir, depth) => {
      let es = []; try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const e of es) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < 3 && !SKIP_DIR.test(e.name)) walk(f, depth + 1); continue; }
        if (!/\.apk$/i.test(e.name)) continue;
        let st; try { st = fs.statSync(f); } catch (x) { continue; }
        if (st.size > MAX_APK) continue;
        const k = f + '|' + st.mtimeMs;
        if (!this.cache[k]) { try { this.cache[k] = apkInfo(f); } catch (x) { this.cache[k] = { bad: true }; } }
        const i = this.cache[k];
        if (!i.package || !i.package.startsWith(PREFIX)) continue;
        const b = best[i.package];
        if (!b || i.versionCode > b.versionCode || (i.versionCode === b.versionCode && st.mtimeMs > b.mtime)) best[i.package] = { file: f, versionCode: i.versionCode, versionName: i.versionName, mtime: st.mtimeMs };
      }
    };
    walk(this.home, 0);
    this.cat = best; this.catAt = Date.now();
    return best;
  }

  // 一台设备上装着的群星系 App：{ pkg → {versionCode, versionName} }
  async deviceApps(id) {
    const s = this.a.serialFor(id); if (!s) return null;
    const cmd = "for p in $(pm list packages | grep -o 'com\\.starry[^ ]*'); do d=$(dumpsys package $p 2>/dev/null | grep -m2 -oE 'versionCode=[0-9]+|versionName=[^ ]+' | tr '\\n' ' '); echo \"$p $d\"; done";
    const r = await this.a.adb(['-s', s, 'shell', cmd], { timeoutMs: 30000 });
    const out = {};
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(com\.starry\S*)\s+(.*)$/); if (!m) continue;
      const vc = (m[2].match(/versionCode=(\d+)/) || [])[1], vn = (m[2].match(/versionName=(\S+)/) || [])[1];
      out[m[1]] = { versionCode: +vc || 0, versionName: vn || '' };
    }
    this.dev[id] = { at: Date.now(), apps: out };
    return out;
  }

  async refresh() { for (const d of this.hub.devices) if (d.adb && this.a.serialFor(d.id)) await this.deviceApps(d.id).catch(() => {}); this.catAt = 0; this.catalog(); }

  async install(id, pkg) {
    const c = this.catalog()[pkg]; if (!c) throw new Error('电脑上没找到 ' + pkg + ' 的 APK');
    const s = this.a.serialFor(id); if (!s) throw new Error('这台设备的 adb 没连上');
    const key = id + '|' + pkg; if (this.busy[key]) throw new Error('正在装');
    this.busy[key] = true;
    try {
      const d = this.hub.device(id), r = (await this.a.adb(['-s', s, 'install', '-r', c.file], { timeoutMs: 240000 })).out.trim();
      const ok = /Success/.test(r);
      this.L(`${d ? d.name : id} · ${pkg} → ${c.versionName}：${ok ? '成功' : r.split('\n').pop()}`);
      if (!ok) throw new Error(r.split('\n').pop());
      // 群星链接：装完把服务拉起来（覆盖安装会停掉它）
      if (pkg === 'com.starry.link') await this.a.adb(['-s', s, 'shell', 'su -c "am start-foreground-service -n com.starry.link/.android.LinkService" 2>/dev/null || am start -n com.starry.link/com.starry.hub.MainActivity'], { timeoutMs: 15000 }).catch(() => {});
      await this.deviceApps(id).catch(() => {});
      return `${d ? d.name : id} 的 ${pkg} 已更新到 ${c.versionName}`;
    } finally { delete this.busy[key]; }
  }

  // 每台设备上每个比电脑旧的都装一遍
  async updateAll() {
    await this.refresh();
    const cat = this.catalog(), todo = [];
    for (const [id, v] of Object.entries(this.dev)) for (const [pkg, iv] of Object.entries(v.apps)) if (cat[pkg] && cat[pkg].versionCode > iv.versionCode) todo.push([id, pkg]);
    if (!todo.length) return '都是最新的';
    const res = [];
    for (const [id, pkg] of todo) { try { res.push(await this.install(id, pkg)); } catch (e) { res.push(`${id} · ${pkg} 失败：${e.message}`); } }
    return res.join('\n');
  }

  status() {
    const cat = this.cat || {};
    const devs = this.hub.devices.filter(d => d.adb).map(d => ({ id: d.id, name: d.name, online: !!this.a.serialFor(d.id), at: (this.dev[d.id] || {}).at || null, apps: (this.dev[d.id] || {}).apps || null }));
    const pkgs = [...new Set([...Object.keys(cat), ...devs.flatMap(d => Object.keys(d.apps || {}))])].sort();
    return { pkgs: pkgs.map(p => ({ pkg: p, latest: cat[p] ? { versionCode: cat[p].versionCode, versionName: cat[p].versionName, file: path.relative(this.home, cat[p].file) } : null })), devs, busy: Object.keys(this.busy), log: this.logs.slice(-20) };
  }
}
module.exports = { AppSync };
