// 能力：starlink（群星链接 · 电脑端）。自写的 KDE Connect 兼容内核（lib/starlink/），让电脑自己也是一颗"星"：
//   · 和手机/平板上的「群星链接」App（com.starry.link）、以及任何 KDE Connect 设备配对互通
//   · Ping、剪贴板（接到中台 clip：手机复制 → 电脑剪贴板；电脑复制 → 已配对的星）、收文件（存 下载\群星）、找电脑（响铃）、电量
//   · 群星聊天区（starry.chat + ack）：电脑存完整记录 data/starlink/chat.jsonl，并按天加密同步到 Koofr「群星/聊天」
//     （AES-256-GCM，密钥由 config.beacon.secret 推出来，Koofr 上只有密文；凭据复用 adb/usage/cloud.json）
//   · 星链页（主界面「星链」标签）：每台设备的通道灯、配对、Ping、响铃、聊天
// 电脑上的 KDE Connect 可以同时开着（它占 1716，我们用 1717+）；手机上会看到两个电脑：「MSI」(KDE) 和「群星·MSI」。
const Adapter = require('../../lib/adapter');
const { loadOrCreate, saveName } = require('../../lib/starlink/cert');
const { StarLink, packet, PRESENCE, localAddrs } = require('../../lib/starlink/core');
const { spawn } = require('child_process');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const HUBCFG = 'starry.hubcfg', REPORT_REQ = 'starry.report.request', REPORT = 'starry.report';
const USAGE_REQ = 'starry.usage.request', USAGE = 'starry.usage';
const CTL_REQ = 'starry.ctl.request', CTL = 'starry.ctl';   // 星链控制：让手机读屏幕 / 点 / 输入（手机上的无障碍服务执行）   // 手机自己存的使用记录（电脑没开那几天也能补）
const CHAT = 'starry.chat', ACK = 'starry.ack', SHARE = 'kdeconnect.share.request', FIND = 'kdeconnect.findmyphone.request', BATTERY = 'kdeconnect.battery';
// 通知同步（手机通知显示在电脑上，能回复 / 划掉）+ 电脑命令（手机上点一下让电脑执行）：都是 KDE Connect 的标准包
const NOTIF = 'kdeconnect.notification', NREPLY = 'kdeconnect.notification.reply', NREQ = 'kdeconnect.notification.request',
  RUNCMD = 'kdeconnect.runcommand', RUNREQ = 'kdeconnect.runcommand.request';
const CAPS = ['kdeconnect.ping', 'kdeconnect.clipboard', SHARE, FIND, BATTERY, CHAT, ACK, PRESENCE, NOTIF, NREPLY, NREQ, RUNCMD, RUNREQ];
// 默认的电脑命令（「星链」页里能改）。command 以 starry: 开头的是群星内置动作，其它的交给 cmd.exe 执行
const DEFAULT_CMDS = [
  { key: 'lock', name: '锁屏', command: 'rundll32.exe user32.dll,LockWorkStation' },
  { key: 'mirror', name: '投屏这台手机', command: 'starry:mirror' },
  { key: 'panel', name: '打开群星面板', command: 'starry:panel' },
  { key: 'mute', name: '电脑静音 / 取消', command: 'starry:mute' },
  { key: 'sleep', name: '电脑睡眠', command: 'rundll32.exe powrprof.dll,SetSuspendState 0,1,0' }
];
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const mac = MAC ? require('../../lib/mac') : null;
// Mac 版的默认命令：其它命令交给 /bin/sh 执行
if (MAC) DEFAULT_CMDS.splice(0, DEFAULT_CMDS.length,
  { key: 'lock', name: 'Mac 锁屏', command: 'pmset displaysleepnow' },
  { key: 'mirror', name: '投屏这台手机', command: 'starry:mirror' },
  { key: 'panel', name: '打开群星面板', command: 'starry:panel' },
  { key: 'mute', name: 'Mac 静音 / 取消', command: 'starry:mute' },
  { key: 'shot', name: 'Mac 截图到下载', command: 'mkdir -p ~/Downloads/群星 && screencapture -x ~/Downloads/群星/Mac截图-$(date +%Y%m%d-%H%M%S).png' },
  { key: 'awake', name: 'Mac 保持唤醒 1 小时', command: 'caffeinate -d -t 3600' },
  { key: 'sleep', name: 'Mac 睡眠', command: 'pmset sleepnow' });
const preview = s => { s = String(s).replace(/\s+/g, ' '); return s.length > 30 ? s.slice(0, 30) + '…' : s; };

class StarlinkAdapter extends Adapter {
  constructor() { super('starlink', ['link', 'chat']); this.logs = []; this.chat = []; this.battery = {}; this.requests = {}; this.cfgSent = {}; this.reports = {}; this.waiting = {}; this.koofr = { ok: null, msg: '未同步' }; this.notifs = {}; this.wasOnline = {}; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'data', 'starlink');
    fs.mkdirSync(this.dir, { recursive: true });
    this.cmdFile = path.join(this.dir, 'commands.json');
    try { this.cmds = JSON.parse(fs.readFileSync(this.cmdFile, 'utf8')); } catch (e) { this.cmds = DEFAULT_CMDS.slice(); }
    const cfg = hub.cfg.starlink || {};
    const name = cfg.name || ('群星·' + os.hostname().toUpperCase());
    this.me = loadOrCreate(path.join(this.dir, 'id'), name, cfg.type || 'laptop');
    if (this.me.name !== name) { this.me.name = name; saveName(this.me); }
    this.sl = new StarLink({ identity: this.me, trustDir: path.join(this.dir, 'trusted'), incoming: CAPS, outgoing: CAPS });
    this.staticUnicast = new Set(cfg.unicast || []);
    for (const h of this.staticUnicast) this.sl.unicast.add(h);
    this._gwAt = 0; this._gws = [];
    this.sl.on('log', m => this.log(m));
    this.sl.on('changed', () => this.push());
    this.sl.on('pairRequest', (d, key, body) => {
      // 自家设备（Mac 上的群星链接等）带着群星口令来配对 → 直接同意，不用去面板点
      const secret = String(((this.hub.cfg || {}).beacon || {}).secret || '');
      if (secret && body && body.starryKey && String(body.starryKey) === secret) { try { this.sl.acceptPair(d.id); this.log(d.name + ' 带口令配对，已自动同意'); return; } catch (e) {} }
      this.requests[d.id] = key; this.toast('群星链接 · 配对请求', d.name + ' 想配对，验证码 ' + key + '（在群星「星链」里确认）'); this.push(); });
    this.sl.on('paired', d => this.onPaired(d));
    this.sl.on('packet', (d, p) => this.onPacket(d, p).catch(e => this.log('处理 ' + p.type + ' 出错：' + e.message)));
    this.loadChat();
    this.hookClip();
    try { await this.sl.start(); this.log('我是 ' + this.me.name + '（' + this.me.deviceId + '），TCP ' + this.sl.tcpPort); }
    catch (e) { this.log('启动失败：' + e.message); }
    this.koofrInit().catch(e => { this.koofr = { ok: false, msg: e.message }; });
    process.on('exit', () => { try { this.sl.stop(); } catch (e) {} });
  }

  log(m) {
    this.logs.push(new Date().toTimeString().slice(0, 8) + '  ' + m);
    if (this.logs.length > 80) this.logs.shift();
    this.push();
  }
  push() {
    if (this.pushT) return;
    this.pushT = setTimeout(() => {
      this.pushT = null;
      if (this.hub.state && this.hub.state.adapters) {
        this.hub.state.adapters.starlink = Object.assign({}, this.hub.state.adapters.starlink || {}, { note: this.note() });
        this.hub.broadcast();
      }
    }, 300);
  }

  // ---------- 剪贴板：接到中台 clip ----------
  hookClip() {
    const clip = this.hub.adapter('clip');
    if (!clip || clip._starlinkHooked) return;
    clip._starlinkHooked = true;
    const orig = clip.set.bind(clip);
    clip.set = (text, from, opts) => {
      const ok = orig(text, from);
      if (ok && !clip.paused && !(opts && opts.noRelay)) {
        const skipId = opts && opts.skipStarlinkId ? opts.skipStarlinkId : null;
        this.sendClip(text, skipId);
      }
      return ok;
    };
  }
  sendClip(text, skipId = null) {
    let n = 0;
    const names = [];
    for (const d of this.sl.devices.values()) {
      if (skipId && d.id === skipId) continue;
      if (d.pair === 'paired' && this.sl.connected(d) && this.sl.supports(d, 'kdeconnect.clipboard') && this.sl.send(d, packet('kdeconnect.clipboard', { content: text }))) {
        n++;
        names.push(d.name);
      }
    }
    if (n) this.log('剪贴板 → ' + n + ' 台（' + names.join('、') + '）：' + preview(text));
  }

  // ---------- 收包 ----------
  async onPacket(d, p) {
    const b = p.body || {};
    if (p.type === CTL) {
      const w = this.waiting['c' + (p.body || {}).rid]; if (w) { delete this.waiting['c' + p.body.rid]; w(p.body); }
      return;
    }
    if (p.type === USAGE) {
      const w = this.waiting['u' + (p.body || {}).rid]; if (w) { delete this.waiting['u' + p.body.rid]; w(p.body); }
      return;
    }
    if (p.type === REPORT) {      // 手机回的本机信息（设备详情用）
      this.reports[d.id] = { ts: Date.now(), sections: b.sections || [], error: b.error || null };
      this.log('收到 ' + d.name + ' 的本机信息（' + (b.sections || []).length + ' 段' + (b.error ? '，出错：' + b.error : '') + '）');
      const w = this.waiting[b.rid]; if (w) { delete this.waiting[b.rid]; w(this.reports[d.id]); }
      return;
    }
    if (p.type === 'kdeconnect.ping') {
      this.toast(d.name, b.message || 'Ping！');
      this.log('收到 ' + d.name + ' 的 Ping：' + (b.message || ''));
    } else if (p.type === 'kdeconnect.clipboard') {
      if (!b.content) return;
      const clip = this.hub.adapter('clip');
      this.log('剪贴板 ← ' + d.name + '：' + preview(b.content));
      if (clip) {
        const from = this.hubIdOf(d.id) || d.name || 'starlink';
        clip.set(b.content, from, { skipStarlinkId: d.id });
      } else {
        this.sendClip(b.content, d.id);
      }
    } else if (p.type === SHARE) {
      if (p.payloadSize >= 0) return this.receiveFile(d, p);
      if (b.text) {
        const clip = this.hub.adapter('clip');
        if (clip) clip.set(b.text, this.hubIdOf(d.id) || d.name || 'starlink', { noRelay: true });
        this.toast(d.name + ' 发来文字（已复制）', b.text);
        this.log('文字 ← ' + d.name + '：' + preview(b.text));
      } else if (b.url) {
        this.toast(d.name + ' 发来链接', b.url, b.url);
        this.log('链接 ← ' + d.name + '：' + b.url);
      }
    } else if (p.type === FIND) {
      this.log(d.name + ' 在找这台电脑，响铃');
      this.ring(d.name);
    } else if (p.type === BATTERY) {
      if (b.currentCharge >= 0) this.battery[d.id] = { level: +b.currentCharge, charging: !!b.isCharging, at: Date.now() };
      this.push();
    } else if (p.type === CHAT) {
      this.sl.send(d, packet(ACK, { id: b.msgId }));
      if (this.addIncoming(b.msgId, d.id, b.fromName || d.name, b.text || '', +b.ts || Date.now())) {
        this.toast('群星聊天 · ' + (b.fromName || d.name), b.text || '');
        // 转发给其它在线的群星设备（它们没直接收到时）
        for (const o of this.sl.devices.values())
          if (o.id !== d.id && o.pair === 'paired' && this.sl.connected(o) && this.sl.supports(o, CHAT)) this.sl.send(o, packet(CHAT, b));
      }
    } else if (p.type === NOTIF) {
      this.onNotif(d, b);
    } else if (p.type === RUNREQ) {
      if (b.requestCommandList) this.sendCmds(d);
      if (b.key) this.runCmd(d, String(b.key));
    } else if (p.type === RUNCMD || p.type === NREQ) {
      // 手机自己的命令列表 / 手机要电脑的通知：电脑这边没有，忽略
    } else if (p.type === ACK) {
      this.acked(b.id, d.id);
    } else {
      this.log('收到 ' + d.name + ' 的 ' + p.type);
    }
  }

  // ---------- 通知同步 ----------
  onNotif(d, b) {
    const m = this.notifs[d.id] = this.notifs[d.id] || new Map();
    const id = String(b.id || '');
    if (!id) return;
    if (b.isCancel) { if (m.delete(id)) this.push(); return; }
    const isNew = !m.has(id), t = +b.time || Date.now();
    m.set(id, { id, app: String(b.appName || ''), pkg: String(b.package || ''), title: String(b.title || ''), text: String(b.text || b.ticker || ''),
      time: t, rid: b.requestReplyId || null, clearable: b.isClearable !== false, sl: d.id, dev: d.name });
    while (m.size > 150) m.delete(m.keys().next().value);
    // 新来的、两分钟内的才弹电脑通知（刚连上时一次性发来的一堆旧通知不弹）
    if (isNew && Date.now() - t < 120e3 && !b.silent) this.toast(d.name + ' · ' + (b.appName || ''), (b.title ? b.title + '：' : '') + (b.text || ''));
    this.push();
  }
  notifList() {
    const all = [];
    for (const m of Object.values(this.notifs)) for (const n of m.values()) all.push(n);
    return all.sort((a, b) => b.time - a.time).slice(0, 80);
  }

  // ---------- 电脑命令 ----------
  saveCmds() { try { fs.writeFileSync(this.cmdFile, JSON.stringify(this.cmds, null, 1)); } catch (e) {} }
  sendCmds(d) {
    if (d.pair !== 'paired' || !this.sl.connected(d) || !this.sl.supports(d, RUNCMD)) return;
    const list = {};
    for (const c of this.cmds) list[c.key] = { name: c.name, command: c.command };
    this.sl.send(d, packet(RUNCMD, { commandList: JSON.stringify(list), canAddCommand: false }));
  }
  sendCmdsAll() { for (const d of this.sl.devices.values()) try { this.sendCmds(d); } catch (e) {} }
  hubIdOf(slId) { for (const [hid, sid] of Object.entries(this.hubMap || {})) if (sid === slId) return hid; return null; }
  async runCmd(d, key) {
    const c = this.cmds.find(x => x.key === key);
    if (!c) return this.log(d.name + ' 要执行的命令「' + key + '」不在列表里');
    this.log(d.name + ' → 执行「' + c.name + '」');
    try {
      const cmd = String(c.command || '');
      if (cmd === 'starry:mirror') {
        const hid = this.hubIdOf(d.id);
        if (!hid) throw new Error('群星里对不上这台设备，没法投屏');
        return this.log(await this.hub.action('adb', 'mirror', { device: hid }));
      }
      if (cmd === 'starry:panel') { fs.writeFileSync(path.join(this.hub.root, 'data', 'panel.cmd'), 'show'); return; }
      if (cmd === 'starry:mute' && MAC) { mac.muteToggle(); return; }
      if (MAC) { mac.shell(cmd, e => this.log('执行出错：' + e.message)); return; }
      if (cmd === 'starry:mute') { if (WIN) spawn('powershell.exe', ['-NoProfile', '-Command', '(New-Object -ComObject WScript.Shell).SendKeys([char]173)'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); return; }
      if (!WIN) throw new Error('只在 Windows 上执行');
      spawn('cmd.exe', ['/d', '/s', '/c', cmd], { windowsHide: true, stdio: 'ignore', detached: true }).on('error', e => this.log('执行出错：' + e.message)).unref();
    } catch (e) { this.log('「' + c.name + '」没执行成功：' + e.message); }
  }

  // 刚连上的设备：要一次它通知栏里现有的通知，把电脑命令列表发过去
  onlineSync() {
    for (const d of this.sl.devices.values()) {
      const on = d.pair === 'paired' && this.sl.connected(d);
      if (on && !this.wasOnline[d.id]) {
        if (this.sl.supports(d, NREQ)) this.sl.send(d, packet(NREQ, { request: true }));
        this.sendCmds(d);
      }
      if (!on && this.wasOnline[d.id] && this.notifs[d.id]) { delete this.notifs[d.id]; this.push(); }   // 掉线了：它的通知先收起来，连上再要
      this.wasOnline[d.id] = on;
    }
  }

  // 已配对的群星设备 → 发「群星面板地址 + 口令 + 它在中台里的 id」（starry.hubcfg），手机上的群星面板就不用手填口令
  hubCfg(d) {
    if (!this.sl.supports(d, HUBCFG) || !this.sl.connected(d) || d.pair !== 'paired') return;
    const cfg = this.hub.cfg || {}, port = (cfg.http && cfg.http.port) || 8787, key = (cfg.beacon || {}).secret;
    if (!key) return;
    const self = this.hub.devices.find(x => x.self);
    const ts = self && this.hub.get(self.id, 'tailscale', 'ip');
    let lan = []; try { lan = require('../../lib/probe').lanNets().map(n => n.address).filter(ip => /^(192\.168\.|10\.)/.test(ip)); } catch (e) { }   // 172.x 多半是 WSL / Hyper-V 虚拟网卡，手机连不到
    const hubs = [...lan, ts].filter(Boolean).map(ip => ip + ':' + port).join(',');
    const hid = Object.keys(this.hubMap || {}).find(k => this.hubMap[k] === d.id) || '';
    const clip = this.hub.adapter('clip');
    const clipNotify = !clip || clip.notify !== false;
    const sig = hubs + '|' + hid + '|' + (clipNotify ? 1 : 0);
    if (this.cfgSent[d.id] === sig) return;
    if (this.sl.send(d, packet(HUBCFG, { hubs, key, id: hid, clipNotify }))) { this.cfgSent[d.id] = sig; this.log('把群星面板地址发给了 ' + d.name + (hid ? '（中台里是 ' + hid + '）' : '')); }
  }
  pushCfg() { for (const d of this.sl.devices.values()) try { this.hubCfg(d); } catch (e) {} }

  /** 设备详情：没有 adb 的手机，经群星链接要一份本机信息（手机上的 Report.java 收集，不用 adb / root）。
   *  返回 { ts, sections, cached }；手机不在线就给上次的；从来没收到过就 null */
  async report(hubId, timeoutMs = 9000) {
    const d = this.sl.devices.get((this.hubMap || {})[hubId]);
    if (!d) return null;
    const last = this.reports[d.id] ? Object.assign({ cached: true }, this.reports[d.id]) : null;
    if (d.pair !== 'paired' || !this.sl.connected(d) || !this.sl.supports(d, REPORT_REQ)) return last;
    const rid = Math.random().toString(36).slice(2);
    const got = new Promise(res => { this.waiting[rid] = res; setTimeout(() => { if (this.waiting[rid]) { delete this.waiting[rid]; res(null); } }, timeoutMs); });
    if (!this.sl.send(d, packet(REPORT_REQ, { rid }))) { delete this.waiting[rid]; return last; }
    return (await got) || last;
  }

  /** 经星链要手机从 since 起的使用事件（不用 adb）。返回 { events:[[t,type,pkg,cls]], until, more } / { error } ；不在线或不支持 → null */
  async usage(hubId, since, timeoutMs = 30000) {
    const d = this.sl.devices.get((this.hubMap || {})[hubId]);
    if (!d || d.pair !== 'paired' || !this.sl.connected(d) || !this.sl.supports(d, USAGE_REQ)) return null;
    const rid = Math.random().toString(36).slice(2), k = 'u' + rid;
    const got = new Promise(res => { this.waiting[k] = res; setTimeout(() => { if (this.waiting[k]) { delete this.waiting[k]; res(null); } }, timeoutMs); });
    if (!this.sl.send(d, packet(USAGE_REQ, { rid, since }))) { delete this.waiting[k]; return null; }
    return got;
  }

  /** 星链控制：能走星链吗（已配对、在线、手机支持） */
  linkOnline(hubId) { const d = this.sl.devices.get((this.hubMap || {})[hubId]); return !!(d && d.pair === 'paired' && this.sl.connected(d)); }
  ctlReady(hubId) { const d = this.sl.devices.get((this.hubMap || {})[hubId]); return !!(d && d.pair === 'paired' && this.sl.connected(d) && this.sl.supports(d, CTL_REQ)); }
  /** 经星链让手机做一个控制操作 → { ok, result } / { ok:false, error }；走不通返回 null */
  async ctl(hubId, op, args, timeoutMs = 15000) {
    const d = this.sl.devices.get((this.hubMap || {})[hubId]);
    if (!this.ctlReady(hubId)) return null;
    const rid = Math.random().toString(36).slice(2), k = 'c' + rid;
    const got = new Promise(res => { this.waiting[k] = res; setTimeout(() => { if (this.waiting[k]) { delete this.waiting[k]; res(null); } }, timeoutMs); });
    if (!this.sl.send(d, packet(CTL_REQ, { rid, op, args: args || {} }))) { delete this.waiting[k]; return null; }
    return got;
  }

  onPaired(d) {
    delete this.requests[d.id];
    this.cfgSent[d.id] = null; this.hubCfg(d);
    if (this.sl.supports(d, REPORT_REQ)) this.sl.send(d, packet(REPORT_REQ, { rid: 'connect' }));   // 连上就先要一份，手机离线时面板也有得看
    for (const m of this.chat) if (m.out && m.pending.includes(d.id)) {
      if (!this.sl.supports(d, CHAT)) { this.acked(m.id, d.id); continue; }
      this.sl.send(d, packet(CHAT, { msgId: m.id, text: m.text, ts: m.ts, fromName: m.fromName }));
    }
    this.push();
  }

  async receiveFile(d, p) {
    const dir = path.join(os.homedir(), 'Downloads', '群星');
    fs.mkdirSync(dir, { recursive: true });
    let name = String(p.body.filename || 'file').replace(/[\\/:*?"<>|]/g, '_');
    let f = path.join(dir, name);
    for (let k = 1; fs.existsSync(f); k++) f = path.join(dir, name.replace(/(\.[^.]*)?$/, ` (${k})$1`));
    this.log('开始接收 ' + name + ' ← ' + d.name);
    const t0 = Date.now();
    try {
      const n = await this.sl.receivePayload(d, p, fs.createWriteStream(f));
      const s = Math.max(1, Date.now() - t0) / 1000;
      this.log('收到 ' + path.basename(f) + '（' + (n / 1048576).toFixed(1) + ' MB，' + (n / 1048576 / s).toFixed(1) + ' MB/s）→ 下载' + path.sep + '群星');
      this.toast('收到 ' + path.basename(f), '来自 ' + d.name + ' · 在 下载' + path.sep + '群星', 'file://' + (MAC ? '' : '/') + f.replace(/\\/g, '/'));
    } catch (e) {
      this.log('接收 ' + name + ' 失败：' + e.message);
      try { fs.unlinkSync(f); } catch (x) {}
    }
  }

  // ---------- 找电脑：响 30 秒 ----------
  ring(from) {
    this.toast('✨ ' + from + ' 在找这台电脑', '响铃 30 秒');
    if (MAC) return mac.ring(30);
    if (!WIN) return;
    const ps = "$p=New-Object System.Media.SoundPlayer 'C:\\Windows\\Media\\Alarm01.wav';$p.PlayLooping();Start-Sleep 30;$p.Stop()";
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    c.on('error', () => {});
  }

  toast(title, body, url) {
    if (MAC) return mac.notify(title, body, url);
    if (!WIN) return;
    const xe = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    const launch = url ? ` launch="${xe(url)}" activationType="protocol"` : '';
    const xml = `<toast${launch}><visual><binding template="ToastGeneric"><text>${xe(title)}</text><text>${xe(String(body).slice(0, 300))}</text></binding></visual></toast>`;
    const ps = "$x=New-Object Windows.Data.Xml.Dom.XmlDocument;[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime];" +
      "$x.LoadXml($env:STARRY_TOAST);$t=[Windows.UI.Notifications.ToastNotification]::new($x);" +
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($t)";
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, env: Object.assign({}, process.env, { STARRY_TOAST: xml }) });
    c.on('error', () => {});
  }

  // ---------- 聊天 ----------
  chatFile() { return path.join(this.dir, 'chat.jsonl'); }
  loadChat() {
    this.chat = [];
    let txt = ''; try { txt = fs.readFileSync(this.chatFile(), 'utf8'); } catch (e) {}
    for (const line of txt.split('\n')) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (o.k === 'ack') { const m = this.chat.find(x => x.id === o.id); if (m) m.pending = m.pending.filter(x => x !== o.dev); continue; }
        if (!this.chat.find(x => x.id === o.id)) this.chat.push(Object.assign({ pending: [] }, o));
      } catch (e) {}
    }
    this.chat.sort((a, b) => a.ts - b.ts);
  }
  appendChat(o) { try { fs.appendFileSync(this.chatFile(), JSON.stringify(o) + '\n'); } catch (e) {} this.koofrSoon(); this.push(); }
  addIncoming(id, fromId, fromName, text, ts) {
    if (!id || this.chat.find(x => x.id === id)) return null;
    const m = { id, fromId, fromName, text, ts, out: false, pending: [] };
    this.chat.push(m); this.chat.sort((a, b) => a.ts - b.ts);
    this.appendChat(m);
    return m;
  }
  acked(id, dev) {
    const m = this.chat.find(x => x.id === id);
    if (!m || !m.pending.includes(dev)) return;
    m.pending = m.pending.filter(x => x !== dev);
    try { fs.appendFileSync(this.chatFile(), JSON.stringify({ k: 'ack', id, dev }) + '\n'); } catch (e) {}
    this.push();
  }
  sendChat(text) {
    text = String(text || '').trim();
    if (!text) throw new Error('消息是空的');
    const to = [...this.sl.devices.values()].filter(d => d.pair === 'paired' && (!this.sl.connected(d) || this.sl.supports(d, CHAT))).map(d => d.id);
    const m = { id: crypto.randomUUID().replace(/-/g, ''), fromId: this.me.deviceId, fromName: this.me.name, text, ts: Date.now(), out: true, pending: to };
    this.chat.push(m);
    this.appendChat(m);
    let n = 0;
    for (const d of this.sl.devices.values())
      if (d.pair === 'paired' && this.sl.connected(d) && this.sl.supports(d, CHAT) && this.sl.send(d, packet(CHAT, { msgId: m.id, text, ts: m.ts, fromName: m.fromName }))) n++;
    return '已发给 ' + n + ' 台在线设备' + (to.length > n ? '，其余上线后补发' : '');
  }

  // ---------- Koofr 同步（按天加密） ----------
  koofrCfg() {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(path.dirname(this.hub.root), 'adb', 'usage', 'cloud.json'), 'utf8').replace(/^\uFEFF/, ''));
      if (!c.url || !c.user || !c.pass) return null;
      // 托盘存的是 DPAPI 加密串（ConvertFrom-SecureString），同一个 Windows 用户才能解开；解一次缓存在内存里
      if (c.pass.length > 100 && /^[0-9a-f]+$/i.test(c.pass)) {
        if (this._passEnc !== c.pass) {
          this._passEnc = c.pass; this._pass = '';
          if (WIN) {
            const ps = "$s=ConvertTo-SecureString $env:STARRY_P;$b=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s);" +
              "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($b))";
            const r = require('child_process').spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
              { windowsHide: true, encoding: 'utf8', timeout: 20000, env: Object.assign({}, process.env, { STARRY_P: c.pass }) });
            this._pass = r.status === 0 ? String(r.stdout || '') : '';
          }
        }
        if (!this._pass) return null;
        return Object.assign({}, c, { pass: this._pass });
      }
      return c;
    } catch (e) { return null; }
  }
  chatKey() {
    const secret = (this.hub.cfg.beacon || {}).secret;
    if (!secret) throw new Error('config.beacon.secret 没设，没法加密');
    return crypto.scryptSync(String(secret), 'starry-chat-v1', 32);
  }
  dav(method, rel, body) {
    const c = this.koofrCfg();
    if (!c) return Promise.reject(new Error('没找到 Koofr 凭据（adb/usage/cloud.json）'));
    const base = c.url.endsWith('/') ? c.url : c.url + '/';
    const u = new URL(base + rel.split('/').map(encodeURIComponent).join('/'));
    return new Promise((resolve, reject) => {
      const req = https.request(u, { method, auth: c.user + ':' + c.pass, timeout: 30000,
        headers: body ? { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length } : {} }, res => {
        const chunks = []; res.on('data', d => chunks.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject); req.on('timeout', () => req.destroy(new Error('Koofr 超时')));
      if (body) req.write(body);
      req.end();
    });
  }
  async koofrInit() {
    if (!this.koofrCfg()) { this.koofr = { ok: false, msg: '没配置 Koofr' }; return; }
    for (const dir of ['群星', '群星/聊天']) { const r = await this.dav('MKCOL', dir); if (![201, 405, 301].includes(r.status) && r.status >= 400) throw new Error('MKCOL ' + dir + ' ' + r.status); }
    // 拉最近 30 天，补回本机没有的消息（换电脑 / 本地记录丢了也能找回）
    const key = this.chatKey();
    let added = 0;
    for (let k = 0; k < 30; k++) {
      const day = new Date(Date.now() - k * 86400000).toISOString().slice(0, 10);
      const r = await this.dav('GET', '群星/聊天/' + day.slice(0, 7) + '/' + day + '.jsonl.enc');
      if (r.status !== 200) continue;
      try {
        const txt = this.decrypt(r.body, key);
        for (const line of txt.split('\n')) {
          if (!line.trim()) continue;
          const o = JSON.parse(line);
          if (!this.chat.find(x => x.id === o.id)) { const m = Object.assign({ pending: [] }, o, { out: o.fromId === this.me.deviceId }); m.pending = []; this.chat.push(m); try { fs.appendFileSync(this.chatFile(), JSON.stringify(m) + '\n'); } catch (e) {} added++; }
        }
      } catch (e) { this.log('Koofr 上 ' + day + ' 的聊天解不开：' + e.message); }
    }
    this.chat.sort((a, b) => a.ts - b.ts);
    this.koofr = { ok: true, msg: '已连接' + (added ? '，从云端补回 ' + added + ' 条' : ''), at: Date.now() };
    this.push();
  }
  encrypt(text, key) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([Buffer.from('SC1'), iv, enc, c.getAuthTag()]);
  }
  decrypt(buf, key) {
    if (buf.slice(0, 3).toString() !== 'SC1') throw new Error('格式不对');
    const iv = buf.slice(3, 15), tag = buf.slice(buf.length - 16), enc = buf.slice(15, buf.length - 16);
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  }
  koofrSoon() {
    clearTimeout(this.koofrT);
    this.koofrT = setTimeout(() => this.koofrSync().catch(e => { this.koofr = { ok: false, msg: '同步失败：' + e.message, at: Date.now() }; this.push(); }), 8000);
  }
  async koofrSync() {
    if (!this.koofrCfg()) return;
    const key = this.chatKey();
    const byDay = {};
    for (const m of this.chat) { const day = new Date(m.ts).toISOString().slice(0, 10); (byDay[day] = byDay[day] || []).push(m); }
    const days = Object.keys(byDay).sort().slice(-2);   // 只重传最近两天（之前的不会再变）
    for (const day of days) {
      await this.dav('MKCOL', '群星/聊天/' + day.slice(0, 7));
      const txt = byDay[day].map(m => JSON.stringify({ id: m.id, fromId: m.fromId, fromName: m.fromName, text: m.text, ts: m.ts })).join('\n') + '\n';
      const r = await this.dav('PUT', '群星/聊天/' + day.slice(0, 7) + '/' + day + '.jsonl.enc', this.encrypt(txt, key));
      if (r.status >= 300) throw new Error('PUT ' + r.status);
    }
    this.koofr = { ok: true, msg: '已同步', at: Date.now() };
    this.push();
  }

  // ---------- 给界面 ----------
  note() {
    const mine = new Set(localAddrs());   // 电脑自己的 KDE Connect（从本机 IP 连进来、没配对）不显示
    const devs = [...this.sl.devices.values()].filter(d => !(mine.has(d.address) && d.pair === 'none')).map(d => ({ id: d.id, name: d.name, type: d.type, address: d.address, v: d.protocolVersion,
      online: this.sl.connected(d), pair: d.pair, starry: d.incoming.includes(PRESENCE), canRing: d.incoming.includes(FIND),
      key: d.pair === 'peer' || d.pair === 'us' ? this.sl.verifyKey(d) : '', battery: this.battery[d.id] || null }));
    return { me: { id: this.me.deviceId, name: this.me.name, port: this.sl.tcpPort }, devices: devs,
      chat: this.chat.slice(-60).map(m => ({ id: m.id, from: m.fromName, text: m.text, ts: m.ts, out: m.out, pending: m.pending.length })),
      koofr: this.koofr, log: this.logs.slice(-20), notifs: this.notifList(), commands: this.cmds };
  }

  /** 异步探测当前局域网默认网关（手机作为热点发起方时，网关就是手机本机 IP） */
  refreshGateways() {
    if (!WIN || Date.now() - (this._gwAt || 0) < 30000) return;
    this._gwAt = Date.now();
    require('child_process').execFile('route', ['print', '0.0.0.0'], { windowsHide: true, timeout: 4000 }, (err, out) => {
      if (err || !out) return;
      const gws = [];
      for (const line of String(out).split(/\r?\n/)) {
        const m = line.match(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+\d+\.\d+\.\d+\.\d+/);
        if (m && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(m[1]) && !gws.includes(m[1])) gws.push(m[1]);
      }
      this._gws = gws;
      let added = false;
      for (const g of gws) { if (!this.sl.unicast.has(g)) { this.sl.unicast.add(g); added = true; } }
      if (added) this.sl.announce(false);
    });
  }

  /** 每台中台设备上挂一份：按 IP 对上群星链接里的设备（概览页的 Ping/响铃/文字/剪贴板/文件 按钮靠这个走群星链接） */
  async probe() {
    this.refreshGateways();
    const uni = new Set(this.staticUnicast || []);
    for (const g of this._gws || []) uni.add(g);
    const res = { _note: this.note() };
    this.hubMap = {};
    for (const hd of this.hub.devices) {
      const rh = this.hub.get(hd.id, 'reach', 'host');
      if (rh) uni.add(rh);
      const ips = [rh, this.hub.get(hd.id, 'tailscale', 'ip'), this.hub.get(hd.id, 'kde', 'ip')].filter(Boolean);
      const addrsOf = d => [d.address, ...(((d.pair === 'paired' && this.sl.trust.get(d.id)) || {}).addrs || [])].filter(Boolean);
      const m = [...this.sl.devices.values()].filter(d => (d.incoming.includes(PRESENCE) || d.pair === 'paired') && addrsOf(d).some(a => ips.includes(a)));
      m.sort((x, y) => (this.sl.connected(y) - this.sl.connected(x)) || ((y.pair === 'paired') - (x.pair === 'paired')));
      if (m.length) { res[hd.id] = { id: m[0].id, name: m[0].name, online: this.sl.connected(m[0]), pair: m[0].pair }; this.hubMap[hd.id] = m[0].id; }
    }
    this.sl.unicast = uni;
    for (const d of this.sl.devices.values()) try { this.hubCfg(d); } catch (e) { }
    try { this.onlineSync(); } catch (e) {}
    this.keepAlive(res).catch(() => {});
    return res;
  }

  /**
   * 保活：已配对的群星链接掉线、而这台设备 adb 在线时，看一眼 App 进程还在不在；不在就用 su 把服务拉起来。
   * 场景：ColorOS 在最近任务里划掉 App = 强行停止（o-stop），之后不会自己起来；夜里也会被系统清掉。
   * 只对有 root 的设备有效（服务不导出，普通 shell 拉不起来）。每台每 2 分钟最多一次，不碰界面。
   */
  async keepAlive(res) {
    const adb = this.hub.adapter('adb');
    if (!adb) return;
    this.kaAt = this.kaAt || {};
    for (const [hid, st] of Object.entries(res)) {
      if (hid.startsWith('_') || st.online || st.pair !== 'paired') continue;
      const serial = adb.serialFor && adb.serialFor(hid);
      if (!serial || Date.now() - (this.kaAt[serial] || 0) < 120000) continue;
      this.kaAt[serial] = Date.now();
      const r = await adb.adb(['-s', serial, 'shell', 'pidof com.starry.link || su -c "am start-foreground-service -n com.starry.link/.android.LinkService" 2>&1'], { timeoutMs: 15000 });
      const out = String(r.out || '').trim();
      if (/^\d+/.test(out)) continue;   // 进程在（多半是被冻结了，拉不动）
      this.log((st.name || hid) + ' 的群星链接没在运行，' + (/Starting service/.test(out) ? '已用 adb 拉起' : '拉起失败：' + out.slice(0, 80)));
      if (/Starting service/.test(out)) setTimeout(() => this.sl.announce(true), 4000);
    }
  }

  actions() {
    // id = 群星链接设备 id；device = 中台设备 id（概览页按钮传这个）
    const need = (id, device) => {
      const d = this.sl.dev(id || (this.hubMap || {})[device]);
      if (!d) throw new Error('群星链接里没有这台设备');
      if (d.pair !== 'paired') throw new Error('还没和 ' + d.name + ' 配对');
      if (!this.sl.connected(d)) throw new Error(d.name + ' 的群星链接现在不在线');
      return d;
    };
    return {
      pair: ({ id }) => '已发请求，验证码 ' + this.sl.requestPair(id),
      accept: ({ id }) => { this.sl.acceptPair(id); delete this.requests[id]; return '已配对'; },
      reject: ({ id }) => { this.sl.unpair(id); delete this.requests[id]; return '已拒绝'; },
      unpair: ({ id }) => { this.sl.unpair(id); return '已取消配对'; },
      // 通知：回复 / 划掉 / 全部清掉（只清电脑上的显示，不动手机）
      notifReply: ({ sl, rid, message }) => {
        const d = this.sl.devices.get(sl); if (!d || !this.sl.connected(d)) throw new Error('那台设备现在不在线');
        message = String(message || '').trim(); if (!message) throw new Error('回复是空的');
        if (!this.sl.send(d, packet(NREPLY, { requestReplyId: rid, message }))) throw new Error('发送失败');
        this.log('回复 ' + d.name + ' 的通知：' + preview(message)); return '已回复';
      },
      notifDismiss: ({ sl, id }) => {
        const d = this.sl.devices.get(sl), m = this.notifs[sl];
        if (m) m.delete(id);
        if (d && this.sl.connected(d)) this.sl.send(d, packet(NREQ, { cancel: id }));
        this.push(); return '已划掉';
      },
      notifClear: () => { this.notifs = {}; this.push(); return '已清空（手机上的通知没动）'; },
      // 电脑命令：保存列表（[{key,name,command}]）并推给所有在线的手机
      cmdSave: ({ list }) => {
        if (!Array.isArray(list)) throw new Error('格式不对');
        const seen = new Set();
        this.cmds = list.map(c => ({ key: String(c.key || '').trim() || ('c' + Math.random().toString(36).slice(2, 7)), name: String(c.name || '').trim().slice(0, 30), command: String(c.command || '').trim().slice(0, 500) }))
          .filter(c => c.name && c.command && !seen.has(c.key) && seen.add(c.key));
        this.saveCmds(); this.sendCmdsAll(); this.push();
        return '已保存，已推给在线的手机（' + this.cmds.length + ' 条）';
      },
      cmdReset: () => { this.cmds = DEFAULT_CMDS.slice(); this.saveCmds(); this.sendCmdsAll(); this.push(); return '已恢复默认命令'; },
      ping: ({ id, device, msg }) => { const d = need(id, device); if (!this.sl.send(d, packet('kdeconnect.ping', { message: msg || '来自 ' + this.me.name + ' 的 Ping' }))) throw new Error('不在线'); return '已发送'; },
      ring: ({ id, device }) => { const d = need(id, device); if (!this.sl.send(d, packet(FIND))) throw new Error('不在线'); return '已让它响铃'; },
      shareText: ({ id, device, text }) => { const d = need(id, device); if (!this.sl.send(d, packet(SHARE, { text: String(text || '') }))) throw new Error('不在线'); return '已发给 ' + d.name; },
      sendClipboard: ({ id, device }) => {
        const d = need(id, device), clip = this.hub.adapter('clip'), t = clip && clip.cur && clip.cur.text;
        if (!t) throw new Error('电脑剪贴板是空的');
        if (!this.sl.send(d, packet('kdeconnect.clipboard', { content: t }))) throw new Error('不在线');
        return '已把电脑剪贴板发给 ' + d.name;
      },
      shareFile: ({ id, device, file }) => this.actions().sendFile({ id: need(id, device).id, file }),
      chat: ({ text }) => this.sendChat(text),
      announce: () => { this.sl.announce(true); return '已广播'; },
      koofrSync: async () => { await this.koofrSync(); return this.koofr.msg; },
      sendFile: async ({ id, device, file }) => {
        const d = need(id, device);
        const st = fs.statSync(file);
        const n = await this.sl.sendPayload(d, packet(SHARE, { filename: path.basename(file), numberOfFiles: 1, totalPayloadSize: st.size }), fs.createReadStream(file), st.size);
        this.log('发送 ' + path.basename(file) + ' → ' + d.name + '：完成');
        return '已发送 ' + (n / 1048576).toFixed(1) + ' MB';
      },
    };
  }
}
module.exports = StarlinkAdapter;
