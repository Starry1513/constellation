// 能力：starlink（群星链接 · 电脑端）。自写的 KDE Connect 兼容内核（lib/starlink/），让电脑自己也是一颗"星"：
//   · 和手机/平板上的「群星链接」App（com.starry.link）、以及任何 KDE Connect 设备配对互通
//   · Ping、剪贴板（接到中台 clip：手机复制 → 电脑剪贴板；电脑复制 → 已配对的星）、收文件（存 下载\群星）、找电脑（响铃）、电量
//   · 群星聊天区（starry.chat + ack）：电脑存完整记录 data/starlink/chat.jsonl，并按天加密同步到 Koofr「群星/聊天」
//     （AES-256-GCM，密钥由 config.beacon.secret 推出来，Koofr 上只有密文；凭据复用 adb/usage/cloud.json）
//   · 星链页（主界面「星链」标签）：每台设备的通道灯、配对、Ping、响铃、聊天
// 电脑上的 KDE Connect 可以同时开着（它占 1716，我们用 1717+）；手机上会看到两个电脑：「MSI」(KDE) 和「群星·MSI」。
const Adapter = require('../../lib/adapter');
const { loadOrCreate, saveName } = require('../../lib/starlink/cert');
const { StarLink, packet, PRESENCE, PEERS, localAddrs, VIA_LABEL, isTailscaleIp } = require('../../lib/starlink/core');
const { PresenceBook } = require('../../lib/starlink/presence');
const { classifyNotification } = require('../../lib/notif-classify');
const webdav = require('../../lib/koofr');
const hostMode = require('../../lib/host-mode');
const { spawn } = require('child_process');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

const HUBCFG = 'starry.hubcfg', WADB_PAIR = 'starry.wadb.pair', WADB_PAIR_RES = 'starry.wadb.pair.res', REPORT_REQ = 'starry.report.request', REPORT = 'starry.report';
const USAGE_REQ = 'starry.usage.request', USAGE = 'starry.usage';
const CTL_REQ = 'starry.ctl.request', CTL = 'starry.ctl';   // 星链控制：让手机读屏幕 / 点 / 输入（手机上的无障碍服务执行）   // 手机自己存的使用记录（电脑没开那几天也能补）
const CHAT = 'starry.chat', ACK = 'starry.ack', SHARE = 'kdeconnect.share.request', FIND = 'kdeconnect.findmyphone.request', BATTERY = 'kdeconnect.battery';
// 通知同步（手机通知显示在电脑上，支持分类查看 / 自动提取验证码 / 划掉）+ 电脑命令（手机上点一下让电脑执行）：都是 KDE Connect 的标准包
const NOTIF = 'kdeconnect.notification', NREQ = 'kdeconnect.notification.request',
  RUNCMD = 'kdeconnect.runcommand', RUNREQ = 'kdeconnect.runcommand.request';
const CAPS = ['kdeconnect.ping', 'kdeconnect.clipboard', SHARE, FIND, BATTERY, CHAT, ACK, PRESENCE, PEERS, WADB_PAIR, WADB_PAIR_RES, NOTIF, NREQ, RUNCMD, RUNREQ];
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
const win = WIN ? require('../../lib/win') : null;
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
  constructor() { super('starlink', ['link', 'chat']); this.logs = []; this.chat = []; this.battery = {}; this.requests = {}; this.cfgSent = {}; this.reports = {}; this.waiting = {}; this.koofr = { ok: null, msg: '未同步' }; this.notifs = {}; this.wasOnline = {}; this.savedHubMap = {}; this.revAt = {}; this.autoAt = {}; this.lastClipSend = {}; this.lastClipRecv = {}; this.discoveredNotified = new Set(); this.ble = { state: 'off', scanning: false, lastAt: 0, peers: {} }; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'data', 'starlink');
    fs.mkdirSync(this.dir, { recursive: true });
    this.hubMapFile = path.join(this.dir, 'hubmap.json');
    try { this.savedHubMap = JSON.parse(fs.readFileSync(this.hubMapFile, 'utf8')); } catch (e) { this.savedHubMap = {}; }
    this.cmdFile = path.join(this.dir, 'commands.json');
    try { this.cmds = JSON.parse(fs.readFileSync(this.cmdFile, 'utf8')); } catch (e) { this.cmds = DEFAULT_CMDS.slice(); }
    this.notifSyncFile = path.join(this.dir, 'notif_sync.json');
    try { this.notifSync = JSON.parse(fs.readFileSync(this.notifSyncFile, 'utf8')); } catch (e) { this.notifSync = {}; }
    this.notifPrefsFile = path.join(this.dir, 'notif_prefs.json');
    try { this.notifPrefs = Object.assign({ mode: 'all', otpAutoCopy: true }, JSON.parse(fs.readFileSync(this.notifPrefsFile, 'utf8'))); } catch (e) { this.notifPrefs = { mode: 'all', otpAutoCopy: true }; }
    this.saveDirFile = path.join(this.dir, 'save_dir.json');
    try { const sd = JSON.parse(fs.readFileSync(this.saveDirFile, 'utf8')); this.customSaveDir = sd && sd.dir ? String(sd.dir) : ''; } catch (e) { this.customSaveDir = ''; }
    const cfg = hub.cfg.starlink || {};
    const name = cfg.name || ('群星·' + os.hostname().toUpperCase());
    this.me = loadOrCreate(path.join(this.dir, 'id'), name, cfg.type || 'laptop');
    if (this.me.name !== name) { this.me.name = name; saveName(this.me); }
    const hm = hostMode.readRawCfg(hub.root, hub.cfg);
    this.headless = !!hm.headless;
    this.hostRelay = hm.role === 'host' && hm.relay !== false;
    const hostTargets = (hm.role === 'satellite' && hm.effectiveStarlinkHost)
      ? [{ host: hm.effectiveStarlinkHost, port: hm.starlinkPort || 1716 }]
      : [];
    this.sl = new StarLink({
      identity: this.me,
      trustDir: path.join(this.dir, 'trusted'),
      incoming: CAPS,
      outgoing: CAPS,
      fixedPort: hm.role === 'host' ? (hm.starlinkPort || 1716) : 0,
      nodeRole: hm.role,
      fixedHost: hm.role === 'host' ? hm.effectiveStarlinkHost : '',
      hostTargets,
    });
    this.staticUnicast = new Set(cfg.unicast || []);
    for (const h of this.staticUnicast) this.sl.unicast.add(h);
    this._gwAt = 0; this._gws = [];
    this.sl.adbTunnel = {
      forward: (serial, port) => this.adbForward(serial, port),
      removeForward: (serial, lp) => this.adbRemoveForward(serial, lp),
      reverse: (serial, port) => this.adbReverse(serial, port),
      removeReverse: (serial, port) => this.adbRemoveReverse(serial, port)
    };
    this.sl.on('log', m => this.log(m));
    this.sl.on('changed', () => { this.checkNewConnectable(); this.push(); });
    this.sl.on('pairRequest', (d, key, body) => {
      // 自家设备（Mac 上的群星链接等）带着群星口令来配对 → 直接同意，不用去面板点
      const secret = String(((this.hub.cfg || {}).beacon || {}).secret || '');
      if (secret && body && body.starryKey && String(body.starryKey) === secret) { try { this.sl.acceptPair(d.id); this.log(d.name + ' 带口令配对，已自动同意'); return; } catch (e) {} }
      const port = (this.hub.cfg && this.hub.cfg.port) || 8787;
      this.requests[d.id] = key;
      this.toast('群星链接 · 配对请求', d.name + ' 想配对，验证码 ' + key, `http://127.0.0.1:${port}/#starlink`, {
        category: 'starry.pair',
        actions: {
          accept: { adapter: 'starlink', action: 'accept', args: { id: d.id } },
          reject: { adapter: 'starlink', action: 'reject', args: { id: d.id } }
        }
      });
      this.push(); });
    this.sl.on('paired', d => this.onPaired(d));
    this.sl.on('packet', (d, p) => this.onPacket(d, p).catch(e => this.log('处理 ' + p.type + ' 出错：' + e.message)));
    this.loadChat();
    this.hookClip();
    this.presence = new PresenceBook({
      webdav,
      root: hub.root,
      getSecret: () => ((this.hub && this.hub.cfg && this.hub.cfg.beacon) || {}).secret || ''
    });
    try { await this.sl.start(); this.log('我是 ' + this.me.name + '（' + this.me.deviceId + '），TCP ' + this.sl.tcpPort); }
    catch (e) { this.log('启动失败：' + e.message); }
    this.koofrInit().catch(e => { this.koofr = { ok: false, msg: e.message }; });
    this.syncPresence(true).catch(() => {});
    process.on('exit', () => { try { this.sl.stop(); } catch (e) {} });
  }

  /** 运行时应用主机模式配置变更（无需重启即可切角色/更新目标固定主机） */
  applyHostMode() {
    if (!this.sl || !this.hub) return;
    const hm = hostMode.readRawCfg(this.hub.root, this.hub.cfg);
    this.headless = !!hm.headless;
    this.hostRelay = hm.role === 'host' && hm.relay !== false;
    this.sl.nodeRole = hm.role;
    this.sl.fixedHost = hm.role === 'host' ? hm.effectiveStarlinkHost : '';
    this.sl.hostTargets = (hm.role === 'satellite' && hm.effectiveStarlinkHost)
      ? [{ host: hm.effectiveStarlinkHost, port: hm.starlinkPort || 1716 }]
      : [];
    this.cfgSent = {};
    this.pushCfg();
    if (this.hostRelay) this.broadcastPeers();
    this.sl.announce(false);
  }

  /** 主机模式：把所有已配对设备的最新局域网地址表推给在线设备（免 Root 辅助同网 P2P 直连升级） */
  broadcastPeers() {
    if (!this.hostRelay || !this.sl) return;
    const dir = this.peerDirectory();
    if (!dir.peers.length) return;
    for (const d of this.sl.devices.values()) {
      if (d.pair !== 'paired' || !this.sl.connected(d) || !this.sl.supports(d, PEERS)) continue;
      const others = dir.peers.filter(p => p.id !== d.id && p.addrs && p.addrs.length);
      if (others.length) this.sl.send(d, packet(PEERS, { peers: others }));
    }
  }

  checkNewConnectable() {
    if (!this.sl || !this.sl.devices) return;
    const port = (this.hub && this.hub.cfg && this.hub.cfg.port) || 8787;
    for (const d of this.sl.devices.values()) {
      if (d.pair === 'none' && this.sl.connected(d) && !this.discoveredNotified.has(d.id)) {
        this.discoveredNotified.add(d.id);
        const via = d.via ? (VIA_LABEL[d.via] || d.via) : '局域网';
        const addr = d.address ? `（${d.address}）` : '';
        this.toast('发现新的可连接设备：' + d.name, `经${via}${addr}发现，未配对，可点「配对」连接`, `http://127.0.0.1:${port}/#starlink`, {
          category: 'starry.discover',
          actions: {
            pair: { adapter: 'starlink', action: 'pair', args: { id: d.id } }
          }
        });
        this.log('发现新的可连接设备：' + d.name + '（' + via + (d.address ? ' · ' + d.address : '') + '）');
      }
    }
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
        this.sendClip(text, skipId, opts && opts.relayMeta ? opts.relayMeta : null);
      }
      return ok;
    };
  }
  sendClip(text, skipId = null, relayMeta = null) {
    let n = 0;
    const names = [];
    const now = Date.now();
    const hop = relayMeta && Number(relayMeta.hop) ? Number(relayMeta.hop) : 0;
    const body = hop > 0 ? { content: text, hop, originId: relayMeta.originId || this.me.deviceId } : { content: text };
    for (const d of this.sl.devices.values()) {
      if (skipId && d.id === skipId) continue;
      if (relayMeta && relayMeta.originId && d.id === relayMeta.originId) continue;
      if (d.pair === 'paired' && this.sl.connected(d) && this.sl.supports(d, 'kdeconnect.clipboard') && this.sl.send(d, packet('kdeconnect.clipboard', body))) {
        n++;
        names.push(d.name);
        this.lastClipSend[d.id] = { at: now, len: text.length, preview: preview(text) };
      }
    }
    if (n) this.log('剪贴板 → ' + n + ' 台（' + names.join('、') + '）：' + preview(text));
  }

  /** 定向给某台中台设备发一条剪贴板包（用于测试或单设备同步，不污染其它设备） */
  sendClipTo(hubId, text) {
    const slId = (this.hubMap || {})[hubId];
    const d = slId && this.sl && this.sl.devices.get(slId);
    if (!d) return { ok: false, error: '群星链接里未找到该设备' };
    if (d.pair !== 'paired') return { ok: false, error: d.name + ' 尚未完成星链配对（状态：' + d.pair + '）' };
    if (!this.sl.connected(d)) return { ok: false, error: d.name + ' 的星链连接不在线' };
    if (!this.sl.supports(d, 'kdeconnect.clipboard')) return { ok: false, error: d.name + ' 未声明支持剪贴板能力（kdeconnect.clipboard）' };
    const sent = this.sl.send(d, packet('kdeconnect.clipboard', { content: String(text) }));
    if (!sent) return { ok: false, error: '星链底层发送失败（连接可能已断开）' };
    this.lastClipSend[d.id] = { at: Date.now(), len: String(text).length, preview: preview(text) };
    this.log('剪贴板定向 → ' + d.name + '：' + preview(text));
    return { ok: true, id: d.id, name: d.name, via: d.via || null, viaLabel: d.via ? (VIA_LABEL[d.via] || d.via) : null };
  }

  // ---------- 收包 ----------
  async onPacket(d, p) {
    const b = p.body || {};
    if (p.type === CTL) {
      const w = this.waiting['c' + (p.body || {}).rid]; if (w) { delete this.waiting['c' + p.body.rid]; w(p.body); }
      return;
    }
    if (p.type === WADB_PAIR) {
      if (d.pair !== 'paired') return;
      const code = String(b.code || '').replace(/\D/g, '');
      const ip = String(b.ip || d.address || '').trim();
      let port = Number(b.port) || 0;
      const adb = this.hub.adapter('adb');
      const wadb = adb && (adb.w || adb.wadb);
      const reply = (ok, msg) => this.sl.send(d, packet(WADB_PAIR_RES, { ok, msg }));
      if (!adb || !wadb) return reply(false, '电脑端未启用无线 ADB 模块');
      if (code.length !== 6) return reply(false, '配对码必须是 6 位数字');
      try {
        if (!port) {
          const svcs = await wadb.mdns(true);
          const hit = svcs.find(s => s.type === 'pairing' && (!ip || s.ip === ip)) || svcs.find(s => s.type === 'pairing');
          if (hit) port = hit.port;
        }
        if (!ip || !port) return reply(false, '未自动扫到手机无线调试配对端口，请确认已点开「使用配对码配对设备」弹窗');
        await wadb.pair(`${ip}:${port}`, code);
        this.log(`收到 ${d.name} 通知栏 6 位码，无线 ADB 配对成功（${ip}:${port}）`);
        await new Promise(r => setTimeout(r, 2000));
        await adb.probe().catch(() => {});
        const hid = this.hubIdOf(d.id);
        const serial = hid && adb.serial && adb.serial[hid];
        if (serial) {
          await adb.adb(['-s', serial, 'shell',
            'pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS; '
            + 'appops set com.starry.link WRITE_CLIPBOARD allow; '
            + 'appops set com.starry.link READ_CLIPBOARD allow; '
            + 'settings put global adb_allowed_connection_time 0'
          ], { timeoutMs: 12000 }).catch(() => {});
          const phoneClipd = require('../../lib/phone-clipd');
          await phoneClipd.ensureDevice(adb, serial).catch(() => {});
        }
        return reply(true, '无线 ADB 配对成功，已自动放行剪贴板后台写入与自愈权限！');
      } catch (e) {
        this.log(`${d.name} 无线 ADB 配对失败：${e.message}`);
        return reply(false, e.message);
      }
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
      this.lastClipRecv[d.id] = { at: Date.now(), len: String(b.content).length, preview: preview(b.content) };
      this.log('剪贴板 ← ' + d.name + '：' + preview(b.content));
      const inHop = Number(b.hop) || 0;
      const originId = b.originId || d.id;
      const noRelay = inHop >= 1; // 防多主机/网状中继回环
      if (clip) {
        const from = this.hubIdOf(d.id) || d.name || 'starlink';
        clip.set(b.content, from, { skipStarlinkId: d.id, noRelay, relayMeta: { hop: inHop + 1, originId } });
      } else if (!noRelay) {
        this.sendClip(b.content, d.id, { hop: inHop + 1, originId });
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
      if (this.addIncoming(b.msgId, b.originId || d.id, b.fromName || d.name, b.text || '', +b.ts || Date.now())) {
        this.toast('群星聊天 · ' + (b.fromName || d.name), b.text || '');
        // 转发给其它在线的群星设备（带 hop 与 originId 防环）
        const inHop = Number(b.hop) || 0;
        if (inHop < 1) {
          const relayBody = Object.assign({}, b, { hop: inHop + 1, originId: b.originId || d.id });
          for (const o of this.sl.devices.values())
            if (o.id !== d.id && o.id !== relayBody.originId && o.pair === 'paired' && this.sl.connected(o) && this.sl.supports(o, CHAT)) this.sl.send(o, packet(CHAT, relayBody));
        }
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
  notifSyncEnabled(hid) {
    if (!this.notifSync) return true;
    return this.notifSync[hid] !== false;
  }
  saveNotifSync() {
    try { if (this.notifSyncFile) fs.writeFileSync(this.notifSyncFile, JSON.stringify(this.notifSync, null, 1)); } catch (e) {}
  }
  saveNotifPrefs() {
    try { if (this.notifPrefsFile) fs.writeFileSync(this.notifPrefsFile, JSON.stringify(this.notifPrefs, null, 1)); } catch (e) {}
  }
  onNotif(d, b) {
    const hid = this.hubIdOf(d.id) || d.id;
    if (!this.notifSyncEnabled(hid)) return;
    const m = this.notifs[d.id] = this.notifs[d.id] || new Map();
    const id = String(b.id || '');
    if (!id) return;
    if (b.isCancel) { if (m.delete(id)) this.push(); return; }
    const prev = m.get(id);
    const isNew = !prev;
    const rawT = +b.time;
    const t = rawT > 0 ? (rawT < 1e12 ? rawT * 1000 : rawT) : Date.now();
    const app = String(b.appName || ''), pkg = String(b.package || ''), title = String(b.title || ''), text = String(b.text || b.ticker || '');
    const rid = b.requestReplyId || null;
    const cls = classifyNotification({ pkg, app, title, text, rid, category: b.category || '' });
    const kind = (b.kind === 'otp' || b.kind === 'dm' || b.kind === 'other') ? b.kind : cls.kind;
    const otp = (b.otp && /^\d{4,8}$/.test(String(b.otp))) ? String(b.otp) : cls.otp;
    const reason = String(b.kindReason || cls.reason || '');
    const otpChanged = !!(kind === 'otp' && otp && (!prev || prev.otp !== otp));
    const contentChanged = !!(prev && ((text && prev.text !== text) || (title && prev.title !== title)));
    m.set(id, { id, app, pkg, title, text, kind, otp: otp || null, reason, hid,
      time: t, rid, clearable: b.isClearable !== false, sl: d.id, dev: d.name });
    while (m.size > 150) m.delete(m.keys().next().value);
    // 新来的或同 ID 短信更新出新内容/新验证码、两分钟内的才弹电脑通知并同步到其它已配对设备
    const shouldNotify = (isNew || otpChanged || contentChanged) && Date.now() - t < 120e3 && (!b.silent || (prev && otpChanged));
    if (shouldNotify) {
      const port = ((this.hub && this.hub.cfg && this.hub.cfg.http && this.hub.cfg.http.port) || (this.hub && this.hub.cfg && this.hub.cfg.port) || 8787);
      const panelUrl = `http://127.0.0.1:${port}/#starlink`;
      const msg = (title ? title + '：' : '') + text;
      const prefs = this.notifPrefs || { mode: 'all', otpAutoCopy: true };
      if (kind === 'otp' && otp) {
        let copied = false;
        if (prefs.otpAutoCopy !== false) {
          const clip = this.hub && this.hub.adapter && this.hub.adapter('clip');
          if (clip && !clip.paused) {
            try {
              // 写入本机剪贴板并中继给其他已配对星链设备（跳过来源手机 d.id 避免回环）
              clip.set(otp, hid || d.name || 'otp', { skipStarlinkId: d.id });
              copied = true;
            } catch (e) {}
          }
        }
        const head = `🔑 验证码 ${otp}${copied ? '（已自动复制）' : ''} · ${d.name || hid}`;
        this.toast(head, msg, panelUrl);
        this.log(`验证码 ← ${d.name}：${otp}${copied ? '（已自动复制到剪贴板并共享）' : ''}`);
      } else if (kind === 'dm') {
        const head = `💬 ${(d.name || hid)} · ${app || '私信'}`;
        this.toast(head, msg, panelUrl);
      } else if (prefs.mode !== 'important') {
        const head = (d.name || hid) + ' · ' + app;
        this.toast(head, msg, panelUrl);
      }
      // 转发给其它已配对的移动设备：若开了“仅重要”则只转发私信和验证码，避免杂讯打扰
      if ((kind === 'otp' || kind === 'dm' || prefs.mode !== 'important') && this.sl && this.sl.devices) {
        const line = (kind === 'otp' && otp ? `🔑 验证码 ${otp} · ` : '') + (d.name || hid) + ' · ' + app + (msg ? ' — ' + msg : '');
        for (const o of this.sl.devices.values()) {
          if (o.id !== d.id && o.pair === 'paired' && this.sl.connected(o) && this.sl.supports(o, 'kdeconnect.ping')) {
            this.sl.send(o, packet('kdeconnect.ping', { message: line }));
          }
        }
      }
    }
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
    const hid = Object.keys(this.hubMap || {}).find(k => this.hubMap[k] === d.id) || '';
    const adb = this.hub.adapter('adb');
    const hasAdb = !!(hid && adb && ((adb.usbFor && adb.usbFor(hid)) || (adb.wifiFor && adb.wifiFor(hid))));
    const adbLocal = (hasAdb && (d.via === 'usb' || d.via === 'wadb')) ? '127.0.0.1' : null;
    const hm = hostMode.readRawCfg(this.hub.root, this.hub.cfg);
    const hostUrls = hm.role !== 'standalone' ? hostMode.resolveHubUrls(hm) : [];
    // 按稳定优先级构造地址列表（内网直连 → 常驻主机 → Tailscale；仅 ADB 隧道连接时把 127.0.0.1 放最前），
    // 避免 d.via / hasAdb 瞬时抖动引起 hubs 顺序翻转而反复向旧版安卓客户端推送变更触发 recreate()
    const baseList = (d.via === 'usb' || d.via === 'wadb')
      ? [adbLocal, ...lan, ...hostUrls, ts]
      : (d.via === 'host'
        ? [...hostUrls, ...lan, ts]
        : [...lan, ...hostUrls, ts]);
    // 归一化为 host:port（仅保留 https:// 前缀），避免 http://ip:port 与 ip:port 重复，同时 100% 兼容旧版安卓客户端
    const normHubEntry = x => {
      const s = String(x || '').trim().replace(/\/+$/, '');
      if (!s) return '';
      if (/^https:\/\//i.test(s)) return s;
      const bare = s.replace(/^http:\/\//i, '');
      if (!bare) return '';
      return /:\d+$/.test(bare) || bare.includes('/') ? bare : (bare + ':' + port);
    };
    const hubs = [...new Set(baseList.filter(Boolean).map(normHubEntry).filter(Boolean))].join(',');
    const starlinkHost = (hm.role !== 'standalone' && hm.effectiveStarlinkHost)
      ? (hm.effectiveStarlinkHost + ':' + (hm.starlinkPort || this.sl.tcpPort || 1716))
      : '';
    const clip = this.hub.adapter('clip');
    const clipNotify = !clip || clip.notify !== false;
    const sig = hubs + '|' + hid + '|' + (clipNotify ? 1 : 0) + '|' + starlinkHost;
    if (this.cfgSent[d.id] === sig) return;
    const payload = { hubs, key, id: hid, clipNotify };
    if (starlinkHost) payload.starlinkHost = starlinkHost;
    if (this.sl.send(d, packet(HUBCFG, payload))) { this.cfgSent[d.id] = sig; this.log('把群星面板地址发给了 ' + d.name + (hid ? '（中台里是 ' + hid + '）' : '')); }
  }
  pushCfg() { for (const d of this.sl.devices.values()) try { this.hubCfg(d); } catch (e) {} }

  // ---------- ADB 隧道工具（支持有线 ADB / 无线 ADB 承载群星链接与中台面板） ----------
  async adbForward(serial, remotePort) {
    const adb = this.hub.adapter('adb');
    if (!adb) throw new Error('adb 适配器未加载');
    const r = await adb.adb(['-s', serial, 'forward', 'tcp:0', 'tcp:' + remotePort], { timeoutMs: 8000 });
    const lp = parseInt(String(r.out || '').trim(), 10);
    if (!lp) throw new Error('adb forward 失败：' + String(r.out || '').trim());
    return lp;
  }
  async adbRemoveForward(serial, localPort) {
    const adb = this.hub.adapter('adb');
    if (!adb || !localPort) return;
    await adb.adb(['-s', serial, 'forward', '--remove', 'tcp:' + localPort], { timeoutMs: 5000 }).catch(() => {});
  }
  async adbReverse(serial, port) {
    const adb = this.hub.adapter('adb');
    if (!adb) return false;
    const r = await adb.adb(['-s', serial, 'reverse', 'tcp:' + port, 'tcp:' + port], { timeoutMs: 6000 });
    return r.code === 0;
  }
  async adbRemoveReverse(serial, port) {
    const adb = this.hub.adapter('adb');
    if (!adb || !port) return;
    await adb.adb(['-s', serial, 'reverse', '--remove', 'tcp:' + port], { timeoutMs: 5000 }).catch(() => {});
  }

  // 读取手机上群星链接监听的 TCP 端口（默认 1716；strict=true 时若未监听返回 0，避免 adb forward 假阳性）
  async phoneStarlinkPort(hubId, serial, strict = false) {
    const adb = this.hub.adapter('adb');
    if (adb && serial) {
      const r = await adb.adb(['-s', serial, 'shell', 'netstat -tuln 2>/dev/null || ss -tuln 2>/dev/null'], { timeoutMs: 5000 }).catch(() => ({ out: '' }));
      const out = String(r.out || '');
      const m = out.match(/:(17(?:1[6-9]|[2-5]\d|6[0-4]))\s+[^\n]*LISTEN/);
      if (m) return +m[1];
      if (strict && /LISTEN/.test(out)) return 0;
    }
    if (strict) return 0;
    const slId = (this.hubMap || {})[hubId] || this.savedHubMap[hubId];
    const tr = slId && this.sl.trust.get(slId);
    if (tr && tr.tcpPort >= 1716 && tr.tcpPort <= 1764) return tr.tcpPort;
    return 1716;
  }

  /** 计算某台中台设备的 4 条群星连接途径：有线 ADB / 无线 ADB / 同局域网 / Tailscale 内网穿透 */
  routesOf(hd, slDev) {
    const adb = this.hub.adapter('adb');
    const usb = adb && adb.usbFor ? adb.usbFor(hd.id) : null;
    const wifi = adb && adb.wifiFor ? adb.wifiFor(hd.id) : null;
    const wifiVia = adb && adb.wifiVia ? adb.wifiVia[hd.id] : null;
    const rChans = this.hub.get(hd.id, 'reach', 'channels') || [];
    const lanCh = rChans.find(c => c.via === 'lan');
    const tsCh = rChans.find(c => c.via === 'tailscale');
    const wKnown = adb && adb.w && adb.w.db && adb.w.db.known && hd.adb && (adb.w.db.known[adb.w.serialOf(hd)] || null);
    const { sameLan, samePrivateFamily, lanNets } = require('../../lib/probe');
    const nets = lanNets();
    const curVia = slDev && this.sl.connected(slDev) ? slDev.via : null;
    const lanIp = (lanCh && lanCh.ok && lanCh.host)
      || (slDev && slDev.address && !isTailscaleIp(slDev.address) && slDev.address !== '127.0.0.1' && (sameLan(slDev.address, nets) || (curVia === 'lan' && samePrivateFamily(slDev.address, nets))) ? slDev.address : null)
      || (wifi && wifiVia === 'lan' ? wifi.replace(/:\d+$/, '') : null)
      || (wKnown && wKnown.ip && !isTailscaleIp(wKnown.ip) && sameLan(wKnown.ip, nets) ? wKnown.ip : null);
    const lanOk = !!(lanCh && lanCh.ok) || curVia === 'lan' || !!(wifi && wifiVia === 'lan') || !!lanIp;
    const tsIp = this.hub.get(hd.id, 'tailscale', 'ip') || (tsCh && tsCh.host) || (curVia === 'tailscale' && slDev && slDev.address ? slDev.address : null);
    const tsOnline = !!(this.hub.get(hd.id, 'tailscale', 'online') || (tsCh && tsCh.ok) || curVia === 'tailscale');
    return [
      { via: 'usb', label: VIA_LABEL.usb, ok: !!usb, active: curVia === 'usb', detail: usb || '未插数据线' },
      { via: 'wadb', label: VIA_LABEL.wadb, ok: !!wifi, active: curVia === 'wadb', detail: wifi ? (wifiVia === 'tailscale' ? '穿透 ' : '局域网 ') + wifi : '无线 ADB 未连上' },
      { via: 'lan', label: VIA_LABEL.lan, ok: lanOk, active: curVia === 'lan', detail: lanIp || '不在同一局域网', reachable: lanOk },
      { via: 'tailscale', label: VIA_LABEL.tailscale, ok: tsOnline && !!tsIp, active: curVia === 'tailscale', detail: tsIp ? (tsOnline ? tsIp : tsIp + '（离线）') : '未加入 Tailscale' }
    ];
  }

  /** 通过指定途径连接群星链接：usb（有线 ADB）/ wadb（无线 ADB）/ lan（同局域网）/ tailscale（内网穿透） */
  async connectVia(hubId, via, { forceReplace = true } = {}) {
    const hd = this.hub.device(hubId);
    if (!hd) throw new Error('中台里没有设备 ' + hubId);
    const adb = this.hub.adapter('adb');
    const port = ((this.hub.cfg || {}).http || {}).port || 8787;
    if (via === 'usb' || via === 'wadb') {
      const serial = via === 'usb' ? (adb && adb.usbFor && adb.usbFor(hubId)) : (adb && adb.wifiFor && adb.wifiFor(hubId));
      if (!serial) throw new Error(via === 'usb' ? '有线 ADB 未连接（请插数据线并开启 USB 调试）' : '无线 ADB 未连接');
      const rPort = await this.phoneStarlinkPort(hubId, serial, !forceReplace);
      if (!rPort) throw new Error('手机上「群星」App 未运行（未监听星链端口）');
      const lp = await this.adbForward(serial, rPort);
      await this.adbReverse(serial, port).catch(() => {});
      const ok = await this.sl.connectTo('127.0.0.1', lp, null, {
        via, serial, hubId, forceReplace,
        onClose: () => { this.adbRemoveForward(serial, lp); }
      });
      if (!ok) {
        await this.adbRemoveForward(serial, lp);
        throw new Error('经 ' + VIA_LABEL[via] + ' 连接手机群星链接失败（请确认手机上「群星」App 已启动并监听端口 ' + rPort + '）');
      }
      return '已通过 ' + VIA_LABEL[via] + '（' + serial + ' → 127.0.0.1:' + lp + '）连上 ' + hd.name;
    }
    if (via === 'lan' || via === 'tailscale') {
      const slDev = this.sl.devices.get((this.hubMap || {})[hubId]);
      const rs = this.routesOf(hd, slDev);
      const item = rs.find(x => x.via === via);
      const ip = via === 'lan'
        ? (item && /^\d+\.\d+\.\d+\.\d+$/.test(item.detail) ? item.detail : null)
        : (this.hub.get(hubId, 'tailscale', 'ip') || null);
      if (!ip) throw new Error(via === 'lan' ? '找不到同局域网 IP' : '找不到 Tailscale IP');
      if (via === 'tailscale' && !this.hub.get(hubId, 'tailscale', 'online')) throw new Error('Tailscale 离线（' + ip + '）');
      const slId = (this.hubMap || {})[hubId] || this.savedHubMap[hubId];
      const tr = slId && this.sl.trust.get(slId);
      const rPort = (tr && tr.tcpPort >= 1716 && tr.tcpPort <= 1764) ? tr.tcpPort : 1716;
      const ok = await this.sl.connectTo(ip, rPort, null, { via, hubId, forceReplace });
      if (!ok) throw new Error('经 ' + VIA_LABEL[via] + '（' + ip + ':' + rPort + '）连接失败');
      return '已通过 ' + VIA_LABEL[via] + '（' + ip + ':' + rPort + '）连上 ' + hd.name;
    }
    throw new Error('不支持的连接途径：' + via);
  }

  /** 一键实测某台设备的全部 4 条连接途径（只测连通性，不破坏当前连接） */
  async testRoutes(hubId) {
    const hd = this.hub.device(hubId);
    if (!hd) throw new Error('中台里没有设备 ' + hubId);
    const { tcp } = require('../../lib/probe');
    const adb = this.hub.adapter('adb');
    const slDev = this.sl.devices.get((this.hubMap || {})[hubId]);
    const slId = (this.hubMap || {})[hubId] || this.savedHubMap[hubId];
    const tr = slId && this.sl.trust.get(slId);
    const defPort = (tr && tr.tcpPort >= 1716 && tr.tcpPort <= 1764) ? tr.tcpPort : 1716;
    const hubPort = ((this.hub.cfg || {}).http || {}).port || 8787;
    const out = [];

    // 1. 有线 ADB
    const usb = adb && adb.usbFor && adb.usbFor(hubId);
    if (usb) {
      try {
        const rp = await this.phoneStarlinkPort(hubId, usb, true);
        const rev = await this.adbReverse(usb, hubPort);
        if (!rp) {
          out.push(`✗ 有线 ADB（${usb}）· 手机上群星链接未监听端口 · 中台反向隧道 ${rev ? '✓' : '✗'}`);
        } else {
          const lp = await this.adbForward(usb, rp);
          const r = await tcp('127.0.0.1', lp, 2500);
          await this.adbRemoveForward(usb, lp);
          out.push(`${r.ok ? '✓' : '✗'} 有线 ADB（${usb}）· 星链端口 ${rp} ${r.ok ? '可达 ' + r.ms + 'ms' : '不通'} · 中台反向隧道 ${rev ? '✓' : '✗'}`);
        }
      } catch (e) { out.push('✗ 有线 ADB（' + usb + '）：' + e.message); }
    } else out.push('✗ 有线 ADB：未插数据线');

    // 2. 无线 ADB
    const wifi = adb && adb.wifiFor && adb.wifiFor(hubId);
    if (wifi) {
      try {
        const rp = await this.phoneStarlinkPort(hubId, wifi, true);
        const rev = await this.adbReverse(wifi, hubPort);
        if (!rp) {
          out.push(`✗ 无线 ADB（${wifi}）· 手机上群星链接未监听端口 · 中台反向隧道 ${rev ? '✓' : '✗'}`);
        } else {
          const lp = await this.adbForward(wifi, rp);
          const r = await tcp('127.0.0.1', lp, 3000);
          await this.adbRemoveForward(wifi, lp);
          out.push(`${r.ok ? '✓' : '✗'} 无线 ADB（${wifi}）· 星链端口 ${rp} ${r.ok ? '可达 ' + r.ms + 'ms' : '不通'} · 中台反向隧道 ${rev ? '✓' : '✗'}`);
        }
      } catch (e) { out.push('✗ 无线 ADB（' + wifi + '）：' + e.message); }
    } else out.push('✗ 无线 ADB：未连上');

    // 3. 同局域网
    const rs = this.routesOf(hd, slDev);
    const lanItem = rs.find(x => x.via === 'lan');
    const lanIp = lanItem && /^\d+\.\d+\.\d+\.\d+$/.test(lanItem.detail) ? lanItem.detail : null;
    if (lanIp) {
      const r = await tcp(lanIp, defPort, 2500);
      out.push(`${r.ok ? '✓' : '✗'} 同局域网（${lanIp}:${defPort}）· ${r.ok ? '直连可达 ' + r.ms + 'ms' : '端口不通'}`);
    } else out.push('✗ 同局域网：不在同一局域网');

    // 4. Tailscale 内网穿透
    const tsIp = this.hub.get(hubId, 'tailscale', 'ip');
    const tsOnline = !!this.hub.get(hubId, 'tailscale', 'online');
    if (tsIp && tsOnline) {
      const r = await tcp(tsIp, defPort, 4000);
      out.push(`${r.ok ? '✓' : '✗'} Tailscale 内网穿透（${tsIp}:${defPort}）· ${r.ok ? '直连可达 ' + r.ms + 'ms' : '端口不通'}`);
    } else out.push('✗ Tailscale 内网穿透：' + (tsIp ? tsIp + ' 离线' : '未加入 Tailscale'));

    return out.join('\n');
  }

  /** 给已连上 ADB 的设备维持 8787 反向隧道，并给未连上星链的设备按四路自动拉起连接 */
  async maintainRoutes() {
    const adb = this.hub.adapter('adb');
    const hubPort = ((this.hub.cfg || {}).http || {}).port || 8787;
    const now = Date.now();
    for (const hd of this.hub.devices) {
      if (hd.self) continue;
      // 在线 Tailscale 节点加入单播列表（跨网段自动发现）
      const tsIp = this.hub.get(hd.id, 'tailscale', 'ip');
      if (tsIp && this.hub.get(hd.id, 'tailscale', 'online')) this.sl.unicast.add(tsIp);
      // 维持有线 / 无线 ADB 的中台 8787 反向隧道（手机群星 App 可走 127.0.0.1:8787 直连本机中台）
      const ser = adb && ((adb.usbFor && adb.usbFor(hd.id)) || (adb.wifiFor && adb.wifiFor(hd.id)));
      if (ser && now - (this.revAt[ser] || 0) > 60000) {
        this.revAt[ser] = now;
        this.adbReverse(ser, hubPort).catch(() => {});
      }
      // 如果这台设备还没连上群星链接，按优先级自动走四条路（同局域网 → 有线 ADB → 无线 ADB → Tailscale）
      const slDev = this.sl.devices.get((this.hubMap || {})[hd.id]);
      if (slDev && this.sl.connected(slDev)) continue;
      if (now - (this.autoAt[hd.id] || 0) < 20000) continue;
      const rs = this.routesOf(hd, slDev);
      if (!hd.adb && !tsIp && !rs.some(x => x.ok)) continue;
      this.autoAt[hd.id] = now;
      const order = [];
      if (rs.find(x => x.via === 'lan' && x.reachable)) order.push('lan');
      if (rs.find(x => x.via === 'usb' && x.ok)) order.push('usb');
      if (rs.find(x => x.via === 'wadb' && x.ok)) order.push('wadb');
      if (rs.find(x => x.via === 'tailscale' && x.ok)) order.push('tailscale');
      for (const via of order) {
        try { await this.connectVia(hd.id, via, { forceReplace: false }); break; } catch (e) {}
      }
    }
  }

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
    if (this.hostRelay) this.broadcastPeers();
    if (this.sl.supports(d, REPORT_REQ)) this.sl.send(d, packet(REPORT_REQ, { rid: 'connect' }));   // 连上就先要一份，手机离线时面板也有得看
    for (const m of this.chat) if (m.out && m.pending.includes(d.id)) {
      if (!this.sl.supports(d, CHAT)) { this.acked(m.id, d.id); continue; }
      this.sl.send(d, packet(CHAT, { msgId: m.id, text: m.text, ts: m.ts, fromName: m.fromName }));
    }
    this.push();
  }

  defaultSaveDir() {
    return path.join(os.homedir(), 'Downloads', '群星');
  }
  getSaveDir() {
    return (this.customSaveDir && this.customSaveDir.trim()) ? this.customSaveDir.trim() : this.defaultSaveDir();
  }
  saveSaveDir() {
    try { if (this.saveDirFile) fs.writeFileSync(this.saveDirFile, JSON.stringify({ dir: this.customSaveDir || '' }, null, 1)); } catch (e) {}
  }

  async receiveFile(d, p) {
    const dir = this.getSaveDir();
    fs.mkdirSync(dir, { recursive: true });
    let name = String(p.body.filename || 'file').replace(/[\\/:*?"<>|]/g, '_');
    let f = path.join(dir, name);
    for (let k = 1; fs.existsSync(f); k++) f = path.join(dir, name.replace(/(\.[^.]*)?$/, ` (${k})$1`));
    this.log('开始接收 ' + name + ' ← ' + d.name);
    const t0 = Date.now();
    const extraHosts = [];
    try {
      const hid = this.hubIdOf(d.id);
      if (hid && this.hub) {
        const rh = this.hub.get(hid, 'reach', 'host');
        if (rh) extraHosts.push(rh);
        const chs = this.hub.get(hid, 'reach', 'channels');
        if (Array.isArray(chs)) for (const c of chs) if (c && c.ok && c.host) extraHosts.push(c.host);
        const tsIp = this.hub.get(hid, 'tailscale', 'ip');
        if (tsIp) extraHosts.push(tsIp);
      }
    } catch (e) {}
    try {
      const n = await this.sl.receivePayload(d, p, fs.createWriteStream(f), null, { extraHosts });
      const s = Math.max(1, Date.now() - t0) / 1000;
      this.log('收到 ' + path.basename(f) + '（' + (n / 1048576).toFixed(1) + ' MB，' + (n / 1048576 / s).toFixed(1) + ' MB/s）→ ' + dir);
      this.toast('收到 ' + path.basename(f), '来自 ' + d.name + ' · 存至 ' + dir, 'file://' + (MAC ? '' : '/') + f.replace(/\\/g, '/'));
      const voice = this.hub && this.hub.adapter && this.hub.adapter('voice');
      if (voice && typeof voice.onStarlinkFile === 'function') {
        try {
          const vr = voice.onStarlinkFile(f, { device: this.hubIdOf(d.id) || d.name || 'starlink', deviceName: d.name || '', size: n });
          if (vr && vr.queued) this.log('星链音频已自动加入录音转写：' + path.basename(f) + ' → 分类「' + vr.category + '」');
        } catch (ve) {
          this.log('星链音频自动转写入队失败：' + ve.message);
        }
      }
    } catch (e) {
      this.log('接收 ' + name + ' 失败：' + e.message);
      try { fs.unlinkSync(f); } catch (x) {}
    }
  }

  // ---------- 找电脑：响 30 秒 ----------
  ring(from) {
    if (this.headless) { this.log('无头主机收到找设备请求（来自 ' + from + '），已记录'); return; }
    this.toast('✨ ' + from + ' 在找这台电脑', '响铃 30 秒');
    if (MAC) return mac.ring(30);
    if (!WIN) return;
    const ps = "$p=New-Object System.Media.SoundPlayer 'C:\\Windows\\Media\\Alarm01.wav';$p.PlayLooping();Start-Sleep 30;$p.Stop()";
    const c = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    c.on('error', () => {});
  }

  toast(title, body, url, opts) {
    if (this.headless) return;
    if (MAC) return mac.notify(title, body, url, opts);
    if (!WIN) return;
    if (win && this.hub && this.hub.root && !(opts && opts.skipTray)) {
      const dataDir = path.join(this.hub.root, 'data');
      const hasActions = !!(opts && opts.actions && Object.keys(opts.actions).length);
      if (hasActions || win.trayAlive(dataDir)) {
        if (win.queueToast(title, body, url, opts, dataDir)) return;
      }
    }
    const xe = s => String(s).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
    let safeUrl = '';
    if (url) { try { safeUrl = encodeURI(String(url)); } catch (e) { safeUrl = String(url); } }
    const launch = safeUrl ? ` launch="${xe(safeUrl)}" activationType="protocol"` : '';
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

  // ---------- WebDAV 同步（按天加密，支持 Koofr / 坚果云 / Nextcloud / Alist 等） ----------
  koofrCfg() {
    return webdav.readCfg(this.hub.root);
  }
  chatKey() {
    const secret = (this.hub.cfg.beacon || {}).secret;
    if (!secret) throw new Error('config.beacon.secret 没设，没法加密');
    return crypto.scryptSync(String(secret), 'starry-chat-v1', 32);
  }
  dav(method, rel, body) {
    return webdav.dav(this.hub.root, method, rel, body);
  }
  async koofrPull(force = false) {
    if (!this.koofrCfg()) { this.koofr = { ok: false, msg: '未配置 WebDAV' }; return { ok: false, msg: this.koofr.msg, added: 0 }; }
    if (!force && this._koofrPullAt && Date.now() - this._koofrPullAt < 20000) {
      return { ok: true, throttled: true, msg: (this.koofr && this.koofr.msg) || '已同步', added: 0 };
    }
    if (this._koofrPulling) return this._koofrPulling;
    this._koofrPulling = (async () => {
      this._koofrPullAt = Date.now();
      const before = this.chat.length;
      await this.koofrInit();
      const added = Math.max(0, this.chat.length - before);
      return { ok: !!(this.koofr && this.koofr.ok), msg: (this.koofr && this.koofr.msg) || '', added };
    })().finally(() => { this._koofrPulling = null; });
    return this._koofrPulling;
  }
  async koofrInit() {
    if (!this.koofrCfg()) { this.koofr = { ok: false, msg: '未配置 WebDAV' }; return; }
    await webdav.ensureDirs(this.hub.root, ['群星', '群星/聊天']);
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
      } catch (e) { this.log('WebDAV 上 ' + day + ' 的聊天解不开：' + e.message); }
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
    if (!this.koofrCfg()) { this.koofr = { ok: false, msg: '未配置 WebDAV' }; this.push(); return; }
    const key = this.chatKey();
    const byDay = {};
    for (const m of this.chat) { const day = new Date(m.ts).toISOString().slice(0, 10); (byDay[day] = byDay[day] || []).push(m); }
    const days = Object.keys(byDay).sort().slice(-2);   // 只重传最近两天（之前的不会再变）
    for (const day of days) {
      await webdav.ensureDirs(this.hub.root, ['群星', '群星/聊天', '群星/聊天/' + day.slice(0, 7)]);
      const txt = byDay[day].map(m => JSON.stringify({ id: m.id, fromId: m.fromId, fromName: m.fromName, text: m.text, ts: m.ts })).join('\n') + '\n';
      const r = await this.dav('PUT', '群星/聊天/' + day.slice(0, 7) + '/' + day + '.jsonl.enc', this.encrypt(txt, key));
      if (r.status >= 300) throw new Error('PUT ' + r.status);
    }
    this.koofr = { ok: true, msg: '已同步', at: Date.now() };
    this.push();
  }

  /** 同步端到端加密 WebDAV 设备地址簿：发布本机最新 IP，并为离线已配对设备拉取最新 IP 后并发直连 */
  async syncPresence(force = false) {
    if (!this.presence || !this.sl || !this.presence.configured()) return { ok: false, skipped: true };
    const addrs = localAddrs();
    const self = this.hub && this.hub.devices && this.hub.devices.find(x => x.self);
    const selfTs = self && this.hub.get(self.id, 'tailscale', 'ip');
    if (selfTs && !addrs.includes(selfTs)) addrs.push(selfTs);
    await this.presence.publish({
      id: this.me.deviceId,
      name: this.me.name,
      type: this.me.type,
      tcpPort: this.sl.tcpPort || 1716,
      addrs,
      force
    }).catch(() => {});

    const offlineIds = this.sl.trust.all()
      .filter(e => !this.sl.connected(this.sl.devices.get(e.id)))
      .map(e => e.id);
    if (!offlineIds.length) return { ok: true, found: 0 };

    const hits = await this.presence.pullPeers(offlineIds, { force }).catch(() => []);
    for (const h of hits) {
      this.sl.trust.remember(h.id, h.addrs, h.tcpPort);
      const hid = this.hubIdOf(h.id);
      for (const ip of h.addrs) {
        this.sl.unicast.add(ip);
        if (hid && this.hub && this.hub.hint && !isTailscaleIp(ip)) this.hub.hint(hid, ip);
      }
      this.log(`云端加密地址簿发现 ${h.name} 最新地址（${h.addrs.slice(0, 2).join(', ')}），并发直连`);
      this.sl.raceDialDevice(h.id, h.addrs, h.tcpPort).catch(() => {});
    }
    if (hits.length) this.push();
    return { ok: true, found: hits.length };
  }

  // ---------- 给界面 ----------
  note() {
    const mine = new Set(localAddrs());   // 电脑自己的 KDE Connect（从本机 IP 连进来、没配对）不显示
    const devs = [...this.sl.devices.values()].filter(d => !(mine.has(d.address) && d.pair === 'none')).map(d => {
      const hid = this.hubIdOf(d.id) || d.hubId || null;
      const hd = hid && this.hub ? this.hub.device(hid) : null;
      const online = this.sl.connected(d);
      const via = online ? d.via : null;
      return { id: d.id, hubId: hid, name: d.name, type: d.type, role: d.role || 'standalone', address: d.address, via, viaLabel: via ? (VIA_LABEL[via] || via) : null, viaSerial: online ? (d.viaSerial || null) : null, v: d.protocolVersion,
        online, pair: d.pair, starry: d.incoming.includes(PRESENCE), canRing: d.incoming.includes(FIND),
        supportsClip: this.sl.supports(d, 'kdeconnect.clipboard'),
        lastClipSend: this.lastClipSend[d.id] || null, lastClipRecv: this.lastClipRecv[d.id] || null,
        routes: hd ? this.routesOf(hd, d) : null,
        key: d.pair === 'peer' || d.pair === 'us' ? this.sl.verifyKey(d) : '', battery: this.battery[d.id] || null };
    });
    return { me: { id: this.me.deviceId, name: this.me.name, port: this.sl.tcpPort, role: this.sl.nodeRole || 'standalone', relay: !!this.hostRelay }, devices: devs,
      ble: { state: this.ble.state, scanning: this.ble.scanning, lastAt: this.ble.lastAt, peers: Object.values(this.ble.peers) },
      discovery: { mdns: !!(this.sl && this.sl.mdns && this.sl.mdns.running), lanScan: this.sl ? this.sl.lanScanStats : null, presence: this.presence ? this.presence.status : null },
      chat: this.chat.slice(-60).map(m => ({ id: m.id, from: m.fromName, text: m.text, ts: m.ts, out: m.out, pending: m.pending.length })),
      koofr: this.koofr, log: this.logs.slice(-20), notifs: this.notifList(), notifPrefs: this.notifPrefs || { mode: 'all', otpAutoCopy: true }, saveDir: this.getSaveDir(), isDefaultSaveDir: !this.customSaveDir, commands: this.cmds };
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

  saveHubMap() { try { fs.writeFileSync(this.hubMapFile, JSON.stringify(this.savedHubMap, null, 1)); } catch (e) {} }

  /** 每台中台设备上挂一份：按 hubId / IP / 记忆映射对上群星链接里的设备（支持四条途径） */
  async probe() {
    this.refreshGateways();
    const uni = new Set(this.staticUnicast || []);
    for (const g of this._gws || []) uni.add(g);
    this.hookClip();
    const res = {};
    this.hubMap = {};
    let mapChanged = false;
    const adb = this.hub.adapter('adb');
    for (const hd of this.hub.devices) {
      if (hd.self) { res[hd.id] = { notifSync: this.notifSyncEnabled(hd.id) }; continue; }
      const rh = this.hub.get(hd.id, 'reach', 'host');
      if (rh) uni.add(rh);
      const wifiHost = adb && adb.wifiFor && adb.wifiFor(hd.id) ? adb.wifiFor(hd.id).replace(/:\d+$/, '') : null;
      const ips = [rh, this.hub.get(hd.id, 'tailscale', 'ip'), this.hub.get(hd.id, 'kde', 'ip'), wifiHost].filter(Boolean);
      const addrsOf = d => [d.address, ...(((d.pair === 'paired' && this.sl.trust.get(d.id)) || {}).addrs || [])].filter(Boolean);
      const savedId = this.savedHubMap[hd.id];
      const m = [...this.sl.devices.values()].filter(d =>
        d.hubId === hd.id
        || (savedId && d.id === savedId)
        || ((d.incoming.includes(PRESENCE) || d.pair === 'paired') && addrsOf(d).some(a => ips.includes(a)))
      );
      m.sort((x, y) => (this.sl.connected(y) - this.sl.connected(x)) || ((y.hubId === hd.id) - (x.hubId === hd.id)) || ((y.pair === 'paired') - (x.pair === 'paired')));
      if (m.length) {
        const d0 = m[0], online = this.sl.connected(d0);
        this.hubMap[hd.id] = d0.id;
        if (this.savedHubMap[hd.id] !== d0.id) { this.savedHubMap[hd.id] = d0.id; mapChanged = true; }
        // 星链拿到真实局域网 IP 后反哺给 reach（即使防火墙拦了 kdeScan，reach / clip / UI 也能立刻识别同局域网）
        if (online && d0.via === 'lan' && d0.address && !isTailscaleIp(d0.address) && this.hub && this.hub.hint) {
          this.hub.hint(hd.id, d0.address);
        }
        res[hd.id] = { id: d0.id, name: d0.name, role: d0.role || 'standalone', online, address: online ? d0.address : null, pair: d0.pair, key: this.requests[d0.id] || (d0.pair === 'us' ? this.sl.verifyKey(d0) : ''), via: online ? d0.via : null, viaLabel: online && d0.via ? (VIA_LABEL[d0.via] || d0.via) : null, supportsClip: this.sl.supports(d0, 'kdeconnect.clipboard'), lastClipSend: this.lastClipSend[d0.id] || null, lastClipRecv: this.lastClipRecv[d0.id] || null, notifSync: this.notifSyncEnabled(hd.id), routes: this.routesOf(hd, d0) };
      } else {
        res[hd.id] = { id: null, name: hd.name, online: false, pair: 'none', via: null, viaLabel: null, notifSync: this.notifSyncEnabled(hd.id), routes: this.routesOf(hd, null) };
      }
    }
    this.sl.unicast = uni;
    if (mapChanged) this.saveHubMap();
    for (const d of this.sl.devices.values()) try { this.hubCfg(d); } catch (e) { }
    try { this.onlineSync(); } catch (e) {}
    this.maintainRoutes().catch(() => {});
    this.keepAlive(res).catch(() => {});
    this.syncPresence(false).catch(() => {});
    res._note = this.note();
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
      if (hid.startsWith('_') || st.online) continue;
      const serial = adb.serialFor && adb.serialFor(hid);
      if (!serial || Date.now() - (this.kaAt[serial] || 0) < 120000) continue;
      this.kaAt[serial] = Date.now();
      const r = await adb.adb(['-s', serial, 'shell', 'pidof com.starry.link || su -c "am start-foreground-service -n com.starry.link/.android.LinkService" 2>&1'], { timeoutMs: 15000 });
      const out = String(r.out || '').trim();
      if (/^\d+/.test(out)) continue;   // 进程在（多半是被冻结了，拉不动）
      if (/Starting service/.test(out)) {
        this.log((st.name || hid) + ' 的群星链接没在运行，已用 adb 拉起');
        setTimeout(() => this.sl.announce(true), 4000);
      } else if (st.pair === 'paired') {
        this.log((st.name || hid) + ' 的群星链接没在运行，拉起失败：' + out.slice(0, 80));
      }
    }
  }

  /**
   * 收集所有已知群星设备的最新 IP（同局域网 + Tailscale），用于让手机/平板脱离电脑后仍能直接 P2P 互连。
   * 返回 { peers: [{ id, name, addrs }], allIps: [...] }
   */
  peerDirectory() {
    const peers = [];
    const allIps = new Set();
    const isGoodIp = ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip || '') && !ip.startsWith('127.');
    // 本机地址也算在内
    for (const ip of localAddrs()) if (/^(192\.168\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)) allIps.add(ip);
    for (const d of this.sl.devices.values()) {
      const hid = this.hubIdOf(d.id) || d.hubId;
      const tsIp = hid ? this.hub.get(hid, 'tailscale', 'ip') : null;
      const lanIp = hid ? this.hub.get(hid, 'reach', 'host') : null;
      const tr = this.sl.trust.get(d.id);
      const addrs = [...new Set([lanIp, d.address, tsIp, ...((tr && tr.addrs) || [])].filter(isGoodIp))].slice(0, 6);
      for (const ip of addrs) if (/^(192\.168\.|10\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)) allIps.add(ip);
      peers.push({ id: d.id, name: d.name, addrs, tcpPort: (tr && tr.tcpPort) || 1716 });
    }
    return { peers, allIps: [...allIps] };
  }

  /**
   * 同步对端地址并唤醒设备间直连（离电脑后手机 ↔ 手机 / 手机 ↔ 平板也能直接群星链接）：
   *  - 有 root 的设备：把各台设备最新局域网 + Tailscale IP 写进 link.xml 的 unicast 与 trusted/<peerId>.json 的 addrs，并拉起 LinkService
   *  - 非 root 的设备：确认群星链接在运行，并触发中台广播 + 通知
   */
  async meshSync() {
    const adb = this.hub.adapter('adb');
    const dir = this.peerDirectory();
    const out = [];
    if (adb && adb.serialFor) {
      for (const hd of this.hub.devices) {
        if (hd.self || !hd.adb) continue;
        const serial = adb.serialFor(hd.id);
        if (!serial) { out.push(`${hd.name}：未连 ADB（靠局域网广播 / 蓝牙互连）`); continue; }
        const selfSlId = (this.hubMap || {})[hd.id] || this.savedHubMap[hd.id] || '';
        const myIps = new Set([this.hub.get(hd.id, 'reach', 'host'), this.hub.get(hd.id, 'tailscale', 'ip')].filter(Boolean));
        const uniIps = dir.allIps.filter(ip => !myIps.has(ip));
        const rootChk = (await adb.adb(['-s', serial, 'shell', "su -c 'id -u' 2>/dev/null"], { timeoutMs: 6000 })).out.trim() === '0';
        if (rootChk) {
          // 同步最新对端 IP 到已配对设备的 trusted/*.json 和 link.xml 的 unicast
          const peerUpdates = dir.peers.filter(p => p.id && p.id !== selfSlId && p.addrs.length);
          const pyOrSh = [
            `U=${JSON.stringify(uniIps.join(','))}`,
            `cat > /data/local/tmp/starry_mesh.sh <<'EOF'`,
            `#!/system/bin/sh`,
            `PREF=/data/data/com.starry.link/shared_prefs/link.xml`,
            `TDIR=/data/data/com.starry.link/files/link/trusted`,
            `mkdir -p "$(dirname "$PREF")"`,
            `printf '<?xml version="1.0" encoding="utf-8" standalone="yes" ?>\\n<map>\\n    <string name="unicast">%s</string>\\n</map>\\n' "$1" > "$PREF"`,
            `UID=$(stat -c %u /data/data/com.starry.link 2>/dev/null || dumpsys package com.starry.link | grep -m1 userId= | sed 's/.*userId=\\([0-9]*\\).*/\\1/')`,
            `[ -n "$UID" ] && chown "$UID:$UID" "$PREF" 2>/dev/null`,
            `chmod 660 "$PREF" 2>/dev/null`,
            `EOF`,
            `su -c "sh /data/local/tmp/starry_mesh.sh $U"`
          ].join('\n');
          await adb.adb(['-s', serial, 'shell', pyOrSh], { timeoutMs: 10000 }).catch(() => {});
          // 更新已配对对端的 addrs（保留原有 cert 等字段，把最新局域网 / Tailscale IP 插到最前）
          for (const p of peerUpdates) {
            const f = `/data/data/com.starry.link/files/link/trusted/${p.id}.json`;
            const cur = (await adb.adb(['-s', serial, 'shell', `su -c 'cat ${f} 2>/dev/null'`], { timeoutMs: 5000 })).out.trim();
            if (!cur || !cur.startsWith('{')) continue;
            try {
              const obj = JSON.parse(cur);
              obj.addrs = [...new Set([...p.addrs, ...(obj.addrs || [])])].slice(0, 6);
              const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
              await adb.adb(['-s', serial, 'shell', `su -c 'echo "${b64}" | base64 -d > ${f} && chown $(stat -c %u:%g /data/data/com.starry.link) ${f}'`], { timeoutMs: 5000 }).catch(() => {});
            } catch (e) {}
          }
          // 重启 LinkService 让它立即读入最新 unicast & addrs 并连向所有已配对设备
          await adb.adb(['-s', serial, 'shell', 'su -c "am force-stop com.starry.link; sleep 0.5; am start-foreground-service -n com.starry.link/.android.LinkService"'], { timeoutMs: 12000 }).catch(() => {});
          out.push(`${hd.name}：已写入 ${uniIps.length} 个对端地址并重启星链服务（离电脑也能直接互连）`);
        } else {
          const pid = (await adb.adb(['-s', serial, 'shell', 'pidof com.starry.link'], { timeoutMs: 5000 })).out.trim();
          if (!/^\d+/.test(pid)) {
            await adb.adb(['-s', serial, 'shell', 'am start -n com.starry.link/com.starry.hub.MainActivity'], { timeoutMs: 8000 }).catch(() => {});
            out.push(`${hd.name}：已拉起群星链接（同 Wi-Fi / 热点 / Tailscale 下可与已配对设备直连）`);
          } else {
            out.push(`${hd.name}：群星链接运行中（pid ${pid}，已支持脱离电脑 P2P 直连）`);
          }
        }
      }
    }
    this.sl.announce(true);
    this.log('已执行设备间 P2P 互连同步');
    return out.length ? out.join('\n') : '已触发全局广播发现';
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
      // 通知：划掉 / 全部清掉（只清电脑上的显示，不动手机）
      notifDismiss: ({ sl, id }) => {
        const d = this.sl.devices.get(sl), m = this.notifs[sl];
        if (m) m.delete(id);
        if (d && this.sl.connected(d)) this.sl.send(d, packet(NREQ, { cancel: id }));
        this.push(); return '已划掉';
      },
      notifClear: () => { this.notifs = {}; this.push(); return '已清空（手机上的通知没动）'; },
      notifCopyOtp: ({ code, sl }) => {
        const c = String(code || '').trim();
        if (!c) throw new Error('验证码为空');
        const clip = this.hub && this.hub.adapter && this.hub.adapter('clip');
        if (clip) {
          if (clip.cur && clip.cur.text === c) clip.cur = null;
          clip.set(c, 'otp', sl ? { skipStarlinkId: sl } : undefined);
        }
        return '已复制并共享验证码 ' + c;
      },
      setNotifPrefs: ({ mode, otpAutoCopy }) => {
        this.notifPrefs = this.notifPrefs || { mode: 'all', otpAutoCopy: true };
        if (mode === 'all' || mode === 'important') this.notifPrefs.mode = mode;
        if (typeof otpAutoCopy === 'boolean') this.notifPrefs.otpAutoCopy = otpAutoCopy;
        this.saveNotifPrefs();
        this.push();
        return this.notifPrefs.mode === 'important' ? '已切换：仅弹私信与验证码（静默其他推送）' : '已切换：弹窗提醒全部通知';
      },
      setNotifSync: ({ device, on }) => {
        if (!device) throw new Error('缺少设备 id');
        this.notifSync = this.notifSync || {};
        this.notifSync[device] = !!on;
        this.saveNotifSync();
        if (!on && this.hubMap && this.hubMap[device]) delete this.notifs[this.hubMap[device]];
        this.push();
        if (this.hub && this.hub.poll) this.hub.poll().catch(() => {});
        const d = this.hub && this.hub.device && this.hub.device(device);
        const nm = (d && d.name) || device;
        return (on ? '已开启 ' : '已关闭 ') + nm + ' 的全设备通知同步';
      },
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
      shareText: ({ id, device, text }) => {
        const d = need(id, device), body = String(text || '');
        if (!this.sl.send(d, packet(SHARE, { text: body }))) throw new Error('不在线');
        this.toast('✓ 已发送文字 → ' + d.name, preview(body));
        return '已发给 ' + d.name;
      },
      setSaveDir: ({ dir }) => {
        const v = String(dir || '').trim();
        if (v) fs.mkdirSync(v, { recursive: true });
        this.customSaveDir = v;
        this.saveSaveDir();
        this.push();
        return v ? ('接收路径已设为 ' + v) : ('已恢复默认路径：' + this.defaultSaveDir());
      },
      pickSaveDir: async () => {
        if (WIN) {
          const ps = "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='选择群星接收文件保存目录'; $d.SelectedPath=$env:STARRY_CUR_DIR; if($d.ShowDialog() -eq 'OK'){ [Console]::Out.Write($d.SelectedPath) }";
          const picked = await new Promise((res, rej) => {
            const c = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { windowsHide: false, env: Object.assign({}, process.env, { STARRY_CUR_DIR: this.getSaveDir() }) });
            let out = ''; c.stdout.on('data', b => out += b.toString('utf8'));
            c.on('error', rej); c.on('close', () => res(out.trim()));
          });
          if (!picked) return '已取消选择';
          fs.mkdirSync(picked, { recursive: true });
          this.customSaveDir = picked; this.saveSaveDir(); this.push();
          return '接收路径已设为 ' + picked;
        }
        if (MAC) {
          const picked = await new Promise((res, rej) => {
            const c = spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择群星接收文件保存目录")']);
            let out = ''; c.stdout.on('data', b => out += b.toString('utf8'));
            c.on('error', rej); c.on('close', () => res(out.trim()));
          });
          if (!picked) return '已取消选择';
          fs.mkdirSync(picked, { recursive: true });
          this.customSaveDir = picked; this.saveSaveDir(); this.push();
          return '接收路径已设为 ' + picked;
        }
        throw new Error('当前系统请直接输入路径设置');
      },
      sendClipboard: ({ id, device }) => {
        const d = need(id, device), clip = this.hub.adapter('clip'), t = clip && clip.cur && clip.cur.text;
        if (!t) throw new Error('电脑剪贴板是空的');
        if (!this.sl.send(d, packet('kdeconnect.clipboard', { content: t }))) throw new Error('不在线');
        return '已把电脑剪贴板发给 ' + d.name;
      },
      shareFile: ({ id, device, file }) => this.actions().sendFile({ id: need(id, device).id, file }),
      chat: ({ text }) => this.sendChat(text),
      announce: () => { this.sl.announce(true); this.syncPresence(true).catch(() => {}); return '已触发多路广播、mDNS、子网快扫与云端地址簿发现'; },
      scanLan: async () => {
        const found = await this.sl.scanLanFallback({ full: true, force: true });
        return found.length ? `局域网 1716 快扫发现 ${found.length} 台：${found.join('、')}` : '局域网 1716 快扫完成（无新增离线设备响应）';
      },
      presenceSync: async () => {
        const r = await this.syncPresence(true);
        return r.skipped ? '未配置 WebDAV 或口令，跳过云端地址簿' : `云端加密地址簿已同步（发现 ${r.found || 0} 台离线设备最新地址）`;
      },
      meshSync: async () => { this.syncPresence(true).catch(() => {}); return this.meshSync(); },
      bleReport: async ({ state, scanning, peers } = {}) => {
        if (state) this.ble.state = String(state);
        if (scanning !== undefined) this.ble.scanning = !!scanning;
        this.ble.lastAt = Date.now();
        let added = 0;
        for (const p of Array.isArray(peers) ? peers : []) {
          const ip = String((p && p.ip) || '').trim();
          const port = +((p && p.port) || 1716);
          const tag = String((p && p.tag) || ip);
          if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) || port < 1 || port > 65535) continue;
          const prev = this.ble.peers[tag];
          this.ble.peers[tag] = { ip, port, tag, at: +(p && p.at) || Date.now() };
          if (!prev || prev.ip !== ip || prev.port !== port) {
            added++;
            this.log('蓝牙发现设备：' + ip + ':' + port + (tag && tag !== ip ? '（' + tag + '）' : ''));
          }
          if (this.staticUnicast) this.staticUnicast.add(ip);
          this.sl.unicast.add(ip);
          this.sl.connectTo(ip, port, null).catch(() => {});
        }
        if (added) { try { this.onlineSync(); } catch (e) {} }
        this.push();
        return { ok: true, state: this.ble.state, scanning: this.ble.scanning, count: Object.keys(this.ble.peers).length };
      },
      connectVia: async ({ device, id, via }) => {
        const hid = device || (id && this.hubIdOf(id));
        if (!hid) throw new Error('请指定中台设备（先把设备加入群星）');
        const msg = await this.connectVia(hid, via, { forceReplace: true });
        this.hub.poll().catch(() => {});
        return msg;
      },
      testRoutes: async ({ device, id }) => {
        const hid = device || (id && this.hubIdOf(id));
        if (!hid) throw new Error('请指定中台设备');
        return this.testRoutes(hid);
      },
      koofrPull: async ({ force } = {}) => this.koofrPull(!!force),
      koofrSync: async () => { await this.koofrSync(); return this.koofr.msg; },
      sendFile: async ({ id, device, file }) => {
        const d = need(id, device);
        const st = fs.statSync(file);
        const n = await this.sl.sendPayload(d, packet(SHARE, { filename: path.basename(file), numberOfFiles: 1, totalPayloadSize: st.size }), fs.createReadStream(file), st.size);
        const mb = (n / 1048576).toFixed(1) + ' MB';
        this.log('发送 ' + path.basename(file) + ' → ' + d.name + '：完成');
        this.toast('✓ 已发送 ' + path.basename(file), '发往 ' + d.name + '（' + mb + '）');
        return '已发送 ' + mb;
      },
    };
  }
  /** 收到 Windows BLE v2 加密广播解密出的局域网 IP + 端口 → 同步写入 ble 状态并主动直连 */
  onBleDiscovered(ip, port, shortId, rssi) {
    if (!this.sl || !ip || !port) return false;
    const tag = String(shortId || ip);
    this.ble.state = 'poweredOn';
    this.ble.scanning = true;
    this.ble.lastAt = Date.now();
    this.ble.peers[tag] = { ip, port, tag, at: Date.now() };
    if (this.staticUnicast) this.staticUnicast.add(ip);
    this.sl.unicast.add(ip);
    for (const d of this.sl.devices.values()) {
      if (this.sl.connected(d) && d.address === ip) return false;
    }
    this.log(`蓝牙加密发现 ${ip}:${port}（id=${tag}，${rssi ?? '?'} dBm），主动尝试直连`);
    this.sl.connectTo(ip, port, null, { via: 'lan' }).catch(() => {});
    this.push();
    return true;
  }
}
module.exports = StarlinkAdapter;
