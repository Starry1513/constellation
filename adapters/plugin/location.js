// 能力：location（每台设备在哪）。来源按精度从高到低：
//   1. 群星信标 App 主动上报（GPS/网络定位，实时；经 Tailscale 在外面也能报）—— POST /api/beacon
//   2. 本机电脑：Windows 定位服务（Wi-Fi 定位，5 分钟一次；需要在 Windows 设置里打开"定位"）
//   3. adb 连着的安卓设备：dumpsys location 里系统最后一次定位（系统会打码到小数点后两位 ≈ 1 公里，只当兜底）
// 最后位置和轨迹存在 data/locations.json，设备离线也能看到它最后在哪。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const fs = require('fs');
const path = require('path');

const WIN = process.platform === 'win32';
const TRAIL = 120; // 每台设备保留最近多少个轨迹点

class LocationAdapter extends Adapter {
  constructor() { super('location', ['location']); this.pcAt = 0; this.adbAt = {}; }

  async init(hub) {
    this.hub = hub;
    this.file = path.join(hub.root, 'data', 'locations.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = {}; }
    this.saveSoon = null;
  }

  // 记一个位置。精度更差且很新的旧点不被覆盖（避免 1 公里的粗略点盖掉刚收到的 GPS 点）
  put(devId, p) {
    if (!isFinite(p.lat) || !isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) return false;
    const cur = this.db[devId] = this.db[devId] || { trail: [] };
    const last = cur.last;
    p.at = p.at || Date.now();
    if (last && p.at - last.at < 10 * 60000 && (p.acc || 9e9) > (last.acc || 9e9) * 3 && last.src !== p.src) return false;
    cur.last = p;
    const t = cur.trail, prev = t[t.length - 1];
    if (!prev || dist(prev, p) > Math.max(15, (p.acc || 0) / 2) || p.at - prev.at > 10 * 60000) {
      t.push({ lat: +p.lat.toFixed(6), lon: +p.lon.toFixed(6), acc: p.acc ? Math.round(p.acc) : null, at: p.at });
      if (t.length > TRAIL) t.splice(0, t.length - TRAIL);
    }
    clearTimeout(this.saveSoon);
    this.saveSoon = setTimeout(() => { try { fs.writeFileSync(this.file, JSON.stringify(this.db)); } catch (e) {} }, 3000);
    return true;
  }

  // 信标 App 推来的位置（签名已在 hub 里校验过）
  fromBeacon(devId, b) {
    if (b.lat == null || b.lon == null) return false;
    const ok = this.put(devId, { lat: +b.lat, lon: +b.lon, acc: b.acc != null ? +b.acc : null, speed: b.speed != null ? +b.speed : null,
      bearing: b.bearing != null ? +b.bearing : null, src: b.provider ? '信标 · ' + b.provider : '信标', at: +b.fixAt || Date.now() });
    if (ok) this.hub.poll().catch(() => {}); // 有新位置立刻推给界面
    return ok;
  }

  async pcLocation() {
    if (!WIN || Date.now() - this.pcAt < 5 * 60000) return;
    this.pcAt = Date.now();
    const ps = "Add-Type -AssemblyName System.Device; $w=New-Object System.Device.Location.GeoCoordinateWatcher('High'); $w.Start();" +
      "$t=0; while(($w.Status -ne 'Ready' -or $w.Position.Location.IsUnknown) -and $t -lt 60){Start-Sleep -Milliseconds 250;$t++};" +
      "$l=$w.Position.Location; if(-not $l.IsUnknown){'{0},{1},{2}' -f $l.Latitude,$l.Longitude,$l.HorizontalAccuracy} else {'unknown '+$w.Permission+' '+$w.Status}; $w.Stop()";
    const r = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 30000 });
    const m = r.out.trim().match(/^(-?[\d.]+),(-?[\d.]+),([\d.]+)/m);
    const self = this.hub.devices.find(d => d.self);
    if (m && self) this.put(self.id, { lat: +m[1], lon: +m[2], acc: +m[3], src: 'Windows 定位' });
    else this.pcNote = r.out.trim().slice(0, 80) || '拿不到';
  }

  async adbLocations() {
    const adb = this.hub.adapter('adb');
    if (!adb) return;
    for (const d of this.hub.devices) {
      const serial = adb.serialFor(d.id);
      if (!serial || Date.now() - (this.adbAt[d.id] || 0) < 2 * 60000) continue;
      const last = this.db[d.id] && this.db[d.id].last;
      if (last && /信标/.test(last.src) && Date.now() - last.at < 10 * 60000) continue; // 信标在报就不用粗略的
      this.adbAt[d.id] = Date.now();
      const r = await run(this.hub.tool('adb'), ['-s', serial, 'shell', 'dumpsys location | grep -m1 "last location=Location"'], { timeoutMs: 10000 });
      // last location=Location[network -33.91****,151.21**** hAcc=45.16 et=+44m34s ...]
      const m = r.out.match(/Location\[(\w+) (-?[\d.]+)\**,(-?[\d.]+)\**(?: hAcc=([\d.]+))?(?: et=\+((?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)(\d+ms)?)?/);
      if (!m) continue;
      const masked = /\*/.test(r.out);
      this.put(d.id, { lat: +m[2], lon: +m[3], acc: Math.max(+(m[4] || 0), masked ? 1000 : 0), src: '系统最后定位' + (masked ? '（粗略）' : ''), at: Date.now() });
    }
  }

  async probe() {
    // 定位读取都在后台跑，不拖慢轮询
    if (!this.busy) this.busy = Promise.all([this.pcLocation().catch(() => {}), this.adbLocations().catch(() => {})]).finally(() => { this.busy = null; });
    const res = {};
    for (const [id, v] of Object.entries(this.db)) if (v.last) res[id] = Object.assign({}, v.last, { trail: v.trail });
    if (this.pcNote) res._note = { pc: this.pcNote };
    return res;
  }

  actions() {
    return {
      clearTrail: async ({ device }) => { if (this.db[device]) this.db[device].trail = []; return '已清空轨迹'; }
    };
  }
}

function dist(a, b) {
  const R = 6371000, r = x => x * Math.PI / 180;
  const dLat = r(b.lat - a.lat), dLon = r(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

module.exports = LocationAdapter;
