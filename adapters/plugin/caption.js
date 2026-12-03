// 能力：caption（实时字幕）。管理 caption/caption.py：装环境、下载模型、开始/停止、选"全局"还是"某个软件"。
// 识别：SenseVoice（sherpa-onnx，本地 CPU，中/英/日/韩/粤自动识别）；听某个软件用 Windows 的进程音频捕获（proc-tap）。
// 卡住时看 caption/caption.log（每 20 秒记一次各线程在干什么）。
// 注意：带 C 扩展的库要在主线程先导入，否则和 Tk 窗口一起会卡死；别用 psutil 扫 ppid（Windows 上极慢）
// 群星重启（比如改了代码）时字幕会跟着重启：设置存在 data/caption.json，running=true 就自动再开。
const Adapter = require('../../lib/adapter');
const { run, exists } = require('../../lib/run');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEF = { source: 'global', app: '', lang: 'auto', font: 26, bottom: 90, running: false };

class CaptionAdapter extends Adapter {
  constructor() { super('caption', ['caption']); this.proc = null; this.lines = []; this.partial = ''; this.status = ''; this.installing = false; this.apps = []; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'caption');
    this.py = path.join(this.dir, '.venv', process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python');
    this.cfgFile = path.join(hub.root, 'data', 'caption.json');
    try { this.cfg = Object.assign({}, DEF, JSON.parse(fs.readFileSync(this.cfgFile, 'utf8'))); } catch (e) { this.cfg = Object.assign({}, DEF); }
    if (this.cfg.running && this.installed()) setTimeout(() => this.start({}).catch(() => {}), 1500);
  }

  save() { try { fs.writeFileSync(this.cfgFile, JSON.stringify(this.cfg, null, 1)); } catch (e) {} }
  installed() {
    const m = path.join(this.dir, 'models');
    return exists(this.py) && exists(path.join(m, 'silero_vad.onnx')) &&
      exists(path.join(m, 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17', 'model.int8.onnx'));
  }

  // 字幕变化很频繁，不走整轮探测，直接改状态里这一块再推给界面（最多 4 次/秒）
  push() {
    if (this.pushT) return;
    this.pushT = setTimeout(() => {
      this.pushT = null;
      if (this.hub.state && this.hub.state.adapters) {
        this.hub.state.adapters.caption = Object.assign({}, this.hub.state.adapters.caption || {}, { note: this.note() });
        this.hub.broadcast();
      }
    }, 250);
  }

  note() {
    return { installed: this.installed(), installing: this.installing, running: !!this.proc, cfg: this.cfg, status: this.status,
      partial: this.partial, lines: this.lines.slice(-8), apps: this.apps, level: this.proc ? this.level : null };
  }

  async probe() { return { _note: this.note() }; }

  // 一步一步装：建 Python 3.12 虚拟环境 → 装依赖 → 下载模型（约 160MB）
  async install() {
    if (this.installing) return '正在安装中';
    this.installing = true; this.push();
    const step = async (msg, file, args, timeoutMs) => {
      this.status = msg; this.push();
      const r = await run(file, args, { timeoutMs });
      if (r.code !== 0) throw new Error(msg + '失败：' + r.out.trim().split('\n').slice(-3).join(' ').slice(0, 300));
      return r;
    };
    try {
      if (!exists(this.py)) await step('建立 Python 3.12 环境', 'py', ['-3.12', '-m', 'venv', path.join(this.dir, '.venv')], 120000);
      await step('安装依赖（sherpa-onnx 等，几分钟）', this.py, ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '-r', path.join(this.dir, 'requirements.txt')], 900000);
      await step('下载识别模型（约 160MB）', this.py, [path.join(this.dir, 'caption.py'), '--download'], 1800000);
      this.status = '安装完成';
    } catch (e) { this.status = e.message; }
    finally { this.installing = false; this.push(); }
    return this.status;
  }

  async start(opts) {
    if (!this.installed()) throw new Error('还没安装字幕组件');
    for (const k of ['source', 'app', 'lang', 'font', 'bottom']) if (opts[k] !== undefined && opts[k] !== null) this.cfg[k] = opts[k];
    if (this.cfg.source === 'app' && !this.cfg.app) throw new Error('选一个要听的软件');
    await this.stop(true);
    const c = this.cfg;
    const args = [path.join(this.dir, 'caption.py'), '--managed', '--source', c.source, '--lang', c.lang, '--font', String(c.font), '--bottom', String(c.bottom)];
    if (c.source === 'app') args.push('--app', c.app);
    const p = this.proc = spawn(this.py, args, { cwd: this.dir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8' }) });
    this.cfg.running = true; this.save();
    this.lines = []; this.partial = ''; this.status = '启动中…';
    let buf = '';
    p.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let o; try { o = JSON.parse(line); } catch (e) { continue; }
        if (o.t === 'partial') this.partial = o.text;
        else if (o.t === 'final') { this.partial = ''; this.lines.push({ text: o.text, at: Date.now() }); if (this.lines.length > 200) this.lines.splice(0, 100); }
        else if (o.t === 'status' || o.t === 'error') this.status = (o.t === 'error' ? '⚠ ' : '') + o.msg;
        else if (o.t === 'mark') { this.mark(o.kind, o.window); continue; }
        else if (o.t === 'level') { this.level = o.chunks ? o.rms : -1; }
        this.push();
      }
    });
    let err = '';
    p.stderr.on('data', d => { err = (err + d.toString('utf8')).slice(-600); });
    p.on('exit', code => {
      if (this.proc === p) {
        this.proc = null;
        if (code && !this.stopping) this.status = '⚠ 字幕程序退出了（' + code + '）' + (err ? '：' + err.trim().split('\n').pop().slice(0, 200) : '');
        this.push();
      }
    });
    process.on('exit', () => { try { p.kill(); } catch (e) {} });
    this.push();
    return c.source === 'app' ? '开始听 ' + c.app : '开始听全部声音';
  }

  async stop(restarting) {
    const p = this.proc;
    if (!restarting) { this.cfg.running = false; this.save(); }
    if (!p) return '没在运行';
    this.stopping = true;
    try { p.stdin.end(); } catch (e) {}            // 关掉 stdin = 让它自己体面退出
    await new Promise(r => { const t = setTimeout(() => { try { p.kill(); } catch (e) {} r(); }, 2500); p.once('exit', () => { clearTimeout(t); r(); }); });
    this.stopping = false; this.proc = null; this.partial = '';
    if (!restarting) this.status = '已停止';
    this.push();
    return '字幕已停止';
  }

  async listApps() {
    if (!exists(this.py)) throw new Error('还没安装字幕组件');
    const r = await run(this.py, [path.join(this.dir, 'caption.py'), '--list'], { timeoutMs: 20000 });
    const line = r.out.split('\n').find(l => l.includes('"apps"'));
    if (!line) throw new Error('列不出软件：' + r.out.trim().slice(0, 200));
    this.apps = JSON.parse(line).apps; this.push();
    return this.apps;
  }

  // 英语标记：把这一刻前 20 秒的字幕句子存进收件箱（lib/marks.js 自己会去取 this.lines）
  mark(kind, win) {
    const marks = require('../../lib/marks');
    const r = marks.add([{ kind: kind === 'L' ? 'L' : 'G', src: 'caption', device: 'pc', at: Date.now(), title: win || undefined }]);
    this.status = (kind === 'L' ? '已标记「查过了」' : '已标记「猜猜看」') + ' · 收件箱 ' + r.total + ' 条';
    this.push();
    return this.status;
  }

  actions() {
    return {
      install: async () => { this.install(); return '开始安装（几分钟，进度看字幕卡片）'; },
      start: async (o) => this.start(o || {}),
      stop: async () => this.stop(false),
      apps: async () => { const a = await this.listApps(); return a.length ? '找到 ' + a.length + ' 个软件' : '现在没有软件在出声'; },
      mark: async (o) => this.mark((o && o.kind) || 'G', o && o.window),
      clear: async () => { this.lines = []; this.partial = ''; this.push(); return '已清空'; }
    };
  }
}

module.exports = CaptionAdapter;
