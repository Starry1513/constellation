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

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;
const MAX = 1024 * 1024; // 单条最多 1MB 文字

class ClipAdapter extends Adapter {
  constructor() { super('clip', ['clipboard', 'agent']); this.cur = null; this.history = []; this.agents = new Map(); this.paused = false; this.notify = true; }

  async init(hub) {
    this.hub = hub;
    this.file = path.join(hub.root, 'data', 'clip.json');
    try { const c = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (c.notify !== undefined) this.notify = !!c.notify; } catch (e) {}
    if (WIN) this.watchPc();
    else if (MAC) this.watchMac();
  }
  saveCfg() { try { if (this.file) fs.writeFileSync(this.file, JSON.stringify({ notify: this.notify })); } catch (e) {} }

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

  // 新内容进来：记下，再发给除了来源以外的所有地方
  set(text, from) {
    if (typeof text !== 'string' || !text || text.length > MAX) return false;
    if (this.cur && this.cur.text === text) return false;   // 同一段内容（包括自己刚写进去又被读回来的）不重复转发
    this.cur = { text, from, at: Date.now(), id: Date.now() };
    this.history.unshift({ text, from, at: this.cur.at });
    this.history.length = Math.min(this.history.length, 20);
    if (this.paused) return true;
    if (from !== 'pc') {
      this.setPc(text).catch(() => {});
      if (this.notify && this.hub) {
        const sl = this.hub.adapter('starlink');
        const dev = this.hub.device && this.hub.device(from);
        const label = (dev && dev.name) || (from === 'hub' ? '群星历史' : from);
        if (sl && sl.toast) sl.toast('剪贴板 ← ' + label, text.slice(0, 120));
      }
    }
    for (const [id, a] of this.agents) if (id !== from) this.send(id, 'clip ' + Buffer.from(text, 'utf8').toString('base64'));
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

  async probe() {
    const res = {};
    for (const d of this.hub.devices) {
      if (d.self) res[d.id] = { role: 'pc', watching: !!this.pc, paused: this.paused };
      else if (d.agent) { const a = this.agents.get(d.id); res[d.id] = { role: 'agent', online: !!a, ip: a ? a.ip : null, since: a ? a.since : null }; }
    }
    res._note = { paused: this.paused, notify: this.notify, last: this.cur ? { from: this.cur.from, at: this.cur.at, len: this.cur.text.length } : null, history: this.history.map(h => ({ text: h.text.slice(0, 120), from: h.from, at: h.at })) };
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
      // 从历史里挑一条重新放进剪贴板（会同步到所有设备）
      reuse: async ({ index }) => { const h = this.history[+index]; if (!h) throw new Error('没有这条'); this.cur = null; this.set(h.text, 'hub'); return '已重新放进剪贴板'; }
    };
  }
}

module.exports = ClipAdapter;
