// 能力：shine（群星闪耀）。在电脑上常驻 shine/starry_shine.py：BLE 广播"我在这"+ 扫描别的群星设备，
// 发现新星（或离开 15 分钟后回来）就弹 Windows 通知「群星闪耀 ✨」。安卓端是 com.starry.shine（源码 D:\android\starry_shine）。
// 第一次启动会自动建 shine/.venv 并装 bleak、winotify。日志 shine/shine.log，发现记录 shine/shine_events.jsonl。
const Adapter = require('../../lib/adapter');
const { run, exists } = require('../../lib/run');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

class ShineAdapter extends Adapter {
  constructor() { super('shine', ['presence']); this.proc = null; this.status = '未启动'; this.peers = {}; this.lines = []; this.stopped = false; this.lastBleDial = {}; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'shine');
    this.py = path.join(this.dir, '.venv', process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python');
    this.name = (hub.cfg.shine && hub.cfg.shine.name) || 'msi';
    this.rssi = (hub.cfg.shine && hub.cfg.shine.rssi) || -85;
    if (process.platform === 'win32') setTimeout(() => this.start().catch(e => { this.status = '启动失败：' + e.message; }), 2000);
    else if (process.platform === 'darwin') this.status = 'Mac 原生 CoreBluetooth 扫描中';
  }

  log(s) {
    this.lines.push(s); if (this.lines.length > 40) this.lines.shift();
    try { fs.appendFileSync(path.join(this.dir, 'shine.log'), new Date().toISOString() + ' ' + s + '\n'); } catch (e) {}
  }

  async ensureEnv() {
    if (!exists(this.py)) {
      this.status = '建立 Python 环境';
      const r = await run('py', ['-3.12', '-m', 'venv', path.join(this.dir, '.venv')], { timeoutMs: 180000 });
      if (!exists(this.py)) throw new Error('建 venv 失败：' + r.out.slice(-200));
    }
    const chk = await run(this.py, ['-c', 'import bleak, winotify, winrt.windows.devices.bluetooth.advertisement, winrt.windows.storage.streams'], { timeoutMs: 60000 });
    if (chk.code !== 0) {
      this.status = '安装 bleak / winotify';
      const r = await run(this.py, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', 'bleak', 'winotify',
        'winrt-Windows.Devices.Bluetooth.Advertisement', 'winrt-Windows.Storage.Streams'], { timeoutMs: 600000 });
      this.log('pip: ' + r.code + ' ' + r.out.slice(-300));
      if (r.code !== 0) throw new Error('pip 失败');
    }
  }

  async start() {
    if (this.proc) return { ok: true, already: true };
    this.stopped = false;
    await this.ensureEnv();
    const secret = String(((this.hub && this.hub.cfg && this.hub.cfg.beacon) || {}).secret || '');
    const sl = this.hub && this.hub.adapter('starlink');
    const tcpPort = (sl && sl.sl && sl.sl.tcpPort) ? sl.sl.tcpPort : 1716;
    const args = [path.join(this.dir, 'starry_shine.py'), '--name', this.name, '--rssi', String(this.rssi), '--tcp-port', String(tcpPort)];
    const env = Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      STARRY_PARENT_PIPE: '1',
      STARRY_BLE_SECRET: secret,
    });
    const p = this.proc = spawn(this.py, args,
      { cwd: this.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    this.status = '运行中';
    if (sl && sl.ble) {
      sl.ble.state = 'poweredOn';
      sl.ble.scanning = true;
      sl.ble.lastAt = Date.now();
    }
    if (!this.exitHook) { this.exitHook = true; process.on('exit', () => { try { this.proc && this.proc.kill(); } catch (e) {} }); }
    const onLine = (buf) => String(buf).split(/\r?\n/).filter(Boolean).forEach(l => {
      if (l.startsWith('BLE_V2 ')) {
        try {
          const info = JSON.parse(l.slice(7));
          this.onBleV2(info);
        } catch (e) { this.log('BLE_V2 解析失败：' + e.message); }
        return;
      }
      this.log(l);
      const m = l.match(/发现 (.+?)（(.+?)） (-?\d+) dBm/);
      if (m) this.peers[m[1]] = { name: m[1], type: m[2], rssi: +m[3], ts: Date.now() };
      if (/^广播:/.test(l)) this.adv = l.replace(/^广播:\s*/, '');
    });
    p.stdout.on('data', onLine); p.stderr.on('data', onLine);
    p.on('exit', (code) => {
      this.proc = null; this.status = '已退出 ' + code; this.log('exit ' + code);
      if (!this.stopped) setTimeout(() => this.start().catch(() => {}), 30000);
    });
    p.on('error', (e) => { this.status = '启动失败：' + e.message; });
    return { ok: true };
  }

  stop() { this.stopped = true; if (this.proc) { try { this.proc.kill(); } catch (e) {} } return { ok: true }; }

  async probe() {
    const now = Date.now();
    for (const k of Object.keys(this.peers)) if (now - this.peers[k].ts > 15 * 60 * 1000) delete this.peers[k];
    return { _note: { running: !!this.proc, status: this.status, adv: this.adv || '', peers: Object.values(this.peers), log: this.lines.slice(-8) } };
  }

  /** 处理解密成功的 BLE v2 广播（Windows Python 扫描器或 Mac CoreBluetooth 上报共用） */
  onBleV2({ ip, port, id, rssi } = {}) {
    if (!ip || !port) return { ok: false, error: '缺少 ip/port' };
    const p = Number(port) | 0;
    if (p <= 0 || p > 65535) return { ok: false, error: '无效 port' };
    const key = String(id || ip);
    const now = Date.now();
    this.peers['v2:' + key] = { name: `${ip}:${p}`, type: 'BLE加密', id: key, ip, port: p, rssi: Number(rssi) || -100, ts: now };
    const dialKey = `${ip}:${p}`;
    const throttled = now - (this.lastBleDial[dialKey] || 0) < 15000;
    if (!throttled) {
      this.lastBleDial[dialKey] = now;
      this.log(`BLE v2 加密发现 ${ip}:${p}（id=${key}，${rssi ?? '?'} dBm）`);
      const sl = this.hub && this.hub.adapter('starlink');
      if (sl && typeof sl.onBleDiscovered === 'function') {
        sl.onBleDiscovered(ip, p, key, rssi);
      }
    }
    return { ok: true, ip, port: p, id: key, throttled };
  }

  actions() {
    return {
      start: () => this.start(),
      stop: () => this.stop(),
      restart: async () => { this.stop(); await new Promise(r => setTimeout(r, 1500)); return this.start(); },
      reportBle: (args) => this.onBleV2(args || {}),
    };
  }

  // hub 退出（改代码重启）时把子进程一起关掉，避免重复广播
  dispose() { this.stop(); }
}
module.exports = ShineAdapter;
