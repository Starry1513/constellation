// 能力：voice（群星录音转写与目录归档）。
// 多端录音上传 / 手机经星链分享音频可选自动入队 → 静默调用本机 Subtitle Edit 的 Audio-to-Text 引擎
// （Purfview's Faster-Whisper-XXL CUDA）自动转文字 → 按「分类 / 日期_标题/」独立文件夹归档，
// 并实时维护根目录与各分类目录的「目录.md」及 catalog.json，同步暴露给 MCP 供 AI 检索查阅。
const Adapter = require('../../lib/adapter');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const win = WIN ? require('../../lib/win') : null;
const mac = MAC ? require('../../lib/mac') : null;

function killProcTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (WIN) {
      spawn('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
    }
  } catch (e) {}
  try { proc.kill(); } catch (e) {}
}

const AUDIO_EXT = /\.(mp3|m4a|wav|aac|ogg|opus|flac|amr|3gp|wma|webm|mp4|mkv|mov)$/i;
const STARLINK_AUDIO_EXT = /\.(mp3|m4a|wav|aac|ogg|opus|flac|amr|3gp|wma|webm)$/i;
const MIME = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  amr: 'audio/amr',
  '3gp': 'audio/3gpp',
  wma: 'audio/x-ms-wma',
  webm: 'audio/webm',
  mp4: 'video/mp4',
  mkv: 'video/x-matroska',
  mov: 'video/quicktime'
};

const DEFAULT_CATEGORIES = ['收件箱', '面试复盘', '课程学习', '会议沟通', '日常备忘'];
const DEFAULT_LANGS = [
  { id: '', name: '跟随 Subtitle Edit' },
  { id: 'zh', name: '中文（zh）' },
  { id: 'en', name: '英文（en）' },
  { id: 'auto', name: '自动检测（auto）' },
  { id: 'ja', name: '日语（ja）' },
  { id: 'ko', name: '韩语（ko）' },
  { id: 'yue', name: '粤语（yue）' }
];
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function defaultStorageDir() {
  if (WIN && fs.existsSync('D:\\')) return 'D:\\StarryRecordings';
  return path.join(os.homedir(), 'StarryRecordings');
}

function safeName(s, fallback = '未命名录音', maxLen = 60) {
  let out = String(s || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, maxLen)
    .replace(/[. ]+$/g, '');
  if (!out || WIN_RESERVED.test(out)) out = fallback;
  return out;
}

function uniquePath(parentDir, name) {
  let target = path.join(parentDir, name);
  for (let i = 2; fs.existsSync(target); i++) {
    target = path.join(parentDir, `${name}_${i}`);
  }
  return target;
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2, 6);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

function moveDirSafe(src, dst) {
  if (path.resolve(src) === path.resolve(dst)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.renameSync(src, dst);
  } catch (e) {
    if (e && e.code === 'EXDEV') {
      fs.cpSync(src, dst, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    } else {
      throw e;
    }
  }
}

function fmtLocalStamp(ts) {
  const d = new Date(ts || Date.now());
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function fmtLocalDateTime(ts) {
  const d = new Date(ts || Date.now());
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtClock(sec) {
  sec = Math.max(0, Math.round(+sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function mdLink(relPath) {
  return './' + String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .split('/')
    .map(seg => seg
      .replace(/%/g, '%25')
      .replace(/ /g, '%20')
      .replace(/#/g, '%23')
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29')
      .replace(/\?/g, '%3F'))
    .join('/');
}

function escMdCell(s) {
  return String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function yamlStr(s) {
  return JSON.stringify(String(s == null ? '' : s));
}

function parseTags(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : String(raw || '').split(/[,，、;\n]+/);
  const out = [];
  for (const x of arr) {
    const t = String(x || '').trim().replace(/^#+/, '').slice(0, 30);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.slice(0, 20);
}

function splitCliArgs(str) {
  const s = String(str || '').trim();
  if (!s) return [];
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]));
  return out;
}

function parseSrtTime(h, m, s, ms) {
  return Math.round(((+h || 0) * 3600 + (+m || 0) * 60 + (+s || 0) + (+('0.' + String(ms || '0').padEnd(3, '0')))) * 100) / 100;
}

function parseSrt(raw) {
  const out = [];
  const blocks = String(raw || '').replace(/^\uFEFF/, '').replace(/\r/g, '').split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split('\n').map(x => x.trim()).filter(Boolean);
    if (!lines.length) continue;
    const tIdx = lines.findIndex(l => /-->/.test(l));
    if (tIdx < 0) continue;
    const tm = lines[tIdx].match(/(?:(\d+):)?(\d+):(\d+)[,.](\d+)\s*-->\s*(?:(\d+):)?(\d+):(\d+)[,.](\d+)/);
    if (!tm) continue;
    const start = parseSrtTime(tm[1], tm[2], tm[3], tm[4]);
    const end = parseSrtTime(tm[5], tm[6], tm[7], tm[8]);
    const text = lines.slice(tIdx + 1).join(' ').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (text) out.push({ t: start, end, text });
  }
  return out;
}

function segmentsToText(segments) {
  return (segments || []).map(s => String(s.text || '').trim()).filter(Boolean).join('\n');
}

function parseProgressLine(line) {
  // 匹配 faster-whisper-xxl stdout：[01:23.450 --> 01:27.890] 文本 或 [01:02:03.450 --> ...]
  const m = String(line || '').match(/\[\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*-->\s*(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s*\]\s*(.*)$/);
  if (!m) return null;
  const endSec = (+m[4] || 0) * 3600 + (+m[5] || 0) * 60 + (+m[6] || 0);
  return { endSec, text: String(m[7] || '').trim() };
}

function detectSubtitleEdit(customDir) {
  const cands = [];
  if (customDir && String(customDir).trim()) cands.push(String(customDir).trim());
  if (WIN) {
    cands.push(
      'D:\\coding\\Subtitle Edit',
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Subtitle Edit'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Subtitle Edit'),
      path.join(process.env.LOCALAPPDATA || '', 'Subtitle Edit'),
      'D:\\app\\Subtitle Edit',
      'D:\\Subtitle Edit',
      'C:\\Subtitle Edit'
    );
  }
  let seDir = '';
  for (const d of cands) {
    if (!d) continue;
    if (fs.existsSync(path.join(d, 'SubtitleEdit.exe')) || fs.existsSync(path.join(d, 'SpeechToText'))) {
      seDir = d;
      break;
    }
  }
  const info = {
    found: !!seDir,
    seDir,
    seExe: seDir && fs.existsSync(path.join(seDir, 'SubtitleEdit.exe')) ? path.join(seDir, 'SubtitleEdit.exe') : '',
    settingsFile: '',
    xxlDir: '',
    xxlExe: '',
    ffmpegExe: '',
    modelsDir: '',
    models: [],
    seDefaults: {
      whisperChoice: '',
      model: 'large-v3-turbo',
      lang: 'zh',
      extraArgs: '--standard --compute_type float16'
    }
  };
  if (!seDir) return info;

  const settingsCand = [
    path.join(seDir, 'Settings.json'),
    WIN && process.env.APPDATA ? path.join(process.env.APPDATA, 'Subtitle Edit', 'Settings.json') : ''
  ].filter(Boolean);
  for (const sf of settingsCand) {
    if (fs.existsSync(sf)) {
      info.settingsFile = sf;
      try {
        const j = JSON.parse(fs.readFileSync(sf, 'utf8'));
        const a2t = (j.Tools && j.Tools.AudioToText) || j.AudioToText || {};
        if (a2t.WhisperChoice) info.seDefaults.whisperChoice = String(a2t.WhisperChoice);
        if (a2t.WhisperModel) info.seDefaults.model = String(a2t.WhisperModel);
        if (a2t.WhisperLanguageCode) info.seDefaults.lang = String(a2t.WhisperLanguageCode);
        if (a2t.CommandLineParameterPurfviewFasterWhisperXxl) {
          info.seDefaults.extraArgs = String(a2t.CommandLineParameterPurfviewFasterWhisperXxl);
        }
        if (a2t.WhisperPurfviewFasterWhisperLocation && fs.existsSync(a2t.WhisperPurfviewFasterWhisperLocation)) {
          info.xxlExe = a2t.WhisperPurfviewFasterWhisperLocation;
          info.xxlDir = path.dirname(info.xxlExe);
        }
      } catch (e) {}
      break;
    }
  }

  if (!info.xxlExe) {
    const xxlCand = [
      path.join(seDir, 'SpeechToText', 'Purfview-Faster-Whisper-XXL', 'faster-whisper-xxl.exe'),
      WIN && process.env.APPDATA ? path.join(process.env.APPDATA, 'Subtitle Edit', 'Whisper', 'Purfview-Faster-Whisper-XXL', 'faster-whisper-xxl.exe') : ''
    ].filter(Boolean);
    for (const xe of xxlCand) {
      if (fs.existsSync(xe)) {
        info.xxlExe = xe;
        info.xxlDir = path.dirname(xe);
        break;
      }
    }
  }

  const ffCand = [
    path.join(seDir, 'ffmpeg', 'ffmpeg.exe'),
    info.xxlDir ? path.join(info.xxlDir, 'ffmpeg.exe') : '',
    WIN && process.env.APPDATA ? path.join(process.env.APPDATA, 'Subtitle Edit', 'ffmpeg', 'ffmpeg.exe') : ''
  ].filter(Boolean);
  for (const fe of ffCand) {
    if (fs.existsSync(fe)) { info.ffmpegExe = fe; break; }
  }

  if (info.xxlDir) {
    const md = path.join(info.xxlDir, '_models');
    if (fs.existsSync(md)) {
      info.modelsDir = md;
      try {
        for (const name of fs.readdirSync(md)) {
          const full = path.join(md, name);
          if (!fs.statSync(full).isDirectory()) continue;
          const clean = name.replace(/^faster-whisper-/i, '');
          if (clean && !info.models.includes(clean)) info.models.push(clean);
        }
      } catch (e) {}
    }
  }
  if (!info.models.includes(info.seDefaults.model) && info.seDefaults.model) {
    info.models.unshift(info.seDefaults.model);
  }
  return info;
}

class VoiceAdapter extends Adapter {
  constructor(opts) {
    super('voice', ['voice']);
    this._opts = opts || {};
    this.items = [];
    this.settings = null;
    this.queue = Promise.resolve();
    this.activeProc = null;
    this.activeId = null;
    this.cancelled = new Set();
    this.queuedIds = new Set();
    this.starlinkSeen = new Map();
    this.dismissedDoneIds = new Set();
    process.once('exit', () => {
      killProcTree(this.activeProc);
    });
  }

  async init(hub) {
    this.hub = hub;
    this.dataDir = this._opts.dataDir || path.join(hub.root, 'data', 'voice');
    this.tmpDir = path.join(this.dataDir, 'tmp');
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });
    this.settingsFile = path.join(this.dataDir, 'settings.json');
    this.indexFile = path.join(this.dataDir, 'index.json');
    this.loadSettings();
    this.ensureStorageDirs();
    this.loadItems();
    this.se = this.refreshSE();

    // 中台重启/热重载后，自动恢复未完成的排队/运行任务
    const pending = this.items.filter(x => x.status === 'queued' || x.status === 'running');
    for (const it of pending) {
      it.status = 'queued';
      it.statusMsg = '中台重启，自动恢复排队…';
      it.progress = 0;
    }
    if (pending.length) {
      this.saveItemsNow();
      setTimeout(() => {
        for (const it of pending) this.enqueue(it.id).catch(() => {});
      }, this._opts.autoResumeDelayMs != null ? this._opts.autoResumeDelayMs : 2500).unref();
    }
    try { this.rebuildCatalogs(); } catch (e) {}
  }

  defaultSettings() {
    const cfg = (this.hub && this.hub.cfg && this.hub.cfg.voice) || {};
    return {
      storageDir: this._opts.storageDir || cfg.storageDir || defaultStorageDir(),
      seDir: this._opts.seDir || cfg.seDir || '',
      model: cfg.model || '',
      lang: cfg.lang || '',
      extraArgs: cfg.extraArgs || '',
      initialPrompt: cfg.initialPrompt || '',
      starlinkAuto: cfg.starlinkAuto !== false,
      starlinkCategory: cfg.starlinkCategory || '收件箱',
      starlinkMaxMb: Number(cfg.starlinkMaxMb) || 500,
      categories: Array.isArray(cfg.categories) && cfg.categories.length ? cfg.categories.slice() : DEFAULT_CATEGORIES.slice()
    };
  }

  loadSettings() {
    const def = this.defaultSettings();
    try {
      const saved = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8'));
      this.settings = Object.assign({}, def, saved);
    } catch (e) {
      this.settings = def;
    }
    this.settings.categories = this.normalizeCategories(this.settings.categories);
    if (!this.settings.categories.includes(this.settings.starlinkCategory)) {
      this.settings.starlinkCategory = this.settings.categories[0] || '收件箱';
    }
    if (this._opts.storageDir) this.settings.storageDir = this._opts.storageDir;
    this.saveSettings();
  }

  normalizeCategories(arr) {
    const out = [];
    for (const x of (Array.isArray(arr) ? arr : [])) {
      const c = safeName(x, '', 32);
      if (c && !out.includes(c)) out.push(c);
    }
    if (!out.includes('收件箱')) out.unshift('收件箱');
    return out;
  }

  saveSettings() {
    try { atomicWrite(this.settingsFile, JSON.stringify(this.settings, null, 2)); } catch (e) {}
  }

  ensureStorageDirs() {
    fs.mkdirSync(this.settings.storageDir, { recursive: true });
    for (const c of this.settings.categories) {
      fs.mkdirSync(path.join(this.settings.storageDir, safeName(c, '收件箱', 32)), { recursive: true });
    }
  }

  refreshSE() {
    if (this._opts.seInfo) return this._opts.seInfo;
    this.se = detectSubtitleEdit(this.settings.seDir);
    return this.se;
  }

  loadItems() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      this.items = Array.isArray(raw) ? raw : [];
    } catch (e) {
      this.items = [];
    }
    for (const it of this.items) {
      if (!Array.isArray(it.tags)) it.tags = [];
      if (!Array.isArray(it.stars)) it.stars = [];
      if (!Array.isArray(it.segments)) it.segments = [];
      if (!it.category) it.category = '收件箱';
      if (!this.settings.categories.includes(it.category)) this.settings.categories.push(it.category);
    }
  }

  saveItemsNow() {
    clearTimeout(this._saveT);
    try { atomicWrite(this.indexFile, JSON.stringify(this.items, null, 1)); } catch (e) {}
  }

  saveItemsSoon() {
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.saveItemsNow(), 250);
  }

  getItem(id) {
    const it = this.items.find(x => x.id === id);
    if (!it) throw new Error('找不到这条录音记录：' + id);
    return it;
  }

  deviceName(raw) {
    const s = String(raw || '').trim();
    if (!s) return '电脑';
    const lo = s.toLowerCase();
    if (lo === 'pc' || lo === 'windows' || lo === 'win' || lo === 'msi' || s === 'MSI 电脑') return '电脑';
    if (lo === 'pad' || lo === 'tablet' || s === 'OnePlus Pad') return '平板';
    if (lo === 'x9' || lo === 'pma110' || s === 'OPPO Find X9 Ultra') return 'X9';
    if (lo === 'mac' || lo === 'macos' || s === 'MacBook Pro') return 'Mac';
    if (lo === 'phone' || lo === 'neo8' || lo === 'rmx8899' || s === 'realme Neo8') return 'Neo8';
    if (lo === 'gt5' || lo === 'rmx3888' || s === 'realme GT5 Pro') return 'GT5 Pro';
    return s.slice(0, 40);
  }

  detectDevice(raw, req) {
    const s = String(raw || '').trim();
    const generic = !s || /^(web|browser|unknown|mobile|android)$/i.test(s);
    if (!generic) return this.deviceName(s);
    const ip = req && String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (ip && !ip.startsWith('127.') && ip !== '::1') {
      const devs = (this.hub && this.hub.state && this.hub.state.devices) || {};
      for (const d of Object.values(devs)) {
        const tsIp = d.tailscale && d.tailscale.ip;
        const rHost = d.reach && d.reach.host;
        const slIp = d.starlink && d.starlink.address;
        if (ip === tsIp || ip === rHost || ip === slIp) return this.deviceName(d.id || d.name);
      }
    }
    const ua = req && req.headers ? String(req.headers['user-agent'] || '') : '';
    if (/PMA110/i.test(ua)) return 'X9';
    if (/OPD2413|Pad/i.test(ua)) return '平板';
    if (/RMX8899/i.test(ua)) return 'Neo8';
    if (/RMX3888/i.test(ua)) return 'GT5 Pro';
    if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac';
    if (/iPad/i.test(ua)) return 'iPad';
    if (/iPhone/i.test(ua)) return 'iPhone';
    if (/Android/i.test(ua)) return '手机';
    if (ip && (ip.startsWith('127.') || ip === '::1')) return '电脑';
    return '电脑';
  }

  ensureCategory(name) {
    const c = safeName(name || '收件箱', '收件箱', 32);
    if (!this.settings.categories.includes(c)) {
      this.settings.categories.push(c);
      this.saveSettings();
    }
    fs.mkdirSync(path.join(this.settings.storageDir, c), { recursive: true });
    return c;
  }

  itemDirOf(it) {
    if (it.folderRel) return path.join(it.rootDir || this.settings.storageDir, ...it.folderRel.split('/'));
    return '';
  }

  itemFileOf(it, field) {
    const dir = this.itemDirOf(it);
    if (!dir || !it[field]) return '';
    return path.join(dir, it[field]);
  }

  // ---------- 写入单条笔记 (.md + meta.json) 与 重建目录索引 (目录.md + catalog.json) ----------
  buildItemMarkdown(it) {
    const lines = [
      '---',
      `id: ${yamlStr(it.id)}`,
      `title: ${yamlStr(it.title)}`,
      `date: ${yamlStr(fmtLocalDateTime(it.at))}`,
      `category: ${yamlStr(it.category)}`,
      `tags: [${(it.tags || []).map(yamlStr).join(', ')}]`,
      `device: ${yamlStr(it.device || '电脑')}`,
      `source: ${yamlStr(it.source || 'upload')}`,
      `duration: ${yamlStr(fmtClock(it.duration || 0))}`,
      `status: ${yamlStr(it.status)}`,
      `engine: ${yamlStr(it.engine || "Subtitle Edit (Purfview's Faster-Whisper-XXL)")}`,
      `model: ${yamlStr(it.model || '')}`,
      `language: ${yamlStr(it.lang || '')}`,
      `audio: ${yamlStr(it.audioFile || '')}`,
      `srt: ${yamlStr(it.srtFile || '')}`,
      `txt: ${yamlStr(it.txtFile || '')}`,
      '---',
      '',
      `# ${it.title || '未命名录音'}`,
      '',
      `- **时间**：${fmtLocalDateTime(it.at)}`,
      `- **分类**：${it.category}`,
      `- **标签**：${(it.tags || []).length ? it.tags.map(t => '#' + t).join(' ') : '（无）'}`,
      `- **来源**：${it.device || '电脑'}${it.source === 'starlink' ? '（经星链自动导入）' : ''}`,
      `- **时长**：${it.duration ? fmtClock(it.duration) : '未知'}　**转写**：${it.model || '默认'} / ${it.lang || 'auto'}`,
      `- **配套文件**：${[
        it.audioFile ? `[原始录音](${mdLink(it.audioFile)})` : '',
        it.srtFile ? `[SRT 字幕](${mdLink(it.srtFile)})` : '',
        it.txtFile ? `[纯文本](${mdLink(it.txtFile)})` : ''
      ].filter(Boolean).join(' · ') || '（处理中）'}`,
      ''
    ];
    if (it.summary) {
      lines.push('## 摘要', '', it.summary, '');
    }
    if (it.note) {
      lines.push('## 备注', '', it.note, '');
    }
    const starred = (it.segments || []).filter(s => (it.stars || []).includes(s.t));
    if (starred.length) {
      lines.push('## 重点星标', '');
      for (const s of starred) lines.push(`- ★ \`[${fmtClock(s.t)}]\` ${s.text}`);
      lines.push('');
    }
    lines.push('## 完整转写', '');
    if ((it.segments || []).length) {
      for (const s of it.segments) {
        const star = (it.stars || []).includes(s.t) ? '★ ' : '';
        lines.push(`${star}\`[${fmtClock(s.t)}]\` ${s.text}`);
      }
    } else if (it.text) {
      lines.push(it.text);
    } else {
      lines.push(`> ${it.statusMsg || '等待转写…'}`);
    }
    lines.push('');
    return lines.join('\n');
  }

  writeItemArtifacts(it) {
    const dir = this.itemDirOf(it);
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const base = safeName(it.title, '未命名录音', 60);
    const mdName = base + '.md';
    if (it.mdFile && it.mdFile !== mdName) {
      const oldMd = path.join(dir, it.mdFile);
      if (fs.existsSync(oldMd)) try { fs.unlinkSync(oldMd); } catch (e) {}
    }
    it.mdFile = mdName;
    atomicWrite(path.join(dir, mdName), this.buildItemMarkdown(it));

    // 若有纯文本内容则同步确保 .txt 存在
    if (it.text && (!it.txtFile || !fs.existsSync(path.join(dir, it.txtFile)))) {
      it.txtFile = base + '.txt';
      atomicWrite(path.join(dir, it.txtFile), it.text);
    }

    const meta = {
      id: it.id,
      title: it.title,
      category: it.category,
      tags: it.tags || [],
      note: it.note || '',
      summary: it.summary || '',
      device: it.device || '电脑',
      source: it.source || 'upload',
      at: it.at,
      updatedAt: Date.now(),
      duration: it.duration || 0,
      size: it.size || 0,
      status: it.status,
      statusMsg: it.statusMsg || '',
      engine: it.engine || '',
      model: it.model || '',
      lang: it.lang || '',
      folderRel: it.folderRel,
      audioFile: it.audioFile || '',
      srtFile: it.srtFile || '',
      txtFile: it.txtFile || '',
      mdFile: it.mdFile || '',
      stars: it.stars || [],
      segCount: (it.segments || []).length
    };
    atomicWrite(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
  }

  rebuildCatalogs() {
    const root = this.settings.storageDir;
    this.ensureStorageDirs();
    const sorted = this.items.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    const byCat = new Map();
    for (const c of this.settings.categories) byCat.set(c, []);
    for (const it of sorted) {
      const c = this.ensureCategory(it.category);
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c).push(it);
    }

    const tagCounts = {};
    for (const it of sorted) {
      for (const t of (it.tags || [])) tagCounts[t] = (tagCounts[t] || 0) + 1;
    }

    // 1. 根目录总目录：目录.md
    const nowStr = fmtLocalDateTime(Date.now());
    const rootMd = [
      '# 群星录音目录',
      '',
      `> 共 **${sorted.length}** 条录音 · 分类 **${byCat.size}** 个 · 更新于 ${nowStr}`,
      ''
    ];
    rootMd.push('## 分类导航', '');
    for (const [cat, list] of byCat.entries()) {
      rootMd.push(`- [${cat}（${list.length}）](${mdLink(cat + '/目录.md')})`);
    }
    const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]);
    if (topTags.length) {
      rootMd.push('', '## 标签索引', '', topTags.map(([t, n]) => `\`#${t}\` (${n})`).join(' · '));
    }
    rootMd.push('');

    for (const [cat, list] of byCat.entries()) {
      rootMd.push(`## ${cat}（${list.length}）`, '');
      if (!list.length) {
        rootMd.push('_暂无录音_', '');
        continue;
      }
      rootMd.push('| 时间 | 标题 | 标签 | 时长 | 来源 | 状态 | 文件 |');
      rootMd.push('|---|---|---|---|---|---|---|');
      for (const it of list) {
        const relBase = it.folderRel || '';
        const mdCell = it.mdFile && relBase
          ? `[${escMdCell(it.title)}](${mdLink(relBase + '/' + it.mdFile)})`
          : escMdCell(it.title);
        const tagCell = (it.tags || []).map(t => `\`#${escMdCell(t)}\``).join(' ') || '-';
        const links = [
          it.txtFile && relBase ? `[TXT](${mdLink(relBase + '/' + it.txtFile)})` : '',
          it.srtFile && relBase ? `[SRT](${mdLink(relBase + '/' + it.srtFile)})` : '',
          it.audioFile && relBase ? `[音频](${mdLink(relBase + '/' + it.audioFile)})` : ''
        ].filter(Boolean).join(' · ') || '-';
        const stText = it.status === 'done' ? '完成' : it.status === 'running' ? `转写中 ${it.progress || 0}%` : it.status === 'queued' ? '排队中' : it.status === 'cancelled' ? '已取消' : '失败';
        rootMd.push(`| ${fmtLocalDateTime(it.at)} | ${mdCell} | ${tagCell} | ${it.duration ? fmtClock(it.duration) : '-'} | ${escMdCell(it.device || '电脑')} | ${stText} | ${links} |`);
      }
      rootMd.push('');
    }
    atomicWrite(path.join(root, '目录.md'), rootMd.join('\n'));

    // 2. 各分类子目录：目录.md
    for (const [cat, list] of byCat.entries()) {
      const catDir = path.join(root, safeName(cat, '收件箱', 32));
      fs.mkdirSync(catDir, { recursive: true });
      const lines = [
        `# ${cat} · 录音目录`,
        '',
        `> [← 返回总目录](../目录.md) · 共 **${list.length}** 条录音 · 更新于 ${nowStr}`,
        ''
      ];
      if (!list.length) {
        lines.push('_该分类下暂无录音_', '');
      } else {
        lines.push('| 时间 | 标题 | 标签 | 时长 | 来源 | 摘要 / 备注 | 文件 |');
        lines.push('|---|---|---|---|---|---|---|');
        for (const it of list) {
          const subFolder = it.folderRel ? it.folderRel.split('/').slice(1).join('/') : '';
          const mdCell = it.mdFile && subFolder
            ? `[${escMdCell(it.title)}](${mdLink(subFolder + '/' + it.mdFile)})`
            : escMdCell(it.title);
          const tagCell = (it.tags || []).map(t => `\`#${escMdCell(t)}\``).join(' ') || '-';
          const brief = escMdCell(it.summary || it.note || (it.text ? it.text.replace(/\s+/g, ' ').slice(0, 60) : ''));
          const links = [
            it.txtFile && subFolder ? `[TXT](${mdLink(subFolder + '/' + it.txtFile)})` : '',
            it.srtFile && subFolder ? `[SRT](${mdLink(subFolder + '/' + it.srtFile)})` : '',
            it.audioFile && subFolder ? `[音频](${mdLink(subFolder + '/' + it.audioFile)})` : ''
          ].filter(Boolean).join(' · ') || '-';
          lines.push(`| ${fmtLocalDateTime(it.at)} | ${mdCell} | ${tagCell} | ${it.duration ? fmtClock(it.duration) : '-'} | ${escMdCell(it.device || '电脑')} | ${brief || '-'} | ${links} |`);
        }
        lines.push('');
      }
      atomicWrite(path.join(catDir, '目录.md'), lines.join('\n'));
    }

    // 3. 机器索引：catalog.json
    const catalog = {
      version: 1,
      updatedAt: Date.now(),
      updatedAtText: nowStr,
      storageDir: root,
      categories: [...byCat.entries()].map(([name, list]) => ({ name, count: list.length })),
      tags: Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
      items: sorted.map(it => ({
        id: it.id,
        title: it.title,
        category: it.category,
        tags: it.tags || [],
        note: it.note || '',
        summary: it.summary || '',
        device: it.device || '电脑',
        source: it.source || 'upload',
        at: it.at,
        dateText: fmtLocalDateTime(it.at),
        duration: it.duration || 0,
        status: it.status,
        model: it.model || '',
        lang: it.lang || '',
        folderRel: it.folderRel || '',
        audioRel: it.folderRel && it.audioFile ? it.folderRel + '/' + it.audioFile : '',
        srtRel: it.folderRel && it.srtFile ? it.folderRel + '/' + it.srtFile : '',
        txtRel: it.folderRel && it.txtFile ? it.folderRel + '/' + it.txtFile : '',
        mdRel: it.folderRel && it.mdFile ? it.folderRel + '/' + it.mdFile : '',
        segCount: (it.segments || []).length
      }))
    };
    atomicWrite(path.join(root, 'catalog.json'), JSON.stringify(catalog, null, 2));
  }

  // 将一条记录的磁盘文件夹按最新的 category / title 对齐（转写中不挪，避免占用文件句柄）
  syncItemDiskLocation(it) {
    if (it.status === 'running') {
      it._relocatePending = true;
      return;
    }
    delete it._relocatePending;
    const oldDir = this.itemDirOf(it);
    const rootDir = it.rootDir || this.settings.storageDir;
    const cat = this.ensureCategory(it.category);
    const base = safeName(it.title, '未命名录音', 60);
    const wantFolderName = `${fmtLocalStamp(it.at)}_${base}`;
    const catDir = path.join(rootDir, cat);
    fs.mkdirSync(catDir, { recursive: true });
    const currentFolderName = oldDir ? path.basename(oldDir) : '';
    const currentCat = it.folderRel ? it.folderRel.split('/')[0] : '';

    let dir = oldDir;
    const needsMove = !oldDir || !fs.existsSync(oldDir) || currentCat !== cat || !currentFolderName.endsWith('_' + base);
    if (needsMove) {
      const targetDir = uniquePath(catDir, wantFolderName);
      if (oldDir && fs.existsSync(oldDir)) {
        moveDirSafe(oldDir, targetDir);
      } else {
        fs.mkdirSync(targetDir, { recursive: true });
      }
      dir = targetDir;
      it.rootDir = rootDir;
      it.folderRel = `${cat}/${path.basename(targetDir)}`;
    }

    // 同步重命名内部音频/字幕/文本文件名与标题一致
    const renameInner = (field, fallbackExt) => {
      const oldName = it[field];
      if (!oldName) return;
      const oldPath = path.join(dir, oldName);
      if (!fs.existsSync(oldPath)) return;
      const ext = path.extname(oldName) || fallbackExt;
      const newName = base + ext;
      if (oldName === newName) return;
      const newPath = path.join(dir, newName);
      if (!fs.existsSync(newPath)) {
        try { fs.renameSync(oldPath, newPath); it[field] = newName; } catch (e) {}
      }
    };
    renameInner('audioFile', '.mp3');
    renameInner('srtFile', '.srt');
    renameInner('txtFile', '.txt');
    renameInner('mdFile', '.md');
  }

  // ---------- 创建记录（从临时文件或星链文件导入） ----------
  createFromFile(srcFile, opts) {
    opts = opts || {};
    if (!fs.existsSync(srcFile)) throw new Error('音频文件不存在：' + srcFile);
    const origName = String(opts.origName || path.basename(srcFile));
    const ext = (path.extname(origName) || path.extname(srcFile) || '.mp3').toLowerCase();
    if (!AUDIO_EXT.test(ext)) throw new Error('不支持的音频格式：' + ext);

    const now = opts.at || Date.now();
    const id = 'v' + now.toString(36) + crypto.randomBytes(3).toString('hex');
    const title = safeName(opts.title || path.basename(origName, path.extname(origName)), '未命名录音', 60);
    const category = this.ensureCategory(opts.category || '收件箱');
    const tags = parseTags(opts.tags);
    const folderName = `${fmtLocalStamp(now)}_${title}`;
    const catDir = path.join(this.settings.storageDir, category);
    const itemDir = uniquePath(catDir, folderName);
    fs.mkdirSync(itemDir, { recursive: true });

    const audioName = title + ext;
    const dstAudio = path.join(itemDir, audioName);
    if (opts.moveFile) {
      moveDirSafe(srcFile, dstAudio);
    } else {
      fs.copyFileSync(srcFile, dstAudio);
    }
    let size = 0;
    try { size = fs.statSync(dstAudio).size; } catch (e) {}

    const se = this.refreshSE();
    const model = String(opts.model || this.settings.model || se.seDefaults.model || 'large-v3-turbo');
    const lang = opts.lang != null && opts.lang !== '' ? String(opts.lang) : String(this.settings.lang || se.seDefaults.lang || 'zh');

    const it = {
      id,
      title,
      category,
      tags,
      note: String(opts.note || '').slice(0, 5000),
      summary: String(opts.summary || '').slice(0, 1000),
      device: this.deviceName(opts.device || '电脑'),
      source: opts.source || 'upload',
      sourcePath: opts.sourcePath || '',
      at: now,
      duration: 0,
      size,
      status: 'queued',
      statusMsg: '已入队，等待 Subtitle Edit 引擎转写…',
      progress: 0,
      livePreview: '',
      engine: "Subtitle Edit (Purfview's Faster-Whisper-XXL)",
      model,
      lang,
      rootDir: this.settings.storageDir,
      folderRel: `${category}/${path.basename(itemDir)}`,
      audioFile: audioName,
      srtFile: '',
      txtFile: '',
      mdFile: '',
      segments: [],
      text: '',
      stars: []
    };

    this.items.unshift(it);
    this.writeItemArtifacts(it);
    this.saveItemsNow();
    this.rebuildCatalogs();
    if (opts.autoTranscribe !== false) {
      this.enqueue(it.id).catch(() => {});
    }
    return it;
  }

  // ---------- 手机经星链分享音频自动触发钩子 ----------
  onStarlinkFile(filePath, info) {
    info = info || {};
    if (!this.settings || !this.settings.starlinkAuto) return { queued: false, reason: 'starlink_auto_off' };
    if (!filePath || !STARLINK_AUDIO_EXT.test(filePath)) return { queued: false, reason: 'not_audio' };
    let st;
    try { st = fs.statSync(filePath); } catch (e) { return { queued: false, reason: 'missing' }; }
    if (!st.isFile() || st.size <= 0) return { queued: false, reason: 'empty' };
    const maxBytes = (Number(this.settings.starlinkMaxMb) || 500) * 1024 * 1024;
    if (st.size > maxBytes) return { queued: false, reason: 'too_large' };

    const sig = `${path.resolve(filePath)}:${st.size}:${Math.floor(st.mtimeMs)}`;
    const prev = this.starlinkSeen.get(sig);
    if (prev && Date.now() - prev < 60000) return { queued: false, reason: 'duplicate' };
    this.starlinkSeen.set(sig, Date.now());
    if (this.starlinkSeen.size > 100) {
      const firstKey = this.starlinkSeen.keys().next().value;
      this.starlinkSeen.delete(firstKey);
    }

    const cat = this.ensureCategory(this.settings.starlinkCategory || '收件箱');
    const it = this.createFromFile(filePath, {
      origName: path.basename(filePath),
      category: cat,
      tags: ['星链导入'],
      device: info.device || info.deviceName || '手机',
      source: 'starlink',
      sourcePath: filePath,
      moveFile: false
    });
    return { queued: true, id: it.id, title: it.title, category: it.category };
  }

  // ---------- 灵动岛 / 托盘小窗本机零拷贝导入路径（严格仅限本机 loopback） ----------
  importLocalPaths(paths, opts, req) {
    opts = opts || {};
    if (req && req.socket) {
      const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      if (ip !== '127.0.0.1' && ip !== '::1') {
        throw new Error('import-paths 仅允许本机桌面外壳调用');
      }
    }
    const list = Array.isArray(paths) ? paths : (paths ? [paths] : []);
    if (!list.length) throw new Error('没有提供任何音频文件路径');
    const imported = [];
    const skipped = [];
    const cat = this.ensureCategory(opts.category || '收件箱');
    for (const raw of list.slice(0, 30)) {
      const p = String(raw || '').trim();
      if (!p) continue;
      if (!fs.existsSync(p)) { skipped.push({ path: p, reason: '文件不存在' }); continue; }
      let st;
      try { st = fs.statSync(p); } catch (e) { skipped.push({ path: p, reason: '无法读取' }); continue; }
      if (!st.isFile()) { skipped.push({ path: p, reason: '不是文件' }); continue; }
      if (!AUDIO_EXT.test(path.extname(p))) { skipped.push({ path: p, reason: '非支持音视频格式' }); continue; }
      const it = this.createFromFile(p, {
        origName: path.basename(p),
        category: cat,
        tags: opts.tags || '',
        note: opts.note || '',
        lang: opts.lang || '',
        model: opts.model || '',
        device: 'pc',
        source: opts.source || 'island',
        sourcePath: p,
        moveFile: false
      });
      imported.push(this.publicBrief(it));
    }
    if (!imported.length) {
      throw new Error(skipped.length ? ('未导入音频：' + skipped[0].reason) : '未找到支持的音频文件');
    }
    return { count: imported.length, imported, skipped, category: cat };
  }

  dismissDone(id) {
    if (id) {
      this.dismissedDoneIds.add(String(id));
      if (this.dismissedDoneIds.size > 60) {
        const first = this.dismissedDoneIds.values().next().value;
        this.dismissedDoneIds.delete(first);
      }
    }
    return { dismissed: String(id || '') };
  }

  hudSnapshot() {
    const running = this.items.find(x => x.status === 'running') || null;
    const queuedList = this.items.filter(x => x.status === 'queued');
    const active = running || queuedList[0] || null;
    const doneList = this.items
      .filter(x => x.status === 'done')
      .sort((a, b) => (b.transcribedAt || b.at || 0) - (a.transcribedAt || a.at || 0));
    const latest = doneList[0] || null;
    const now = Date.now();
    const isFresh = !!(latest && latest.transcribedAt && (now - latest.transcribedAt) < 45000 && !this.dismissedDoneIds.has(latest.id));
    return {
      ready: !!(this.se && this.se.xxlExe && fs.existsSync(this.se.xxlExe)),
      total: this.items.length,
      queueCount: (running ? 1 : 0) + queuedList.length,
      storageDir: this.settings ? this.settings.storageDir : '',
      starlinkAuto: !!(this.settings && this.settings.starlinkAuto),
      active: active ? {
        id: active.id,
        title: active.title,
        category: active.category,
        status: active.status,
        progress: active.progress || 0,
        statusMsg: active.statusMsg || '',
        livePreview: active.livePreview || '',
        duration: active.duration || 0,
        source: active.source || 'upload'
      } : null,
      recentDone: latest ? {
        id: latest.id,
        title: latest.title,
        category: latest.category,
        at: latest.at,
        transcribedAt: latest.transcribedAt || latest.at,
        duration: latest.duration || 0,
        durationText: fmtClock(latest.duration || 0),
        segCount: (latest.segments || []).length,
        preview: (latest.summary || (latest.text ? latest.text.replace(/\s+/g, ' ').slice(0, 120) : '')).trim(),
        text: String(latest.text || '').slice(0, 120000),
        folderPath: this.itemDirOf(latest),
        isFresh
      } : null
    };
  }

  // ---------- Subtitle Edit 引擎串行转写队列 ----------
  enqueue(id) {
    const it = this.items.find(x => x.id === id);
    if (!it) return Promise.resolve();
    if (this.activeId === id && !this.cancelled.has(id)) return this.queue;
    if (this.queuedIds.has(id)) return this.queue;
    this.cancelled.delete(id);
    this.queuedIds.add(id);
    if (it.status !== 'queued' && this.activeId !== id) {
      it.status = 'queued';
      it.statusMsg = '排队等待转写…';
      it.progress = 0;
      this.saveItemsSoon();
    }
    const job = this.queue.then(() => {
      this.queuedIds.delete(id);
      return this.runOne(id);
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async probeDuration(audioPath, ffmpegExe) {
    if (!ffmpegExe || !fs.existsSync(ffmpegExe)) return 0;
    return new Promise(resolve => {
      const p = spawn(ffmpegExe, ['-i', audioPath], { windowsHide: true });
      let err = '';
      p.stderr.on('data', d => { err += d.toString('utf8'); if (err.length > 16000) err = err.slice(-16000); });
      const t = setTimeout(() => { try { p.kill(); } catch (e) {} resolve(0); }, 15000);
      p.on('exit', () => {
        clearTimeout(t);
        const m = err.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        resolve(m ? Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3]) * 10) / 10 : 0);
      });
      p.on('error', () => { clearTimeout(t); resolve(0); });
    });
  }

  async convertToWav(audioPath, wavPath, ffmpegExe) {
    if (!ffmpegExe || !fs.existsSync(ffmpegExe)) throw new Error('未找到 Subtitle Edit 内置 ffmpeg.exe');
    return new Promise((resolve, reject) => {
      const p = spawn(ffmpegExe, ['-y', '-loglevel', 'error', '-i', audioPath, '-ar', '16000', '-ac', '1', wavPath], { windowsHide: true });
      let err = '';
      p.stderr.on('data', d => { err += d.toString('utf8'); });
      const t = setTimeout(() => { try { p.kill(); } catch (e) {} reject(new Error('ffmpeg 转码超时')); }, 300000);
      p.on('exit', code => {
        clearTimeout(t);
        if (code === 0 && fs.existsSync(wavPath)) resolve(wavPath);
        else reject(new Error('ffmpeg 转码失败：' + (err.trim() || 'exit ' + code)));
      });
      p.on('error', e => { clearTimeout(t); reject(e); });
    });
  }

  buildWhisperArgs(it, inputPath, outDir, se) {
    const model = it.model || this.settings.model || se.seDefaults.model || 'large-v3-turbo';
    const lang = it.lang != null && it.lang !== '' ? it.lang : (this.settings.lang || se.seDefaults.lang || 'zh');
    const rawExtra = this.settings.extraArgs || se.seDefaults.extraArgs || '--standard --compute_type float16';
    const extra = splitCliArgs(rawExtra);
    // 确保本机 CUDA 不会因缺少 compute_type 报错
    if (WIN && !extra.some(x => x === '--compute_type' || x === '-ct')) {
      extra.push('--compute_type', 'float16');
    }
    const args = [];
    if (lang && lang !== 'auto' && lang !== 'None') args.push('--language', lang);
    if (model) args.push('--model', model);
    args.push('--output_dir', outDir);
    args.push('--output_format', 'srt', 'txt', 'json');
    args.push('--beep_off');
    args.push(...extra);
    const prompt = String(this.settings.initialPrompt || '').trim();
    if (prompt && !extra.includes('--initial_prompt')) args.push('--initial_prompt', prompt);
    args.push(inputPath);
    return { args, model, lang: lang || 'auto' };
  }

  runWhisperProcess(xxlExe, args, it, t0) {
    return new Promise((resolve, reject) => {
      const env = Object.assign({}, process.env, {
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1'
      });
      const p = spawn(xxlExe, args, {
        windowsHide: true,
        cwd: path.dirname(xxlExe),
        env
      });
      this.activeProc = p;
      let stdoutTail = '', stderrTail = '', lineBuf = '';
      const onChunk = chunk => {
        const s = chunk.toString('utf8');
        lineBuf += s;
        const lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop();
        for (const l of lines) {
          const prog = parseProgressLine(l);
          if (prog) {
            it.livePreview = prog.text.slice(0, 120);
            if (it.duration > 0) {
              const pct = Math.min(99, Math.max(1, Math.round((prog.endSec / it.duration) * 100)));
              const elapsed = Math.max(1, (Date.now() - t0) / 1000);
              const eta = pct > 3 ? Math.round(elapsed * (100 - pct) / pct) : null;
              it.progress = pct;
              it.statusMsg = `Subtitle Edit 引擎转写中 ${pct}%（已用 ${Math.round(elapsed)}s${eta != null ? '，约剩 ' + eta + 's' : ''}）`;
            } else {
              it.statusMsg = `Subtitle Edit 引擎转写中（已处理至 ${fmtClock(prog.endSec)}）`;
            }
            this.saveItemsSoon();
          }
        }
      };
      p.stdout.on('data', d => {
        onChunk(d);
        stdoutTail = (stdoutTail + d.toString('utf8')).slice(-8000);
      });
      p.stderr.on('data', d => {
        onChunk(d);
        stderrTail = (stderrTail + d.toString('utf8')).slice(-8000);
      });
      p.on('error', e => {
        this.activeProc = null;
        reject(e);
      });
      p.on('exit', code => {
        this.activeProc = null;
        resolve({ code, stdout: stdoutTail, stderr: stderrTail });
      });
    });
  }

  async runOne(id) {
    const it = this.items.find(x => x.id === id);
    if (!it) return;
    if (this.cancelled.has(id)) {
      it.status = 'cancelled';
      it.statusMsg = '已取消转写';
      this.writeItemArtifacts(it);
      this.saveItemsNow();
      this.rebuildCatalogs();
      return;
    }

    const audioPath = this.itemFileOf(it, 'audioFile');
    if (!audioPath || !fs.existsSync(audioPath)) {
      it.status = 'error';
      it.statusMsg = '找不到本地音频文件';
      this.writeItemArtifacts(it);
      this.saveItemsNow();
      this.rebuildCatalogs();
      return;
    }

    this.activeId = id;
    it.status = 'running';
    it.progress = 1;
    it.livePreview = '';
    const t0 = Date.now();

    const jobTmp = path.join(this.tmpDir, `${id}_${Date.now()}`);
    fs.mkdirSync(jobTmp, { recursive: true });

    try {
      // 允许单测注入模拟转写器
      if (typeof this._opts.transcribeFn === 'function') {
        it.statusMsg = '正在转写…';
        this.saveItemsSoon();
        const res = await this._opts.transcribeFn(it, audioPath, jobTmp);
        if (this.cancelled.has(id)) throw new Error('CANCELLED');
        const srtContent = String(res.srt || '');
        const segments = Array.isArray(res.segments) ? res.segments : parseSrt(srtContent);
        const text = res.text != null ? String(res.text) : segmentsToText(segments);
        if (res.duration) it.duration = res.duration;
        this.applyTranscriptionResult(it, { srtContent, text, segments, elapsedSec: Math.round((Date.now() - t0) / 100) / 10 });
        return;
      }

      const se = this.refreshSE();
      if (!se.xxlExe || !fs.existsSync(se.xxlExe)) {
        throw new Error('未找到 Subtitle Edit 的 Faster-Whisper-XXL 引擎（请检查设置中的 Subtitle Edit 路径）');
      }

      if (!it.duration && se.ffmpegExe) {
        it.duration = await this.probeDuration(audioPath, se.ffmpegExe);
      }

      const { args, model, lang } = this.buildWhisperArgs(it, audioPath, jobTmp, se);
      it.model = model;
      it.lang = lang;
      it.statusMsg = `正在启动 Subtitle Edit 引擎（${model} · ${lang}）…`;
      this.saveItemsSoon();

      const harvestOutput = dir => {
        const outFiles = fs.readdirSync(dir);
        const srtFound = outFiles.find(f => /\.srt$/i.test(f));
        const txtFound = outFiles.find(f => /\.txt$/i.test(f));
        const srtContent = srtFound ? fs.readFileSync(path.join(dir, srtFound), 'utf8').replace(/^\uFEFF/, '') : '';
        const segments = srtContent ? parseSrt(srtContent) : [];
        let text = segments.length ? segmentsToText(segments) : '';
        if (!text && txtFound) {
          text = fs.readFileSync(path.join(dir, txtFound), 'utf8')
            .replace(/^\uFEFF/, '')
            .split(/\r?\n/)
            .map(l => l.replace(/^\[\s*(?:\d+:)?\d+:\d+(?:\.\d+)?\s*-->\s*(?:\d+:)?\d+:\d+(?:\.\d+)?\s*\]\s*/, '').trim())
            .filter(Boolean)
            .join('\n');
        }
        return { ok: !!(segments.length || text.trim()), srtContent, segments, text };
      };

      const runRunner = this._opts.runWhisperFn
        ? (exe, a, item, start) => this._opts.runWhisperFn(exe, a, item, start, jobTmp)
        : (exe, a, item, start) => this.runWhisperProcess(exe, a, item, start);

      let runRes = await runRunner(se.xxlExe, args, it, t0);
      if (this.cancelled.has(id)) throw new Error('CANCELLED');

      // Windows 上 Purfview Faster-Whisper-XXL (CTranslate2 + CUDA) 偶发在写完 .srt/.txt 后退出卸载 DLL 时报 0xC0000409 (3221226505)，
      // 与 Subtitle Edit 一致：先验产物是否有效落盘，有效则直接成功，避免白跑二次转码或丢弃结果。
      let harvested = harvestOutput(jobTmp);

      // 仅在未产出有效字幕且退出码非零时，才用 SE 内置 ffmpeg 转 16kHz 单声道 WAV 重试一次
      if (!harvested.ok && runRes.code !== 0 && se.ffmpegExe) {
        it.statusMsg = '音频格式兼容转码中（SE ffmpeg → 16kHz WAV）…';
        this.saveItemsSoon();
        const wavPath = path.join(jobTmp, 'normalized.wav');
        await this.convertToWav(audioPath, wavPath, se.ffmpegExe);
        const retry = this.buildWhisperArgs(it, wavPath, jobTmp, se);
        runRes = await runRunner(se.xxlExe, retry.args, it, t0);
        if (this.cancelled.has(id)) throw new Error('CANCELLED');
        harvested = harvestOutput(jobTmp);
      }

      if (!harvested.ok) {
        if (runRes.code !== 0) {
          const tail = (runRes.stderr || runRes.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ');
          throw new Error(`转写失败（exit ${runRes.code}）：${tail.slice(0, 260)}`);
        }
        throw new Error('引擎执行完成但未生成 .srt / .txt 输出文件');
      }

      const { srtContent, segments, text } = harvested;
      if (!it.duration && segments.length) it.duration = Math.ceil(segments[segments.length - 1].end || segments[segments.length - 1].t || 0);

      const elapsedSec = Math.round((Date.now() - t0) / 100) / 10;
      this.applyTranscriptionResult(it, { srtContent, text, segments, elapsedSec });
      this.notifyDone(it);
    } catch (e) {
      if (e.message === 'CANCELLED' || this.cancelled.has(id)) {
        it.status = 'cancelled';
        it.statusMsg = '已取消转写';
      } else {
        it.status = 'error';
        it.statusMsg = e.message || String(e);
      }
      it.progress = 0;
      this.writeItemArtifacts(it);
      this.saveItemsNow();
      this.rebuildCatalogs();
    } finally {
      this.activeId = null;
      this.activeProc = null;
      try { fs.rmSync(jobTmp, { recursive: true, force: true }); } catch (e) {}
      if (it._relocatePending) {
        try {
          this.syncItemDiskLocation(it);
          this.writeItemArtifacts(it);
          this.saveItemsNow();
          this.rebuildCatalogs();
        } catch (e) {}
      }
    }
  }

  applyTranscriptionResult(it, { srtContent, text, segments, elapsedSec }) {
    const dir = this.itemDirOf(it);
    fs.mkdirSync(dir, { recursive: true });
    const base = safeName(it.title, '未命名录音', 60);
    if (srtContent) {
      it.srtFile = base + '.srt';
      atomicWrite(path.join(dir, it.srtFile), srtContent);
    }
    it.txtFile = base + '.txt';
    atomicWrite(path.join(dir, it.txtFile), text || '');
    it.segments = segments || [];
    it.text = text || '';
    it.status = 'done';
    it.progress = 100;
    it.livePreview = '';
    it.transcribedAt = Date.now();
    it.elapsedSec = elapsedSec || 0;
    it.statusMsg = `转写完成 · ${it.segments.length} 句（用时 ${elapsedSec || 0} 秒 · ${it.model}）`;
    this.writeItemArtifacts(it);
    this.saveItemsNow();
    this.rebuildCatalogs();
  }

  notifyDone(it) {
    if (this._opts.silentNotify) return;
    const port = (this.hub && this.hub.cfg && this.hub.cfg.http && this.hub.cfg.http.port) || 8787;
    const url = `http://127.0.0.1:${port}/voice`;
    const title = `🎙 录音转写完成 · ${it.title}`;
    const body = `分类：${it.category} · ${it.segments.length} 句（${fmtClock(it.duration || 0)}）`;
    try {
      if (WIN && win && this.hub && this.hub.root) {
        win.queueToast(title, body, url, { category: 'starry.voice' }, path.join(this.hub.root, 'data'));
      } else if (MAC && mac) {
        mac.notify(title, body, url);
      }
    } catch (e) {}
  }

  // 在 Subtitle Edit 手动校对完 .srt 后，一键重新读取同步回 .txt / .md / 目录
  reloadSrt(id) {
    const it = this.getItem(id);
    const srtPath = this.itemFileOf(it, 'srtFile');
    if (!srtPath || !fs.existsSync(srtPath)) throw new Error('该记录还没有 .srt 字幕文件');
    const srtContent = fs.readFileSync(srtPath, 'utf8').replace(/^\uFEFF/, '');
    const segments = parseSrt(srtContent);
    if (!segments.length) throw new Error('.srt 文件解析为空');
    const text = segmentsToText(segments);
    const dir = this.itemDirOf(it);
    const base = safeName(it.title, '未命名录音', 60);
    it.txtFile = it.txtFile || (base + '.txt');
    atomicWrite(path.join(dir, it.txtFile), text);
    it.segments = segments;
    it.text = text;
    it.status = 'done';
    it.statusMsg = `已从 Subtitle Edit 字幕同步 · ${segments.length} 句`;
    this.writeItemArtifacts(it);
    this.saveItemsNow();
    this.rebuildCatalogs();
    return it;
  }

  // ---------- 上传 HTTP 流 ----------
  upload(u, req, res, json) {
    const rawName = String(u.searchParams.get('name') || 'recording.mp3');
    const ext = path.extname(rawName).toLowerCase() || '.mp3';
    if (!AUDIO_EXT.test(ext)) {
      req.resume();
      return json(res, 400, { ok: false, error: '不支持的音频格式（支持 mp3/m4a/wav/aac/ogg/opus/flac/amr/webm/mp4）' });
    }
    const tmpFile = path.join(this.tmpDir, `up_${Date.now()}_${crypto.randomBytes(3).toString('hex')}${ext}`);
    const ws = fs.createWriteStream(tmpFile);
    let bytes = 0, aborted = false;
    const maxBytes = 2 * 1024 * 1024 * 1024;
    req.on('data', c => {
      bytes += c.length;
      if (bytes > maxBytes && !aborted) {
        aborted = true;
        req.destroy();
        ws.destroy();
        try { fs.unlinkSync(tmpFile); } catch (e) {}
      }
    });
    req.pipe(ws);
    ws.on('finish', () => {
      if (aborted) return;
      try {
        if (bytes === 0) {
          try { fs.unlinkSync(tmpFile); } catch (e) {}
          return json(res, 400, { ok: false, error: '上传的文件为空' });
        }
        const it = this.createFromFile(tmpFile, {
          origName: rawName,
          title: u.searchParams.get('title') || '',
          category: u.searchParams.get('category') || '收件箱',
          tags: u.searchParams.get('tags') || '',
          note: u.searchParams.get('note') || '',
          lang: u.searchParams.get('lang') || '',
          model: u.searchParams.get('model') || '',
          device: this.detectDevice(u.searchParams.get('device'), req),
          source: 'upload',
          moveFile: true
        });
        json(res, 200, { ok: true, id: it.id, item: this.publicBrief(it) });
      } catch (e) {
        try { fs.unlinkSync(tmpFile); } catch (x) {}
        json(res, 400, { ok: false, error: e.message });
      }
    });
    ws.on('error', e => {
      try { fs.unlinkSync(tmpFile); } catch (x) {}
      json(res, 500, { ok: false, error: e.message });
    });
  }

  audio(id, req, res) {
    let it;
    try { it = this.getItem(id); } catch (e) { res.writeHead(404); return res.end(); }
    const file = this.itemFileOf(it, 'audioFile');
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const size = fs.statSync(file).size;
    const ext = path.extname(file).slice(1).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const m = String(req.headers.range || '').match(/bytes=(\d*)-(\d*)/);
    if (m) {
      let a = m[1] ? +m[1] : size - +m[2];
      let b = m[1] && m[2] ? +m[2] : size - 1;
      if (!m[1]) b = size - 1;
      a = Math.max(0, a);
      b = Math.min(b, size - 1);
      if (a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
      res.writeHead(206, {
        'Content-Type': type,
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${a}-${b}/${size}`,
        'Content-Length': b - a + 1
      });
      return fs.createReadStream(file, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
    fs.createReadStream(file).pipe(res);
  }

  download(id, u, res) {
    let it;
    try { it = this.getItem(id); } catch (e) { res.writeHead(404); return res.end(); }
    const fmt = String(u.searchParams.get('fmt') || 'txt').toLowerCase();
    const field = { txt: 'txtFile', srt: 'srtFile', md: 'mdFile', audio: 'audioFile' }[fmt] || 'txtFile';
    const file = this.itemFileOf(it, field);
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end('文件不存在'); }
    const ct = fmt === 'audio' ? (MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream') : 'text/plain; charset=utf-8';
    res.writeHead(200, {
      'Content-Type': ct,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`
    });
    fs.createReadStream(file).pipe(res);
  }

  // ---------- 视图格式化与查询（供前端 API 与 MCP 共用） ----------
  publicBrief(it) {
    const dir = this.itemDirOf(it);
    return {
      id: it.id,
      title: it.title,
      category: it.category,
      tags: it.tags || [],
      note: it.note || '',
      summary: it.summary || '',
      device: it.device || '电脑',
      source: it.source || 'upload',
      at: it.at,
      dateText: fmtLocalDateTime(it.at),
      duration: it.duration || 0,
      size: it.size || 0,
      status: it.status,
      statusMsg: it.statusMsg || '',
      progress: it.progress || 0,
      livePreview: it.livePreview || '',
      model: it.model || '',
      lang: it.lang || '',
      folderRel: it.folderRel || '',
      folderPath: dir,
      audioFile: it.audioFile || '',
      srtFile: it.srtFile || '',
      txtFile: it.txtFile || '',
      mdFile: it.mdFile || '',
      segCount: (it.segments || []).length,
      starCount: (it.stars || []).length,
      preview: (it.summary || it.note || (it.text ? it.text.replace(/\s+/g, ' ').slice(0, 160) : '')).trim()
    };
  }

  listRecords({ category, tag, query, status, limit = 100 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    const cat = String(category || '').trim();
    const tg = String(tag || '').trim().replace(/^#+/, '');
    const st = String(status || '').trim();
    let list = this.items.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    if (cat) list = list.filter(x => x.category === cat);
    if (tg) list = list.filter(x => (x.tags || []).includes(tg));
    if (st === 'active') list = list.filter(x => x.status === 'queued' || x.status === 'running');
    else if (st) list = list.filter(x => x.status === st);
    if (q) {
      list = list.filter(x => {
        const hay = `${x.title} ${x.category} ${(x.tags || []).join(' ')} ${x.note || ''} ${x.summary || ''} ${x.device || ''} ${x.text || ''}`.toLowerCase();
        return hay.includes(q);
      });
    }
    const maxN = Math.min(500, Math.max(1, Number(limit) || 100));
    return {
      total: list.length,
      storageDir: this.settings.storageDir,
      indexFile: path.join(this.settings.storageDir, '目录.md'),
      categories: this.settings.categories.map(c => ({ name: c, count: this.items.filter(x => x.category === c).length })),
      tags: this.tagStats(),
      items: list.slice(0, maxN).map(x => this.publicBrief(x))
    };
  }

  tagStats() {
    const m = {};
    for (const it of this.items) for (const t of (it.tags || [])) m[t] = (m[t] || 0) + 1;
    return Object.entries(m).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));
  }

  readRecord({ id, format = 'text', offset = 0, limit = 200 } = {}) {
    const it = this.getItem(id);
    const meta = this.publicBrief(it);
    const off = Math.max(0, Number(offset) || 0);
    const lim = Math.min(1000, Math.max(1, Number(limit) || 200));
    const starred = (it.segments || []).filter(s => (it.stars || []).includes(s.t));
    if (format === 'markdown') {
      const mdPath = this.itemFileOf(it, 'mdFile');
      const content = mdPath && fs.existsSync(mdPath) ? fs.readFileSync(mdPath, 'utf8') : this.buildItemMarkdown(it);
      return { meta, format, content };
    }
    if (format === 'srt') {
      const srtPath = this.itemFileOf(it, 'srtFile');
      const content = srtPath && fs.existsSync(srtPath) ? fs.readFileSync(srtPath, 'utf8') : '';
      return { meta, format, content };
    }
    if (format === 'segments') {
      const segs = (it.segments || []).slice(off, off + lim).map(s => ({
        t: s.t,
        clock: fmtClock(s.t),
        end: s.end,
        text: s.text,
        star: (it.stars || []).includes(s.t)
      }));
      return { meta, format, totalSegments: (it.segments || []).length, offset: off, segments: segs, starred };
    }
    // 默认 text：带时间戳或纯文本（长文支持按段分页）
    const allSegs = it.segments || [];
    if (allSegs.length) {
      const slice = allSegs.slice(off, off + lim);
      return {
        meta,
        format: 'text',
        totalSegments: allSegs.length,
        offset: off,
        hasMore: off + slice.length < allSegs.length,
        starred: starred.map(s => `[${fmtClock(s.t)}] ${s.text}`),
        text: slice.map(s => `[${fmtClock(s.t)}] ${s.text}`).join('\n')
      };
    }
    return { meta, format: 'text', totalSegments: 0, offset: 0, hasMore: false, starred: [], text: it.text || '' };
  }

  searchRecords({ query, category, tag, limit = 20 } = {}) {
    const q = String(query || '').trim();
    if (!q) throw new Error('请提供搜索关键词 query');
    const qLo = q.toLowerCase();
    const cat = String(category || '').trim();
    const tg = String(tag || '').trim().replace(/^#+/, '');
    const maxN = Math.min(100, Math.max(1, Number(limit) || 20));
    const hits = [];
    for (const it of this.items.slice().sort((a, b) => (b.at || 0) - (a.at || 0))) {
      if (cat && it.category !== cat) continue;
      if (tg && !(it.tags || []).includes(tg)) continue;
      const segHits = [];
      for (const s of (it.segments || [])) {
        if (String(s.text || '').toLowerCase().includes(qLo)) {
          segHits.push({ t: s.t, clock: fmtClock(s.t), text: s.text });
          if (segHits.length >= 8) break;
        }
      }
      const metaHit = `${it.title} ${it.note || ''} ${it.summary || ''} ${(it.tags || []).join(' ')}`.toLowerCase().includes(qLo);
      if (segHits.length || metaHit) {
        hits.push({
          id: it.id,
          title: it.title,
          category: it.category,
          tags: it.tags || [],
          dateText: fmtLocalDateTime(it.at),
          duration: it.duration || 0,
          folderPath: this.itemDirOf(it),
          matches: segHits
        });
        if (hits.length >= maxN) break;
      }
    }
    return { query: q, count: hits.length, results: hits };
  }

  updateRecord(body) {
    body = body || {};
    const it = this.getItem(body.id);
    let needMove = false;
    if (typeof body.title === 'string' && body.title.trim()) {
      const next = safeName(body.title.trim(), it.title, 60);
      if (next !== it.title) { it.title = next; needMove = true; }
    }
    if (typeof body.category === 'string' && body.category.trim()) {
      const nextCat = this.ensureCategory(body.category.trim());
      if (nextCat !== it.category) { it.category = nextCat; needMove = true; }
    }
    if (body.tags !== undefined) it.tags = parseTags(body.tags);
    if (typeof body.addTag === 'string' && body.addTag.trim()) {
      it.tags = parseTags([...(it.tags || []), body.addTag.trim()]);
    }
    if (typeof body.removeTag === 'string') {
      it.tags = (it.tags || []).filter(t => t !== body.removeTag);
    }
    if (typeof body.note === 'string') it.note = body.note.slice(0, 5000);
    if (typeof body.summary === 'string') it.summary = body.summary.slice(0, 1000);
    if (body.star != null) {
      const t = +body.star;
      it.stars = (it.stars || []).includes(t) ? it.stars.filter(x => x !== t) : (it.stars || []).concat(t);
    }
    if (needMove) this.syncItemDiskLocation(it);
    this.writeItemArtifacts(it);
    this.saveItemsNow();
    this.rebuildCatalogs();
    return it;
  }

  deleteRecord(id, removeFiles = true) {
    const it = this.getItem(id);
    if (this.activeId === id) {
      this.cancelled.add(id);
      killProcTree(this.activeProc);
    }
    const dir = this.itemDirOf(it);
    this.items = this.items.filter(x => x.id !== id);
    if (removeFiles && dir && fs.existsSync(dir)) {
      const rootResolved = path.resolve(it.rootDir || this.settings.storageDir);
      const dirResolved = path.resolve(dir);
      if (dirResolved.startsWith(rootResolved + path.sep)) {
        try { fs.rmSync(dirResolved, { recursive: true, force: true }); } catch (e) {}
      }
    }
    this.saveItemsNow();
    this.rebuildCatalogs();
    return { deleted: id };
  }

  // ---------- 分类目录管理 ----------
  manageCategory(o) {
    o = o || {};
    const op = String(o.op || 'list');
    if (op === 'add') {
      const name = safeName(o.name, '', 32);
      if (!name) throw new Error('分类名称不能为空');
      this.ensureCategory(name);
      this.rebuildCatalogs();
      return { categories: this.settings.categories };
    }
    if (op === 'rename') {
      const oldName = String(o.oldName || '').trim();
      const newName = safeName(o.newName, '', 32);
      if (!oldName || !newName) throw new Error('请填写原分类名和新分类名');
      if (oldName === '收件箱') throw new Error('「收件箱」是默认分类，不能改名');
      if (!this.settings.categories.includes(oldName)) throw new Error('找不到分类：' + oldName);
      if (this.settings.categories.includes(newName) && newName !== oldName) throw new Error('分类已存在：' + newName);
      this.settings.categories = this.settings.categories.map(c => c === oldName ? newName : c);
      if (this.settings.starlinkCategory === oldName) this.settings.starlinkCategory = newName;
      this.ensureCategory(newName);
      for (const it of this.items) {
        if (it.category === oldName) {
          it.category = newName;
          this.syncItemDiskLocation(it);
          this.writeItemArtifacts(it);
        }
      }
      // 清理空的旧分类目录（仅剩 目录.md 时）
      const oldDir = path.join(this.settings.storageDir, safeName(oldName, '', 32));
      if (fs.existsSync(oldDir)) {
        try {
          const rest = fs.readdirSync(oldDir).filter(f => f !== '目录.md');
          if (!rest.length) fs.rmSync(oldDir, { recursive: true, force: true });
        } catch (e) {}
      }
      this.saveSettings();
      this.saveItemsNow();
      this.rebuildCatalogs();
      return { categories: this.settings.categories };
    }
    if (op === 'del') {
      const name = String(o.name || '').trim();
      if (!name || name === '收件箱') throw new Error('「收件箱」不能删除');
      this.settings.categories = this.settings.categories.filter(c => c !== name);
      if (this.settings.starlinkCategory === name) this.settings.starlinkCategory = '收件箱';
      for (const it of this.items) {
        if (it.category === name) {
          it.category = '收件箱';
          this.syncItemDiskLocation(it);
          this.writeItemArtifacts(it);
        }
      }
      const oldDir = path.join(this.settings.storageDir, safeName(name, '', 32));
      if (fs.existsSync(oldDir)) {
        try {
          const rest = fs.readdirSync(oldDir).filter(f => f !== '目录.md');
          if (!rest.length) fs.rmSync(oldDir, { recursive: true, force: true });
        } catch (e) {}
      }
      this.saveSettings();
      this.saveItemsNow();
      this.rebuildCatalogs();
      return { categories: this.settings.categories };
    }
    return { categories: this.settings.categories };
  }

  // ---------- 本地打开文件夹 / Subtitle Edit / 文件夹选择弹窗（仅 PC） ----------
  openPathOnHost(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) throw new Error('路径不存在：' + targetPath);
    if (WIN) {
      spawn('explorer.exe', [targetPath], { detached: true, windowsHide: false }).unref();
    } else if (MAC) {
      mac.open(targetPath);
    } else {
      spawn('xdg-open', [targetPath], { detached: true, stdio: 'ignore' }).unref();
    }
    return { opened: targetPath };
  }

  openInSubtitleEdit(id) {
    if (!WIN) throw new Error('仅 Windows 电脑支持直接拉起 Subtitle Edit');
    const se = this.refreshSE();
    if (!se.seExe || !fs.existsSync(se.seExe)) throw new Error('未找到 SubtitleEdit.exe');
    const it = this.getItem(id);
    const srtPath = this.itemFileOf(it, 'srtFile');
    const audioPath = this.itemFileOf(it, 'audioFile');
    const target = (srtPath && fs.existsSync(srtPath)) ? srtPath : audioPath;
    if (!target || !fs.existsSync(target)) throw new Error('没有可打开的字幕或音频文件');
    spawn(se.seExe, [target], { detached: true, windowsHide: false }).unref();
    return { opened: target };
  }

  async pickStorageDir() {
    if (!WIN) throw new Error('请在设置中直接输入保存路径');
    const ps = "Add-Type -AssemblyName System.Windows.Forms; $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='选择群星录音归档根目录'; $d.SelectedPath=$env:STARRY_CUR_DIR; if($d.ShowDialog() -eq 'OK'){ [Console]::Out.Write($d.SelectedPath) }";
    const picked = await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], {
        windowsHide: true,
        env: Object.assign({}, process.env, { STARRY_CUR_DIR: this.settings.storageDir })
      });
      let out = '', err = '';
      p.stdout.on('data', d => { out += d.toString('utf8'); });
      p.stderr.on('data', d => { err += d.toString('utf8'); });
      p.on('error', reject);
      p.on('exit', () => resolve(out.trim()));
    });
    if (!picked) return { cancelled: true, storageDir: this.settings.storageDir };
    this.settings.storageDir = path.resolve(picked);
    this.saveSettings();
    this.ensureStorageDirs();
    this.rebuildCatalogs();
    return { cancelled: false, storageDir: this.settings.storageDir };
  }

  // ---------- HTTP API 入口 ----------
  async api(u, body, req) {
    const p = u.pathname;
    if (p === '/api/voice') {
      const se = this.refreshSE();
      const res = this.listRecords({
        category: u.searchParams.get('category'),
        tag: u.searchParams.get('tag'),
        query: u.searchParams.get('q'),
        status: u.searchParams.get('status'),
        limit: u.searchParams.get('limit') || 200
      });
      const activeJobs = this.items.filter(x => x.status === 'running' || x.status === 'queued').map(x => this.publicBrief(x));
      return Object.assign(res, {
        activeJobs,
        settings: this.settings,
        langs: DEFAULT_LANGS,
        se: {
          found: se.found,
          seDir: se.seDir,
          hasXxl: !!(se.xxlExe && fs.existsSync(se.xxlExe)),
          hasSeExe: !!(se.seExe && fs.existsSync(se.seExe)),
          hasFfmpeg: !!(se.ffmpegExe && fs.existsSync(se.ffmpegExe)),
          models: se.models,
          seDefaults: se.seDefaults
        }
      });
    }
    if (p === '/api/voice/item') {
      const it = this.getItem(u.searchParams.get('id'));
      return {
        item: Object.assign(this.publicBrief(it), {
          segments: it.segments || [],
          text: it.text || '',
          stars: it.stars || [],
          engine: it.engine || '',
          elapsedSec: it.elapsedSec || 0,
          transcribedAt: it.transcribedAt || 0
        })
      };
    }
    if (p === '/api/voice/catalog') {
      const file = path.join(this.settings.storageDir, '目录.md');
      if (!fs.existsSync(file)) this.rebuildCatalogs();
      return { path: file, markdown: fs.readFileSync(file, 'utf8') };
    }
    if (p === '/api/voice/update') {
      const it = this.updateRecord(body);
      return { item: Object.assign(this.publicBrief(it), { segments: it.segments || [], text: it.text || '', stars: it.stars || [] }) };
    }
    if (p === '/api/voice/delete') {
      return this.deleteRecord(body.id, body.removeFiles !== false);
    }
    if (p === '/api/voice/retry') {
      const it = this.getItem(body.id);
      if (body.lang != null) it.lang = String(body.lang);
      if (body.model != null && body.model) it.model = String(body.model);
      this.enqueue(it.id).catch(() => {});
      return { item: this.publicBrief(it) };
    }
    if (p === '/api/voice/cancel') {
      const id = String(body.id || '');
      const it = this.getItem(id);
      this.cancelled.add(id);
      this.queuedIds.delete(id);
      if (this.activeId === id && this.activeProc) {
        killProcTree(this.activeProc);
      } else if (it.status === 'queued') {
        it.status = 'cancelled';
        it.statusMsg = '已取消转写';
        this.writeItemArtifacts(it);
        this.saveItemsNow();
        this.rebuildCatalogs();
      }
      return { item: this.publicBrief(it) };
    }
    if (p === '/api/voice/reload-srt') {
      const it = this.reloadSrt(body.id);
      return { item: Object.assign(this.publicBrief(it), { segments: it.segments || [], text: it.text || '', stars: it.stars || [] }) };
    }
    if (p === '/api/voice/categories') {
      return this.manageCategory(body);
    }
    if (p === '/api/voice/settings') {
      const o = body || {};
      if (typeof o.storageDir === 'string' && o.storageDir.trim()) {
        const nextDir = path.resolve(o.storageDir.trim());
        fs.mkdirSync(nextDir, { recursive: true });
        this.settings.storageDir = nextDir;
      }
      if (typeof o.seDir === 'string') this.settings.seDir = o.seDir.trim();
      if (typeof o.model === 'string') this.settings.model = o.model.trim();
      if (typeof o.lang === 'string') this.settings.lang = o.lang.trim();
      if (typeof o.extraArgs === 'string') this.settings.extraArgs = o.extraArgs.trim();
      if (typeof o.initialPrompt === 'string') this.settings.initialPrompt = o.initialPrompt.trim().slice(0, 500);
      if (typeof o.starlinkAuto === 'boolean') this.settings.starlinkAuto = o.starlinkAuto;
      if (typeof o.starlinkCategory === 'string' && o.starlinkCategory.trim()) {
        this.settings.starlinkCategory = this.ensureCategory(o.starlinkCategory.trim());
      }
      if (o.starlinkMaxMb != null && Number(o.starlinkMaxMb) > 0) {
        this.settings.starlinkMaxMb = Math.min(4096, Math.max(10, Number(o.starlinkMaxMb)));
      }
      this.saveSettings();
      this.ensureStorageDirs();
      this.refreshSE();
      this.rebuildCatalogs();
      return { settings: this.settings, se: this.se };
    }
    if (p === '/api/voice/pick-dir') {
      return await this.pickStorageDir();
    }
    if (p === '/api/voice/open') {
      const kind = String(body.kind || 'root');
      if (kind === 'root') return this.openPathOnHost(this.settings.storageDir);
      if (kind === 'index') return this.openPathOnHost(path.join(this.settings.storageDir, '目录.md'));
      if (kind === 'item') return this.openPathOnHost(this.itemDirOf(this.getItem(body.id)));
      if (kind === 'se') return this.openInSubtitleEdit(body.id);
      throw new Error('未知打开类型：' + kind);
    }
    if (p === '/api/voice/rebuild') {
      for (const it of this.items) this.writeItemArtifacts(it);
      this.rebuildCatalogs();
      return { rebuilt: this.items.length, indexFile: path.join(this.settings.storageDir, '目录.md') };
    }
    if (p === '/api/voice/hud') {
      return this.hudSnapshot();
    }
    if (p === '/api/voice/import-paths') {
      return this.importLocalPaths(body.paths, body, req);
    }
    if (p === '/api/voice/dismiss-done') {
      return this.dismissDone(body.id);
    }
    throw new Error('没有这个接口：' + p);
  }

  async probe() {
    const running = this.items.filter(x => x.status === 'running').length;
    const queued = this.items.filter(x => x.status === 'queued').length;
    return {
      _note: {
        total: this.items.length,
        running,
        queued,
        storageDir: this.settings ? this.settings.storageDir : '',
        starlinkAuto: !!(this.settings && this.settings.starlinkAuto),
        seReady: !!(this.se && this.se.xxlExe && fs.existsSync(this.se.xxlExe))
      }
    };
  }

  actions() {
    return {
      list: async (a) => this.listRecords(a || {}),
      read: async (a) => this.readRecord(a || {}),
      search: async (a) => this.searchRecords(a || {}),
      update: async (a) => this.publicBrief(this.updateRecord(a || {})),
      hud: async () => this.hudSnapshot(),
      importPaths: async (a) => this.importLocalPaths((a || {}).paths, a || {}),
      dismissDone: async (a) => this.dismissDone((a || {}).id),
      openRoot: async () => this.openPathOnHost(this.settings.storageDir),
      rebuild: async () => { this.rebuildCatalogs(); return '目录索引已重建：' + path.join(this.settings.storageDir, '目录.md'); },
      toggleStarlinkAuto: async (a) => {
        const next = a && typeof a.enabled === 'boolean' ? a.enabled : !this.settings.starlinkAuto;
        this.settings.starlinkAuto = next;
        this.saveSettings();
        return next ? '已开启：手机经星链分享音频将自动转写' : '已关闭星链音频自动转写';
      }
    };
  }
}

module.exports = VoiceAdapter;
module.exports.parseSrt = parseSrt;
module.exports.parseProgressLine = parseProgressLine;
module.exports.detectSubtitleEdit = detectSubtitleEdit;
module.exports.safeName = safeName;
module.exports.mdLink = mdLink;
