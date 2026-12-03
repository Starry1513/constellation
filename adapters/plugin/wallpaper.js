// 能力：wallpaper —— 平板「群星视频壁纸」的电脑端。
// 平板上不再录屏：电脑把 Steam 创意工坊里的 Wallpaper Engine 壁纸变成视频推过去。
//   · 视频壁纸：直接取 mp4（太长的截 60 秒 + 首尾淡化成无缝循环，缩到平板分辨率，HEVC）
//   · 场景 / 网页壁纸：让 WE 在一个窗口里渲染，ffmpeg 用 Windows 窗口捕获（gfxcapture，窗口被挡住也能抓）抓下来，
//     首尾淡化成无缝循环，显卡 HEVC 编码。竖屏、横屏各一份，平板转屏自动换。
// 和平板之间只走 adb（不用口令）：
//   平板 App 写 files/pcreq.txt（"<id> <序号>"）→ 这里每几秒读一次 → 转好推到 files/videos/ → 改 files/current.txt
//   进度写 files/pcstatus.json；壁纸库目录 + 缩略图推到 files/pc/（index.json、thumbs/<id>.jpg）
// 结果缓存在 data/wallpaper/out/，同一张第二次秒换。
// 下载模式（App 1.4+，平板和 X9U 都能用）：App 在电脑库里勾选 → files/picks.txt（一行一个 id）→ 这里按"原比例"转
//   （视频保留原画面比例，长边 ≤3840；场景按 16:9 渲染）→ 推到 files/videos/<id>.mp4，不改 current.txt、不删旧的；
//   App 里自己拖动缩放选显示区域（videos/<id>.pos）。缓存 out/<id>.n.mp4。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WIN = process.platform === 'win32';
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } };
const isFile = p => { try { return fs.statSync(p).isFile(); } catch (e) { return false; } };
const size = p => { try { return fs.statSync(p).size; } catch (e) { return 0; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const APP = '/sdcard/Android/data/com.starry.wallpaper/files';
const DEV = 'pad';                 // 老的"点一下就换上"（pcreq.txt）只给这台平板
const DEVS = ['pad', 'x9'];        // 读 picks.txt 下载列表、推壁纸库目录的设备（config.json 里的设备 id）
const NMAX = 3840;                 // 下载模式：视频长边上限
const SCENE_W = 1920, SCENE_H = 1080;   // 下载模式：场景按 16:9 渲染（2560×1440 比屏幕大时 WE 窗口抓不到）
const LOOP = 30;                   // 场景壁纸的循环长度（秒）
const VMAX = 60;                   // 视频壁纸超过这么长就截断
const KEEP = 8;                    // 平板上最多留几个视频

class WallpaperAdapter extends Adapter {
  constructor() { super('wallpaper', ['wallpaper']); this.queue = []; this.job = null; this.lastReq = null; this.done = []; this.idxAts = {}; this.hashes = {}; this.fails = {}; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'data', 'wallpaper');
    this.out = path.join(this.dir, 'out'); this.sync = path.join(this.dir, 'pcsync'); this.thumbs = path.join(this.sync, 'thumbs');
    for (const d of [this.out, this.thumbs]) fs.mkdirSync(d, { recursive: true });
    this.stateFile = path.join(this.dir, 'state.json');
    try { const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); this.lastReq = s.lastReq || null; this.hashes = s.hashes || {}; } catch (e) { }
    this.ready = this.detect().catch(e => { this.env = { error: e.message }; });
    this.timer = setInterval(() => this.tick().catch(e => this.note('出错：' + e.message)), 4000);
  }
  save() { try { fs.writeFileSync(this.stateFile, JSON.stringify({ lastReq: this.lastReq, hashes: this.hashes })); } catch (e) { } }
  note(s) { this.msg = s; }

  // ---------- 本机环境 ----------
  async detect() {
    const env = { win: WIN };
    if (!WIN) { this.env = env; return env; }
    const reg = async (key, val) => { const r = await run('reg.exe', ['query', key, '/v', val]); const m = r.out.match(new RegExp(val + '\\s+REG_\\w+\\s+(.+)')); return m ? m[1].trim() : null; };
    let steam = (await reg('HKCU\\Software\\Valve\\Steam', 'SteamPath')) || (await reg('HKLM\\SOFTWARE\\WOW6432Node\\Valve\\Steam', 'InstallPath'));
    const libs = new Set();
    if (steam) {
      steam = path.resolve(steam.replace(/\//g, '\\')); libs.add(steam);
      try { for (const m of fs.readFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8').matchAll(/"path"\s+"([^"]+)"/g)) libs.add(path.resolve(m[1].replace(/\\\\/g, '\\'))); } catch (e) { }
    }
    const lower = new Map(); for (const l of libs) lower.set(l.toLowerCase(), l);
    env.workshop = [];
    for (const l of lower.values()) {
      const we = path.join(l, 'steamapps', 'common', 'wallpaper_engine'); if (!env.we && isFile(path.join(we, 'wallpaper64.exe'))) env.we = we;
      const ws = path.join(l, 'steamapps', 'workshop', 'content', '431960'); if (isDir(ws)) env.workshop.push(ws);
    }
    env.ffmpeg = await this.ensureFfmpeg();
    this.env = env;
    return env;
  }

  // ffmpeg：BtbN 的 Windows 8.1 版（要 gfxcapture 窗口捕获 + NVENC；开发版要求的显卡驱动太新）
  async ensureFfmpeg() {
    const dir = path.join(path.dirname(this.hub.root), 'tools', 'ffmpeg');
    const pick = () => { try { const ds = fs.readdirSync(dir).filter(d => /^ffmpeg-n\d/.test(d)).sort().reverse(); for (const d of ds) { const f = path.join(dir, d, 'bin', 'ffmpeg.exe'); if (isFile(f)) return f; } } catch (e) { } return null; };
    let f = pick(); if (f) return f;
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'ff.zip');
    const ps = `$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-n8.1-latest-win64-gpl-8.1.zip' -OutFile '${zip}'; Expand-Archive -Force '${zip}' '${dir}'; Remove-Item '${zip}'`;
    await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeoutMs: 600000 });
    return pick();
  }
  ff(args, t) { return run(this.env.ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y'].concat(args), { timeoutMs: (t || 300) * 1000 }); }
  probeDur(f) { return run(this.env.ffmpeg.replace(/ffmpeg\.exe$/, 'ffprobe.exe'), ['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-of', 'json', f]).then(r => { try { const j = JSON.parse(r.out); const s = (j.streams || []).find(x => x.width) || {}; return { dur: +j.format.duration || 0, w: s.width || 0, h: s.height || 0 }; } catch (e) { return { dur: 0, w: 0, h: 0 }; } }); }

  // ---------- 壁纸库 ----------
  library() {
    if (this.lib && Date.now() - this.libAt < 600000) return this.lib;
    const items = {};
    for (const ws of (this.env && this.env.workshop) || []) {
      let ids = []; try { ids = fs.readdirSync(ws); } catch (e) { }
      for (const id of ids) {
        if (items[id]) continue;
        const d = path.join(ws, id); let pj;
        try { pj = JSON.parse(fs.readFileSync(path.join(d, 'project.json'), 'utf8')); } catch (e) { continue; }
        const type = String(pj.type || '').toLowerCase();
        if (!['video', 'scene', 'web'].includes(type)) continue;
        const prev = pj.preview && isFile(path.join(d, pj.preview)) ? pj.preview : (fs.readdirSync(d).find(n => /^preview\./i.test(n)) || null);
        items[id] = { id, dir: d, type, title: String(pj.title || id).trim(), file: pj.file || null, preview: prev, tags: pj.tags || [], mtime: (() => { try { return fs.statSync(d).mtimeMs; } catch (e) { return 0; } })() };
      }
    }
    this.lib = items; this.libAt = Date.now();
    return items;
  }

  // 缩略图 + index.json，有变化才推到平板
  async pushIndex(serial, dev) {
    const lib = this.library();
    const list = Object.values(lib).sort((a, b) => b.mtime - a.mtime).map(i => ({ id: i.id, title: i.title, type: i.type, cached: isFile(path.join(this.out, i.id + '.p.mp4')) }));
    for (const i of Object.values(lib)) {
      const t = path.join(this.thumbs, i.id + '.jpg');
      if (!i.preview || isFile(t)) continue;
      await this.ff(['-i', path.join(i.dir, i.preview), '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', t], 30);
    }
    const body = JSON.stringify({ ts: Date.now(), items: list });
    const hash = crypto.createHash('md5').update(body.replace(/"ts":\d+,/, '')).digest('hex');
    if (hash === this.hashes[dev]) return;
    fs.writeFileSync(path.join(this.sync, 'index.json'), body);
    const adb = this.hub.adapter('adb');
    await this.sh(serial, 'rm -rf /data/local/tmp/starrywp_pc; mkdir -p /data/local/tmp/starrywp_pc');
    const r = await adb.adb(['-s', serial, 'push', this.sync + path.sep + '.', '/data/local/tmp/starrywp_pc/'], { timeoutMs: 600000 });
    if (r.code === 0) {
      const c = await this.su(serial, `mkdir -p ${APP}/pc && cp -r /data/local/tmp/starrywp_pc/. ${APP}/pc/ && chmod -R a+rwX ${APP}/pc && chown -R $(stat -c %u:%g /data/media/0/Android/data/com.starry.wallpaper/files) /data/media/0/Android/data/com.starry.wallpaper/files/pc && rm -rf /data/local/tmp/starrywp_pc && echo OK`, 120);
      if (/OK/.test(c.out)) { this.hashes[dev] = hash; this.save(); }
    }
  }

  sh(serial, cmd, t) { return this.hub.adapter('adb').adb(['-s', serial, 'shell', cmd], { timeoutMs: (t || 20) * 1000 }); }
  su(serial, cmd, t) { return this.sh(serial, `su -c '${cmd.replace(/'/g, `'\\''`)}'`, t); }

  async status(serial, o) {
    this.job = Object.assign(this.job || {}, o);
    const s = JSON.stringify(Object.assign({ ts: Date.now(), queue: this.queue.length }, this.job, o));
    await this.su(serial, `echo '${s.replace(/'/g, '')}' > ${APP}/pcstatus.t && mv ${APP}/pcstatus.t ${APP}/pcstatus.json && chmod 666 ${APP}/pcstatus.json`).catch(() => { });
  }

  // ---------- 主循环 ----------
  async tick() {
    await this.ready;
    if (!this.env || !this.env.ffmpeg || this.busy) return;
    const adb = this.hub.adapter('adb'); if (!adb) return;
    this.busy = true;
    try {
      const live = DEVS.map(dev => ({ dev, serial: adb.serialFor(dev) })).filter(d => d.serial);
      if (!live.length) { this.note('平板 / X9U 的 adb 都没连上'); return; }
      this.note('');
      for (const { dev, serial } of live) {
        // 老的"点一下换上"：只认平板最新点的那张
        if (dev === DEV) {
          const r = await this.sh(serial, `cat ${APP}/pcreq.txt 2>/dev/null`);
          const req = (r.out || '').trim();
          if (req && req !== this.lastReq) {
            this.lastReq = req; this.save();
            const id = req.split(/\s+/)[0];
            if (/^\d+$/.test(id)) { this.queue = this.queue.filter(q => q.mode !== 'fit'); this.queue.unshift({ dev, id, mode: 'fit' }); }
          }
        }
        // 下载列表：picks.txt 里有、videos/ 里还没有的
        const r = await this.sh(serial, `cat ${APP}/picks.txt 2>/dev/null; echo ::; ls ${APP}/videos 2>/dev/null`);
        const [pk, ls] = String(r.out || '').split('::');
        const have = new Set((ls || '').split(/\s+/).filter(n => /^\d+\.mp4$/.test(n)).map(n => n.slice(0, -4)));
        for (const id of (pk || '').split(/\s+/).filter(x => /^\d+$/.test(x))) {
          if (have.has(id) || (this.fails[dev + id] || 0) >= 2) continue;
          if (!this.queue.some(q => q.dev === dev && q.id === id)) this.queue.push({ dev, id, mode: 'native' });
        }
      }
      if (this.queue.length) {
        const q = this.queue.shift(); const d = live.find(x => x.dev === q.dev);
        if (d) {
          try { await this.convert(d.serial, q.id, q.mode); delete this.fails[q.dev + q.id]; }
          catch (e) { this.fails[q.dev + q.id] = (this.fails[q.dev + q.id] || 0) + 1; await this.status(d.serial, { id: q.id, state: 'error', msg: String(e.message).slice(0, 200) }); }
        }
      } else {
        for (const { dev, serial } of live) {
          if (this.idxAts[dev] && Date.now() - this.idxAts[dev] < 60000) continue;
          this.idxAts[dev] = Date.now(); await this.pushIndex(serial, dev);
        }
      }
    } finally { this.busy = false; }
  }

  async convert(serial, id, mode) {
    if (mode === 'native') return this.download(serial, id);
    const it = this.library()[id]; if (!it) throw new Error('电脑上找不到这张壁纸（' + id + '）');
    const P = path.join(this.out, id + '.p.mp4'), Lf = path.join(this.out, id + '.l.mp4');
    this.job = { id, title: it.title, type: it.type };
    if (!isFile(P)) {
      if (it.type === 'video') await this.fromVideo(serial, it, P);
      else await this.fromScene(serial, it, P, Lf);
    }
    await this.status(serial, { state: 'push', pct: 95, msg: '传到平板' });
    const dst = `${APP}/videos/${id}.mp4`, dstL = `${APP}/videos/${id}.land.mp4`;
    const adb = this.hub.adapter('adb');
    const T = '/data/local/tmp/starrywp_' + id;
    let r = await adb.adb(['-s', serial, 'push', P, T + '.mp4'], { timeoutMs: 600000 }); if (r.code !== 0) throw new Error('推送失败：' + r.out.slice(-150));
    if (isFile(Lf)) await adb.adb(['-s', serial, 'push', Lf, T + '.land.mp4'], { timeoutMs: 600000 });
    await this.su(serial, `mkdir -p ${APP}/videos && cd ${APP}/videos && rm -f ${id}.land.mp4 && mv ${T}.mp4 ${id}.mp4; [ -f ${T}.land.mp4 ] && mv ${T}.land.mp4 ${id}.land.mp4; chmod 666 *.mp4; [ -s ../picks.txt ] || ls -t *.mp4 | grep -v land | tail -n +${KEEP + 1} | while read x; do rm -f "$x" "\${x%.mp4}.land.mp4"; done; echo ${dst} > ../current.t && mv ../current.t ../current.txt && chmod 666 ../current.txt; L=/data/media/0/Android/data/com.starry.wallpaper/files; O=$(stat -c %u:%g $L) && chown -R $O $L/videos $L/current.txt $L/pcstatus.json; chmod 2771 $L/videos`, 30);
    await this.status(serial, { state: 'done', pct: 100, msg: '已换上' });
    this.done.unshift({ id, title: it.title, ts: Date.now() }); this.done = this.done.slice(0, 10);
    this.hashes = {};          // 让 index 里的 cached 标记刷新
  }

  // 下载模式：按原比例转好推到 videos/<id>.mp4（不换上、不删旧的）
  async download(serial, id) {
    const it = this.library()[id]; if (!it) throw new Error('电脑上找不到这张壁纸（' + id + '）');
    const P = path.join(this.out, id + '.n.mp4');
    this.job = { id, title: it.title, type: it.type };
    const left = this.queue.filter(q => q.mode === 'native').length;
    if (!isFile(P)) {
      if (it.type === 'video') await this.fromVideo(serial, it, P, NMAX);
      else {
        if (!this.env.we) throw new Error('电脑上没找到 Wallpaper Engine');
        const wasRunning = await this.weRunning();
        try { await this.renderOne(serial, it, SCENE_W, SCENE_H, P, '原比例'); }
        finally { if (!wasRunning) await run('powershell.exe', ['-NoProfile', '-Command', "Get-Process wallpaper64,wallpaper32,wallpaperui,webwallpaper32 -EA 0 | Stop-Process -Force"]); }
      }
    }
    await this.status(serial, { state: 'push', pct: 95, msg: '下载到手机' + (left ? `（后面还有 ${left} 张）` : '') });
    const adb = this.hub.adapter('adb'), T = '/data/local/tmp/starrywp_' + id + '.mp4';
    const r = await adb.adb(['-s', serial, 'push', P, T], { timeoutMs: 600000 }); if (r.code !== 0) throw new Error('推送失败：' + r.out.slice(-150));
    await this.su(serial, `mkdir -p ${APP}/videos && mv ${T} ${APP}/videos/${id}.tmp && mv ${APP}/videos/${id}.tmp ${APP}/videos/${id}.mp4; L=/data/media/0/Android/data/com.starry.wallpaper/files; O=$(stat -c %u /data/data/com.starry.wallpaper):ext_data_rw; chown -R $O $L/videos $L/pcstatus.json 2>/dev/null; chmod 2771 $L/videos; chmod 666 $L/videos/${id}.mp4`, 60);
    await this.status(serial, { state: 'done', pct: 100, msg: '已下载' + (left ? `，后面还有 ${left} 张` : '，到「已下载」里看') });
    this.done.unshift({ id, title: it.title, ts: Date.now() }); this.done = this.done.slice(0, 10);
  }

  // 视频壁纸：短边缩到 ≤2400；超过 60 秒的截 61 秒并把最后 1 秒和开头淡化，循环不跳
  async fromVideo(serial, it, P, nmax) {
    const src = path.join(it.dir, it.file || ''); if (!isFile(src)) throw new Error('视频文件不见了');
    const info = await this.probeDur(src);
    await this.status(serial, { state: 'encode', pct: 10, msg: '压缩视频' });
    const scale = nmax   // 下载模式：保留原比例，长边 ≤ nmax；老模式：短边缩到 ≤2400
      ? `scale='if(gt(iw,ih),min(${nmax},iw),-2)':'if(gt(iw,ih),-2,min(${nmax},ih))'`
      : `scale='if(gt(iw,ih),-2,min(2400,iw))':'if(gt(iw,ih),min(2400,ih),-2)'`;
    const enc = ['-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '24', '-tag:v', 'hvc1', '-an', '-movflags', '+faststart'];
    const tmp = P + '.tmp.mp4';
    let r;
    if (info.dur > VMAX + 2) {
      const fc = `[0:v]${scale},fps=30,format=yuv420p,split[a][b];[a]trim=1:${VMAX + 1},setpts=PTS-STARTPTS[m];[b]trim=0:1,setpts=PTS-STARTPTS[h];[m][h]xfade=transition=fade:duration=1:offset=${VMAX - 1}[v]`;
      r = await this.ff(['-t', String(VMAX + 1), '-i', src, '-filter_complex', fc, '-map', '[v]'].concat(enc, [tmp]), 900);
    } else {
      r = await this.ff(['-i', src, '-vf', scale + ',format=yuv420p'].concat(enc, [tmp]), 900);
    }
    if (r.code !== 0 || !size(tmp)) throw new Error('转码失败：' + r.out.slice(-200));
    fs.renameSync(tmp, P);
  }

  // 场景 / 网页壁纸：WE 窗口渲染 → 窗口捕获 → 无缝循环
  async fromScene(serial, it, P, Lf) {
    if (!this.env.we) throw new Error('电脑上没找到 Wallpaper Engine');
    const wasRunning = await this.weRunning();
    try {
      await this.renderOne(serial, it, 1200, 1696, P, '竖屏');
      try { await this.renderOne(serial, it, 1696, 1200, Lf, '横屏'); } catch (e) { }
    } finally {
      if (!wasRunning) await run('powershell.exe', ['-NoProfile', '-Command', "Get-Process wallpaper64,wallpaper32,wallpaperui,webwallpaper32 -EA 0 | Stop-Process -Force"]);
    }
  }

  async weRunning() { const r = await run('tasklist.exe', ['/fo', 'csv', '/nh', '/fi', 'imagename eq wallpaper64.exe']); return /wallpaper64/i.test(r.out); }
  async windowUp(title) { const r = await run('powershell.exe', ['-NoProfile', '-Command', `@(Get-Process wallpaper64 -EA 0 | ? { $_.MainWindowTitle -eq '${title}' }).Count`]); return +r.out.trim() > 0; }
  closeWin(title) { return run('powershell.exe', ['-NoProfile', '-Command', `Get-Process wallpaper64 -EA 0 | ? { $_.MainWindowTitle -eq '${title}' } | Stop-Process -Force`]); }

  async renderOne(serial, it, W, H, out, label) {
    const title = 'StarryRender' + it.id + 'x' + W;
    const we = path.join(this.env.we, 'wallpaper64.exe');
    await this.status(serial, { state: 'render', pct: label === '竖屏' ? 10 : 55, msg: `电脑渲染中（${label}）` });
    const p = spawn(we, ['-control', 'openWallpaper', '-file', path.join(it.dir, 'project.json'), '-playInWindow', title, '-width', String(W), '-height', String(H)], { detached: true, stdio: 'ignore' });
    p.on('error', () => { }); p.unref();
    let up = false; for (let i = 0; i < 40 && !(up = await this.windowUp(title)); i++) await sleep(1500);
    if (!up) throw new Error('Wallpaper Engine 窗口没出来');
    await sleep(4000);                                   // 让场景先跑稳（粒子铺开）
    const raw = out + '.raw.mp4', tmp = out + '.tmp.mp4';
    try {
      await this.status(serial, { msg: `抓取画面（${label}，约 ${LOOP + 1} 秒）` });
      const cap = `gfxcapture=window_title=^${title}$:capture_cursor=0:max_framerate=30:width=${W}:height=${H}:resize_mode=scale_aspect,hwdownload,format=bgra,fps=30,format=yuv420p`;
      let r = await this.ff(['-f', 'lavfi', '-i', cap, '-t', String(LOOP + 1), '-c:v', 'hevc_nvenc', '-preset', 'p4', '-cq', '16', raw], LOOP + 60);
      if (r.code !== 0 || !size(raw)) throw new Error('抓取失败：' + r.out.slice(-200));
    } finally { await this.closeWin(title); }
    await this.status(serial, { pct: label === '竖屏' ? 45 : 85, msg: `做成无缝循环（${label}）` });
    const fc = `[0:v]split[a][b];[a]trim=1:${LOOP + 1},setpts=PTS-STARTPTS[m];[b]trim=0:1,setpts=PTS-STARTPTS[h];[m][h]xfade=transition=fade:duration=1:offset=${LOOP - 1},format=yuv420p[v]`;
    const r = await this.ff(['-i', raw, '-filter_complex', fc, '-map', '[v]', '-c:v', 'hevc_nvenc', '-preset', 'p5', '-cq', '22', '-tag:v', 'hvc1', '-an', '-movflags', '+faststart', tmp], 300);
    try { fs.unlinkSync(raw); } catch (e) { }
    if (r.code !== 0 || !size(tmp)) throw new Error('循环处理失败：' + r.out.slice(-200));
    fs.renameSync(tmp, out);
  }

  async probe() {
    if (!this.env) return { _note: '探测中' };
    if (!this.env.we) return { _error: '没找到 Wallpaper Engine' };
    const n = this.lib ? Object.keys(this.lib).length : 0;
    return { [DEV]: { job: this.job, queue: this.queue.length, done: this.done.slice(0, 3) }, _note: `壁纸库 ${n} 张` + (this.msg ? ' · ' + this.msg : '') };
  }

  actions() {
    return {
      // { id } → 转换并推到平板（和平板 App 里点一下一样）
      convert: async ({ id, dev }) => { this.queue.push({ dev: dev || DEV, id: String(id), mode: dev && dev !== DEV ? 'native' : 'fit' }); return 'queued'; },
      library: async () => Object.values(this.library()).map(i => ({ id: i.id, title: i.title, type: i.type })),
      rescan: async () => { this.lib = null; this.hashes = {}; return Object.keys(this.library()).length; }
    };
  }
}
module.exports = WallpaperAdapter;
