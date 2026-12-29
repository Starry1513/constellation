// 能力：clipboard（共享剪贴板）+ agent（Mac 等装了"群星代理"的电脑）。
// 群星当中转：
//   Windows 剪贴板 ←→ 群星 ←→ Mac 代理（pbcopy/pbpaste）
//   安卓那边不用管：电脑上的 KDE Connect 本来就会把 Windows 剪贴板和手机/平板互相同步，
//   所以 Mac 复制 → 群星写进 Windows 剪贴板 → KDE 自动发到手机；手机复制 → KDE → Windows → 群星 → Mac。
// 剪贴板内容只放内存（最新一条 + 最近 20 条），不写硬盘。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const phoneClipd = require('../../lib/phone-clipd');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;
const win = WIN ? require('../../lib/win') : null;
const MAX = 1024 * 1024; // 单条最多 1MB 文字
const SHOT_PROBE_CMD = 'for d in /sdcard/Pictures/Screenshots /sdcard/DCIM/Screenshots; do [ -d "$d" ] || continue; f=$(ls -t "$d" 2>/dev/null | grep -iE "\\.(png|jpe?g|webp)$" | grep -vE "^\\.(pending|trashed)" | head -n 1); [ -n "$f" ] && stat -c "%Y|%s|$d/$f" "$d/$f" 2>/dev/null; done | sort -t"|" -k1,1nr | head -n 1';

function parseLatestShot(raw) {
  const line = String(raw || '').trim().split(/\r?\n/)[0] || '';
  const m = line.match(/^(\d+)\|(\d+)\|(\/.+\.(?:png|jpe?g|webp))$/i);
  if (!m) return null;
  const mtime = Number(m[1]), size = Number(m[2]), remotePath = m[3];
  const base = path.posix.basename(remotePath);
  if (!base || /^\.(pending|trashed)/i.test(base) || size < 2048) return null;
  return { mtime, size, path: remotePath, name: base };
}

class ClipAdapter extends Adapter {
  constructor() { super('clip', ['clipboard', 'agent']); this.cur = null; this.history = []; this.agents = new Map(); this.paused = false; this.notify = true; this.shotSync = true; this.shotState = {}; this.shotBusy = {}; this.lastShotSync = null; this.shotTimer = null; this.phoneClip = {}; this.phoneClipAt = {}; this.phoneClipBusy = {}; this.phonePerms = {}; this.lastTest = {}; }

  async init(hub) {
    this.hub = hub;
    this.file = path.join(hub.root, 'data', 'clip.json');
    try {
      const c = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (c.notify !== undefined) this.notify = !!c.notify;
      if (c.shotSync !== undefined) this.shotSync = !!c.shotSync;
    } catch (e) {}
    this.headless = !!(hub && typeof hub.isHeadless === 'function' && hub.isHeadless());
    if (!this.headless) {
      if (WIN) this.watchPc();
      else if (MAC) this.watchMac();
      if (MAC || WIN) this.startShotWatch();
    }
  }
  saveCfg() { try { if (this.file) fs.writeFileSync(this.file, JSON.stringify({ notify: this.notify, shotSync: this.shotSync })); } catch (e) {} }
  pcToast(title, body) {
    if (WIN && this.hub && this.hub.root) {
      const dataDir = path.join(this.hub.root, 'data');
      if (win && win.trayAlive(dataDir)) {
        if (win.queueToast(title, body, '', null, dataDir)) return;
      }
      try { fs.writeFileSync(path.join(dataDir, 'toast.cmd'), JSON.stringify({ title, body }), 'utf8'); } catch (e) {}
    }
    const sl = this.hub && this.hub.adapter('starlink');
    if (sl && sl.toast) sl.toast(title, body, null, { skipTray: true });
  }

  // 常驻一个 PowerShell，每 0.7 秒看一眼 Windows 剪贴板，变了就输出一行（base64，避开中文编码问题）
  watchPc() {
    const ps = "$l=$null; while($true){ try{ $t=Get-Clipboard -Raw -Format Text }catch{ $t=$null }; " +
      "if($t -ne $null -and $t -ne $l){ $l=$t; [Console]::Out.WriteLine('CLIP '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($t))); [Console]::Out.Flush() }; Start-Sleep -Milliseconds 700 }";
    const p = this.pc = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '', first = true;
    p.stdout.on('data', c => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('CLIP ')) continue;
        const text = Buffer.from(line.slice(5), 'base64').toString('utf8');
        if (first) { first = false; this.cur = this.cur || { text, from: 'pc', at: Date.now(), id: 0 }; continue; } // 启动时已有的内容不算新复制
        this.set(text, 'pc');
      }
    });
    p.on('exit', () => { if (!this.stopped) setTimeout(() => this.watchPc(), 3000); });
    process.on('exit', () => { this.stopped = true; try { p.kill(); } catch (e) {} });
  }

  // Mac：直接轮询 pbpaste（0.7 秒），和 Windows 的 PowerShell 常驻是一样的效果
  watchMac() {
    this.pc = mac.watchClip(text => this.set(text, 'pc'), text => { this.cur = this.cur || (text ? { text, from: 'pc', at: Date.now(), id: 0 } : null); });
  }

  async setPc(text) {
    if (MAC) { if (this.pc && this.pc.mark) this.pc.mark(text); await mac.writeClip(text); return; }
    if (!WIN) return;
    await run('powershell.exe', ['-NoProfile', '-STA', '-Command',
      "$t=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())); Set-Clipboard -Value $t"],
      { timeoutMs: 10000, input: Buffer.from(text, 'utf8').toString('base64') });
  }

  // 把图片文件写入电脑剪贴板（Mac 支持 PNG/JPG；WebP 自动通过 sips 转 PNG；Windows 走 Forms.Clipboard）
  async setPcImage(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return false;
    if (MAC) {
      let target = filePath;
      if (/\.webp$/i.test(filePath)) {
        const png = filePath.replace(/\.webp$/i, '.png');
        await mac.exec('sips', ['-s', 'format', 'png', filePath, '--out', png], { timeoutMs: 8000 });
        if (fs.existsSync(png)) target = png;
      }
      return await mac.writeClipImage(target);
    }
    if (WIN) {
      const b64Path = Buffer.from(filePath, 'utf8').toString('base64');
      const r = await run('powershell.exe', ['-NoProfile', '-STA', '-Command',
        "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())); $img=[Drawing.Image]::FromFile($p); [Windows.Forms.Clipboard]::SetImage($img); $img.Dispose()"],
        { timeoutMs: 10000, input: b64Path });
      return r.code === 0;
    }
    return false;
  }

  startShotWatch() {
    if (this.shotTimer) clearInterval(this.shotTimer);
    this.shotTimer = setInterval(() => {
      if (!this.shotSync || this.paused) return;
      this.pollPhoneShots().catch(() => {});
    }, 3000);
    if (this.shotTimer.unref) this.shotTimer.unref();
  }

  _pruneShotCache(dir, keep = 10) {
    try {
      const files = fs.readdirSync(dir)
        .map(f => { const p = path.join(dir, f); return { p, m: fs.statSync(p).mtimeMs }; })
        .sort((a, b) => b.m - a.m);
      for (const f of files.slice(keep)) try { fs.unlinkSync(f.p); } catch (e) {}
    } catch (e) {}
  }

  async _probeDeviceLatestShot(adb, serial) {
    const r = await adb.adb(['-s', serial, 'shell', SHOT_PROBE_CMD], { timeoutMs: 5000 }).catch(() => ({ out: '' }));
    return parseLatestShot(r && r.out);
  }

  async syncDeviceShot(d, { force = false, latestOverride = null } = {}) {
    const adb = this.hub && this.hub.adapter('adb');
    const serial = adb && adb.serialFor ? adb.serialFor(d.id) : null;
    if (!serial) return null;
    if (this.shotBusy[d.id] && !force) return null;
    this.shotBusy[d.id] = true;
    try {
      const latest = latestOverride || await this._probeDeviceLatestShot(adb, serial);
      if (!latest) return null;
      const prev = this.shotState[d.id];
      // 启动后的第一次扫描只记录基线，不把旧截图塞进剪贴板
      if (!prev && !force) {
        this.shotState[d.id] = latest;
        return null;
      }
      if (!force && prev && prev.path === latest.path && prev.mtime >= latest.mtime) {
        return null;
      }
      this.shotState[d.id] = latest;

      const root = (this.hub && this.hub.root) || path.join(__dirname, '..', '..');
      const dir = path.join(root, 'data', 'clip_shots');
      fs.mkdirSync(dir, { recursive: true });
      const safeName = latest.name.replace(/[^\w.\-]/g, '_');
      const localPath = path.join(dir, `${d.id}_${safeName}`);
      const pull = await adb.adb(['-s', serial, 'pull', latest.path, localPath], { timeoutMs: 15000 });
      if (pull.code !== 0 || !fs.existsSync(localPath)) {
        throw new Error('拉取截图失败：' + String(pull.out || '').trim().slice(0, 120));
      }
      const ok = await this.setPcImage(localPath);
      this._pruneShotCache(dir, 10);
      if (!ok) throw new Error('写入电脑图片剪贴板失败');

      this.lastShotSync = {
        device: d.id,
        deviceName: d.name,
        name: latest.name,
        size: latest.size,
        localPath,
        at: Date.now()
      };
      if (this.notify && this.hub) {
        const kb = Math.max(1, Math.round(latest.size / 1024));
        this.pcToast('截图已进剪贴板 ← ' + d.name, `直接 ${MAC ? '⌘V' : 'Ctrl+V'} 粘贴（${kb} KB）`);
      }
      if (this.hub && this.hub.poll) setTimeout(() => this.hub.poll().catch(() => {}), 150);
      return this.lastShotSync;
    } finally {
      this.shotBusy[d.id] = false;
    }
  }

  async pollPhoneShots() {
    const adb = this.hub && this.hub.adapter('adb');
    if (!adb || !adb.serialFor) return;
    const list = (this.hub.devices || []).filter(d => !d.self && d.adb && adb.serialFor(d.id));
    await Promise.all(list.map(d => this.syncDeviceShot(d, { force: false }).catch(() => {})));
  }

  // 新内容进来：记下，再发给除了来源以外的所有地方
  set(text, from) {
    if (typeof text !== 'string' || !text || text.length > MAX) return false;
    if (this.cur && this.cur.text === text) return false;   // 同一段内容（包括自己刚写进去又被读回来的）不重复转发
    this.cur = { text, from, at: Date.now(), id: Date.now() };
    this.history.unshift({ text, from, at: this.cur.at });
    this.history.length = Math.min(this.history.length, 20);
    if (this.paused) return true;
    if (from !== 'pc' && !this.headless) {
      this.setPc(text).catch(() => {});
      if (this.notify && this.hub) {
        const dev = this.hub.device && this.hub.device(from);
        const label = (dev && dev.name) || (from === 'hub' ? '群星历史' : from);
        this.pcToast('剪贴板 ← ' + label, text.slice(0, 120));
      }
    } else if (this.notify && this.hub) {
      this.pcToast('剪贴板已同步', text.slice(0, 120));
    }
    for (const [id, a] of this.agents) if (id !== from) this.send(id, 'clip ' + Buffer.from(text, 'utf8').toString('base64'));
    // 检测到 B站链接时，自动在手机上弹出「打开 B站」灵动岛胶囊（异步不阻塞剪贴板转发）
    const isl = this.hub && this.hub.adapter && this.hub.adapter('island');
    if (isl && isl.onClipboard) isl.onClipboard(text, from).catch(() => {});
    setTimeout(() => this.hub.poll().catch(() => {}), 200);
    return true;
  }

  // ---- 代理（Mac）连接 ----
  attach(id, res, ip) {
    const old = this.agents.get(id);
    if (old) try { old.res.end(); } catch (e) {}
    const a = { res, ip, since: Date.now(), at: Date.now() };
    this.agents.set(id, a);
    this.send(id, 'clipnotify ' + (this.notify ? '1' : '0'));
    res.on('close', () => { if (this.agents.get(id) === a) { this.agents.delete(id); this.hub.poll().catch(() => {}); } });
    this.hub.poll().catch(() => {});
  }
  send(id, line) { const a = this.agents.get(id); if (!a) return false; try { a.res.write('data: ' + line + '\n\n'); a.at = Date.now(); return true; } catch (e) { return false; } }
  online(id) { return this.agents.has(id); }

  // 自动保活已连上 ADB（有线或无线）的安卓设备上的免 root 剪贴板守护，每台每 2 分钟检查一次
  async keepPhoneClipd() {
    const adb = this.hub && this.hub.adapter('adb');
    if (!adb || !adb.serialFor) return;
    const now = Date.now();
    for (const d of this.hub.devices || []) {
      if (d.self || !d.adb) continue;
      const s = adb.serialFor(d.id);
      if (!s) continue;
      if (now - (this.phoneClipAt[d.id] || 0) < 120000 || this.phoneClipBusy[d.id]) continue;
      this.phoneClipAt[d.id] = now;
      this.phoneClipBusy[d.id] = true;
      try {
        const r = await phoneClipd.ensureDevice(adb, s);
        this.phoneClip[d.id] = Object.assign({ at: now, serial: s }, r);
        if (phoneClipd.checkClipPerms) {
          this.phonePerms[d.id] = Object.assign({ at: now, serial: s }, await phoneClipd.checkClipPerms(adb, s).catch(() => ({})));
        }
      } catch (e) {
        this.phoneClip[d.id] = { ok: false, status: 'error', msg: e.message, at: now, serial: s };
      } finally { this.phoneClipBusy[d.id] = false; }
    }
  }

  /** 汇总某台手机/平板的剪贴板共享实时健康状态（电脑→手机 & 手机→电脑） */
  syncStatus(d) {
    const sl = this.hub && this.hub.adapter('starlink');
    const slId = sl && sl.hubMap ? sl.hubMap[d.id] : null;
    const slDev = slId && sl.sl && sl.sl.devices ? sl.sl.devices.get(slId) : null;
    const slOnline = !!(slDev && sl.sl && sl.sl.connected && sl.sl.connected(slDev));
    const slPaired = !!(slDev && slDev.pair === 'paired');
    const supportsClip = !!(slDev && sl.sl && sl.sl.supports && sl.sl.supports(slDev, 'kdeconnect.clipboard'));
    const slPort = sl && sl.sl ? (sl.sl.tcpPort || 0) : 0;
    const portConflict = slPort > 0 && slPort !== 1716;
    const daemon = this.phoneClip[d.id] || null;
    const perms = this.phonePerms[d.id] || null;
    const lastSend = (sl && sl.lastClipSend && slId && sl.lastClipSend[slId]) || null;
    const lastRecv = (sl && sl.lastClipRecv && slId && sl.lastClipRecv[slId]) || null;
    const lastTest = this.lastTest[d.id] || null;

    const issues = [];
    let pcToPhoneOk = true;
    let pcToPhoneReason = '正常';
    if (this.paused) { pcToPhoneOk = false; pcToPhoneReason = '共享剪贴板已暂停'; issues.push(pcToPhoneReason); }
    else if (!this.pc) { pcToPhoneOk = false; pcToPhoneReason = '电脑剪贴板监听未启动'; issues.push(pcToPhoneReason); }
    else if (!this._starlinkHooked) { pcToPhoneOk = false; pcToPhoneReason = '星链剪贴板转发未挂载'; issues.push(pcToPhoneReason); }
    else if (!slDev) { pcToPhoneOk = false; pcToPhoneReason = '群星链接未发现该设备'; issues.push(pcToPhoneReason); }
    else if (!slPaired) { pcToPhoneOk = false; pcToPhoneReason = '群星链接未配对'; issues.push(pcToPhoneReason); }
    else if (!slOnline) { pcToPhoneOk = false; pcToPhoneReason = '星链不在线（手机 App 可能被冻结或断网）'; issues.push(pcToPhoneReason); }
    else if (!supportsClip) { pcToPhoneOk = false; pcToPhoneReason = '对端未声明剪贴板能力'; issues.push(pcToPhoneReason); }
    else if (perms && perms.writeMode && perms.writeMode !== 'unknown' && !perms.writeAllowed) {
      pcToPhoneOk = false; pcToPhoneReason = `手机拒绝后台写剪贴板（WRITE_CLIPBOARD=${perms.writeMode}）`; issues.push(pcToPhoneReason);
    }

    let phoneToPcOk = slPaired && slOnline && supportsClip;
    let phoneToPcReason = phoneToPcOk ? '正常' : pcToPhoneReason;
    if (phoneToPcOk && daemon && !daemon.ok) {
      phoneToPcOk = false;
      phoneToPcReason = '手机剪贴板守护未运行：' + (daemon.msg || daemon.status);
      issues.push(phoneToPcReason);
    }
    if (portConflict) issues.push(`本机星链监听在 TCP ${slPort}（默认 1716 被其它进程占用，重连易错连）`);
    if (perms && perms.legacyDupCount > 0) issues.push(`手机残留 ${perms.legacyDupCount} 个旧版剪贴板守护进程（点「修剪贴板」可清理）`);
    if (lastTest && !lastTest.ok && (!lastSend || lastTest.at >= lastSend.at)) {
      issues.push('最近实测失败：' + (lastTest.error || lastTest.detail));
    }

    const via = slOnline && slDev ? (slDev.via || null) : null;
    const viaLabel = via ? ({ usb: '有线 ADB', wadb: '无线 ADB', lan: '同局域网', tailscale: 'Tailscale 内网穿透' }[via] || via) : null;
    let state = 'ok';
    if (!pcToPhoneOk) state = 'bad';
    else if (!phoneToPcOk || issues.length > 0) state = 'warn';

    let summary = '双向正常' + (viaLabel ? ' · ' + viaLabel : '');
    if (!pcToPhoneOk) summary = '电脑→手机失效：' + pcToPhoneReason;
    else if (!phoneToPcOk) summary = '电脑→手机正常，手机→电脑异常：' + phoneToPcReason;
    else if (issues.length) summary = '可用（有警告）：' + issues[0];

    return {
      state,
      summary,
      pcWatching: !!this.pc,
      paused: !!this.paused,
      hooked: !!this._starlinkHooked,
      starlinkPort: slPort,
      portConflict,
      via,
      viaLabel,
      pcToPhone: { ok: pcToPhoneOk, reason: pcToPhoneReason },
      phoneToPc: { ok: phoneToPcOk, reason: phoneToPcReason },
      daemonOk: daemon ? !!daemon.ok : null,
      writeAllowed: perms ? perms.writeAllowed : null,
      readAllowed: perms ? perms.readAllowed : null,
      legacyDupCount: perms ? (perms.legacyDupCount || 0) : 0,
      issues,
      lastSend,
      lastRecv,
      lastTest
    };
  }

  async probe() {
    const sl = this.hub && this.hub.adapter('starlink');
    if (sl && sl.hookClip) sl.hookClip();
    const res = {};
    const statusMap = {};
    for (const d of this.hub.devices) {
      if (d.self) res[d.id] = { role: 'pc', watching: !!this.pc, paused: this.paused, hooked: !!this._starlinkHooked };
      else if (d.agent) { const a = this.agents.get(d.id); res[d.id] = { role: 'agent', online: !!a, ip: a ? a.ip : null, since: a ? a.since : null }; }
      else {
        const sync = this.syncStatus(d);
        statusMap[d.id] = sync;
        res[d.id] = { role: 'phone', daemon: this.phoneClip[d.id] || null, sync };
      }
    }
    this.keepPhoneClipd().catch(() => {});
    const slPort = sl && sl.sl ? (sl.sl.tcpPort || 0) : 0;
    res._note = {
      paused: this.paused,
      notify: this.notify,
      shotSync: this.shotSync,
      lastShotSync: this.lastShotSync,
      pcWatching: !!this.pc,
      hooked: !!this._starlinkHooked,
      starlinkPort: slPort,
      portConflict: slPort > 0 && slPort !== 1716,
      phones: this.phoneClip,
      status: statusMap,
      last: this.cur ? { from: this.cur.from, at: this.cur.at, len: this.cur.text.length } : null,
      history: this.history.map(h => ({ text: h.text.slice(0, 120), from: h.from, at: h.at }))
    };
    return res;
  }

  actions() {
    return {
      // 把电脑现在的剪贴板发给某台代理设备（平时是自动的，这是手动补一下）
      push: async ({ device }) => {
        if (!this.cur) throw new Error('剪贴板是空的');
        if (!this.send(device, 'clip ' + Buffer.from(this.cur.text, 'utf8').toString('base64'))) throw new Error('这台设备的群星代理没在线');
        return '已发送';
      },
      // 只往某一台代理设备的剪贴板里放一段文字（不动电脑和别的设备的剪贴板）
      sendTo: async ({ device, text }) => {
        if (!text) throw new Error('要发什么');
        if (!this.send(device, 'clip ' + Buffer.from(String(text), 'utf8').toString('base64'))) throw new Error('这台设备的群星代理没在线');
        return '已放进 ' + device + ' 的剪贴板';
      },
      pause: async ({ on }) => { this.paused = !!on; return on ? '共享剪贴板已暂停' : '共享剪贴板已恢复'; },
      notify: async ({ on }) => {
        this.notify = !!on;
        this.saveCfg();
        for (const id of this.agents.keys()) this.send(id, 'clipnotify ' + (this.notify ? '1' : '0'));
        const sl = this.hub && this.hub.adapter('starlink');
        if (sl && sl.pushCfg) sl.pushCfg();
        if (this.hub && this.hub.poll) this.hub.poll().catch(() => {});
        return this.notify ? '已开启剪贴板同步通知' : '已关闭剪贴板同步通知';
      },
      // 手机截图自动进电脑剪贴板开关（共享剪贴板附属功能）
      shotSync: async ({ on }) => {
        this.shotSync = !!on;
        this.saveCfg();
        if (this.shotSync) this.pollPhoneShots().catch(() => {});
        if (this.hub && this.hub.poll) this.hub.poll().catch(() => {});
        return this.shotSync ? `已开启：手机截图将自动放进电脑剪贴板（直接 ${MAC ? '⌘V' : 'Ctrl+V'} 粘贴）` : '已关闭手机截图自动进剪贴板';
      },
      // 手动立刻拉取手机最新一张截图进电脑剪贴板
      pullLatestShot: async ({ device } = {}) => {
        const adb = this.hub.adapter('adb');
        if (!adb || !adb.serialFor) throw new Error('adb 适配器未启用');
        const candidates = device
          ? [this.hub.device(device)].filter(Boolean)
          : (this.hub.devices || []).filter(d => !d.self && d.adb && adb.serialFor(d.id));
        if (!candidates.length) throw new Error('没有已连接 ADB 的手机/平板设备');
        let best = null;
        for (const d of candidates) {
          const s = adb.serialFor(d.id);
          if (!s) continue;
          const shot = await this._probeDeviceLatestShot(adb, s);
          if (shot && (!best || shot.mtime > best.shot.mtime)) best = { d, shot };
        }
        if (!best) throw new Error('未在已连接设备上找到截图文件');
        const res = await this.syncDeviceShot(best.d, { force: true, latestOverride: best.shot });
        if (!res) throw new Error('同步截图失败');
        const kb = Math.max(1, Math.round(res.size / 1024));
        return `已将 ${res.deviceName} 最新截图放入电脑剪贴板（${kb} KB，直接 ${MAC ? '⌘V' : 'Ctrl+V'} 粘贴）`;
      },
      // 从历史里挑一条重新放进剪贴板（会同步到所有设备）
      reuse: async ({ index }) => { const h = this.history[+index]; if (!h) throw new Error('没有这条'); this.cur = null; this.set(h.text, 'hub'); return '已重新放进剪贴板'; },
      // 修复手机/平板的自动剪贴板同步（免 root / root 通用，拔线后也有效）
      fixPhoneClip: async ({ device } = {}) => {
        const adb = this.hub.adapter('adb');
        if (!adb || !adb.serialFor) throw new Error('adb 适配器未启用');
        const list = device ? [this.hub.device(device)].filter(Boolean) : this.hub.devices.filter(d => !d.self && d.adb);
        const out = [];
        for (const d of list) {
          const s = adb.serialFor(d.id);
          if (!s) { out.push(`${d.name}：未连上 ADB`); continue; }
          const r = await phoneClipd.ensureDevice(adb, s, { force: true });
          this.phoneClip[d.id] = Object.assign({ at: Date.now(), serial: s }, r);
          this.phoneClipAt[d.id] = Date.now();
          if (phoneClipd.checkClipPerms) {
            this.phonePerms[d.id] = Object.assign({ at: Date.now(), serial: s }, await phoneClipd.checkClipPerms(adb, s).catch(() => ({})));
          }
          out.push(`${d.name}：${r.msg}`);
        }
        if (!out.length) throw new Error('没有找到带 ADB 的设备');
        this.hub.poll().catch(() => {});
        return out.join('\n');
      },
      // 一键端到端实测电脑 → 手机剪贴板共享（不破坏电脑剪贴板；有 ADB 时直接校验手机 ClipboardService 写入回执与耗时）
      testSync: async ({ device } = {}) => {
        const sl = this.hub.adapter('starlink');
        if (sl && sl.hookClip) sl.hookClip();
        const adb = this.hub.adapter('adb');
        const list = device
          ? [this.hub.device(device)].filter(Boolean)
          : this.hub.devices.filter(d => !d.self && !d.agent);
        if (!list.length) throw new Error('没有找到可测试的手机/平板设备');
        const lines = [];
        for (const d of list) {
          const serial = adb && adb.serialFor ? adb.serialFor(d.id) : null;
          if (serial && phoneClipd.checkDevice) {
            const st = await phoneClipd.checkDevice(adb, serial).catch(() => null);
            if (st) {
              this.phoneClip[d.id] = {
                at: Date.now(), serial, ok: st.installed && st.running,
                status: !st.installed ? 'not_installed' : st.running ? 'running' : 'stopped',
                pid: st.pid,
                msg: !st.installed ? '未安装群星链接' : st.running ? `自动剪贴板守护运行中（pid ${st.pid}）` : '自动剪贴板守护未运行'
              };
            }
            if (phoneClipd.checkClipPerms) {
              this.phonePerms[d.id] = Object.assign({ at: Date.now(), serial }, await phoneClipd.checkClipPerms(adb, serial).catch(() => ({})));
            }
          }
          const pre = this.syncStatus(d);
          if (!pre.pcToPhone.ok) {
            this.lastTest[d.id] = { ok: false, at: Date.now(), ms: 0, verified: false, via: pre.via, viaLabel: pre.viaLabel, error: pre.pcToPhone.reason, detail: pre.summary, issues: pre.issues };
            lines.push(`✗ ${d.name}：${pre.pcToPhone.reason}`);
            continue;
          }
          const liveIssues = pre.issues.filter(x => !x.startsWith('最近实测失败'));
          const token = `群星剪贴板测试 ${new Date().toTimeString().slice(0, 8)}`;
          let res;
          if (serial && phoneClipd.probeWriteLog) {
            const p = await phoneClipd.probeWriteLog(adb, serial, () => sl.sendClipTo(d.id, token), 3500);
            res = {
              ok: !!p.ok,
              at: Date.now(),
              ms: p.ms || 0,
              verified: !!p.written,
              via: pre.via,
              viaLabel: pre.viaLabel,
              error: p.ok ? null : (p.error || '手机未确认写入'),
              detail: p.ok ? `电脑 → 手机实测通过（${p.ms}ms，经 ${pre.viaLabel || '星链'}，手机已写入剪贴板）` : (p.error || '实测失败'),
              issues: liveIssues
            };
          } else {
            const t0 = Date.now();
            const s = sl.sendClipTo(d.id, token);
            const ms = Date.now() - t0;
            res = {
              ok: !!s.ok,
              at: Date.now(),
              ms,
              verified: false,
              via: s.via || pre.via,
              viaLabel: s.viaLabel || pre.viaLabel,
              error: s.ok ? null : (s.error || '发送失败'),
              detail: s.ok ? `已通过星链发出测试内容（${s.viaLabel || '星链'}，未连 ADB 无法校验写入回执，请在手机粘贴确认）` : (s.error || '发送失败'),
              issues: liveIssues
            };
          }
          this.lastTest[d.id] = res;
          const warn = liveIssues.length ? `（注意：${liveIssues.join('；')}）` : '';
          lines.push(`${res.ok ? '✓' : '✗'} ${d.name}：${res.detail}${warn}`);
        }
        this.hub.poll().catch(() => {});
        return lines.join('\n');
      }
    };
  }
}

ClipAdapter.parseLatestShot = parseLatestShot;
module.exports = ClipAdapter;
