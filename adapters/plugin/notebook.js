// 能力：notebook（英语学习笔记本）。
// 随手一收：手机「分享 → 收进群星」/ 面板里粘链接 / 油猴脚本，把一个视频的出处（平台、博主、标题、链接）、
// 整段字幕、我的想法存下来；可以当场或攒着让 AI 用「第一性原理」总结；和欧路生词本、猜/查标记放在同一个笔记本里。
//   · 字幕来源：B 站（官方字幕 json，拿不到就下音频本机识别）、小红书（页面里的视频直链 → 本机识别）、
//     YouTube（油猴脚本在浏览器里取好再交）、手机屏幕上读到的（群星取词 / 群星字幕交上来的）
//   · 本机识别：caption/.venv 里的 SenseVoice + silero VAD（notebook/transcribe.py），第一次用会自动 pip 装 av 解码
//   · 存储：data/notebook/items.json；平台图标 data/notebook/icons/<平台>.png（手机交上来的 App 图标）
//   · 同步：每条存成 Markdown 放到 Koofr「群星/英语笔记/<平台>/<博主>/」（复用群星链接的 Koofr 凭据）
const Adapter = require('../../lib/adapter');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn } = require('child_process');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

const PLATFORMS = {
  xhs: { name: '小红书', pkgs: ['com.xingin.xhs'], hosts: ['xiaohongshu.com', 'xhslink.com', 'xhscdn.com'], color: '#ff2442', mark: '小' },
  bili: { name: '哔哩哔哩', pkgs: ['tv.danmaku.bili', 'com.bilibili.app.in', 'tv.danmaku.bilibilihd'], hosts: ['bilibili.com', 'b23.tv'], color: '#fb7299', mark: 'B' },
  yt: { name: 'YouTube', pkgs: ['com.google.android.youtube', 'app.revanced.android.youtube'], hosts: ['youtube.com', 'youtu.be'], color: '#ff4e45', mark: '▶' },
  ins: { name: 'Instagram', pkgs: ['com.instagram.android'], hosts: ['instagram.com', 'instagr.am'], color: '#e1306c', mark: 'IG' },
  tiktok: { name: 'TikTok', pkgs: ['com.zhiliaoapp.musically', 'com.ss.android.ugc.trill'], hosts: ['tiktok.com'], color: '#69c9d0', mark: 'TT' },
  douyin: { name: '抖音', pkgs: ['com.ss.android.ugc.aweme'], hosts: ['douyin.com', 'iesdouyin.com'], color: '#25f4ee', mark: '抖' },
  eudic: { name: '欧路词典', pkgs: ['com.eusoft.eudic'], hosts: ['eudic.net'], color: '#3d7bff', mark: '欧' },
  web: { name: '网页', pkgs: [], hosts: [], color: '#8ad1ff', mark: '网' },
  life: { name: '日常', pkgs: [], hosts: [], color: '#7ee8b0', mark: '日' },
  local: { name: '本地视频', pkgs: [], hosts: [], color: '#b48aff', mark: '片' }
};
const MEDIA_EXT = /\.(mp4|mkv|webm|mov|m4v|avi|flv|ts|mp3|m4a|aac|wav|flac|ogg|opus)$/i;
const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg' };
// 转写设置（界面里改，存 data/notebook/asr.json）
const ASR_DEF = { engine: 'whisper', model: 'large-v3-turbo', device: 'auto', compute: 'auto', lang: 'en', autoAi: true, watch: true, watchDir: '', watchSince: 0 };
const WHISPER_MODELS = [
  { id: 'large-v3-turbo', name: 'large-v3-turbo', size: '1.6GB', note: '推荐：准、快，快语速也行' },
  { id: 'large-v3', name: 'large-v3', size: '3GB', note: '最准，最慢；显卡建议 6GB 显存以上' },
  { id: 'distil-large-v3', name: 'distil-large-v3', size: '1.5GB', note: '只认英语，比 turbo 再快一点' },
  { id: 'medium.en', name: 'medium.en', size: '1.5GB', note: '只认英语，中等' },
  { id: 'small.en', name: 'small.en', size: '480MB', note: '只认英语，CPU 也很快，准度一般' }
];

// 类型（学到的是什么）：固定几个，可在 labels.json 里改名改色；清单（放进哪一堆）：随便建，存 lists.json
const LABELS_DEF = [
  { id: 'vocab', name: '词汇', color: '#7ee8b0' },
  { id: 'expr', name: '表达', color: '#8ad1ff' },
  { id: 'mindset', name: 'English mindset', color: '#ffd27a' },
  { id: 'tone', name: '语气', color: '#ff9ecb' }
];
// 精看页「按目的标重点」：目的 → 给 AI 的说明
const GOALS = {
  expr: '练表达：母语者在什么情景下怎么说、怎么回，值得我学着说的句子',
  mindset: '练 English mindset / insight：体现母语者思维方式、观点和洞察的地方，看完能换个角度想问题',
  tone: '练语气：同一个意思换种说法时语气和分寸的差别，委婉、自嘲、强调、打太极之类',
  vocab: '积累词汇：值得记的词和固定搭配，以及它们出现的上下文'
};

// ---------- 提示词 ----------
const PROMPT_FP = `你是一位帮助中文母语者建立"英语思维"的老师。讲解方法是"第一性原理"：不给死记的规则，而是从这个词/结构最核心的画面或功能出发，推出母语者为什么在这个场景会这样选。

示例（这就是我想要的思考模子）：
在数据筛选里，条件是 equal（完全相等）时一般用 drop；条件是 contain（包含）时一般用 keep。
- 第一性：equal 是精确匹配，命中的往往是"我知道我不要的那几个具体值"——目标是把它们去掉，所以动词是 drop。
- contain 是部分匹配，命中的是"一类我想留下的东西"——目标是保留，所以动词是 keep。
- 推论：先问"这个操作的目的是去掉还是留下"，再选动词。看到新场景也用同一个问题去推。

请按下面的结构讲解【{expr}】在【{sent}】里的用法（原句来自{src}）：
1. 核心画面：这个词/结构最本源的意象或功能是什么（一句话，能画出来）
2. 从画面推到这里：为什么在这句话里是这个意思
3. 母语者的选择：和 1–3 个容易混的近义说法对比，各自的核心画面不同在哪，为什么这里选它
4. 可迁移的规律：一句话总结一个"看到 X 就想到 Y"的判断问题，能用到别的场景
5. 自测：给 2 个新场景让我选词或改写，答案放最后
要求：中文讲解，英文例句；词源、意象说法不确定时直说"不确定"，不要编；总长度控制在 250 字以内。`;

const PROMPT_CLIP = `你是我的英语口语教练。我是中文母语者，目标只有一个：积累"在什么情景下，母语者怎么说、怎么回"，以后同样的情景我能张口就用。
下面是{src}视频《{title}》的字幕（语音识别可能有错，按上下文理解就行，不用指出）。

从里面挑 3–6 个「情景」：有人在某种处境下说了一句 / 回了一句，而这个说法值得学（日常高频、中文母语者想不到或说不地道的）。每个情景严格 4 行：

**情景**：一句话说处境（谁对谁、什么场合，比如"被当众问择偶标准，想打太极"）
**原话**：英文原句 —— 中文意思
**味道**：几个字的语气 + 一句话说为什么这么说管用
**我来用**：我生活里遇到类似情景能直接说的一句英文

不要开场白、不要总结视频、不要讲语法、不要逐词翻译、不要练习题。没把握的跳过。{noteLine}
{json}
—— 字幕 ——
{transcript}`;

const PROMPT_JSON_TAIL = `最后另起一行，输出一个 JSON 代码块（\`\`\`json），内容和上面一致，供程序存进情景库：
{"summary":"视频在说什么，一句话","scenes":[{"scene":"情景","say":"英文原话","zh":"中文意思","vibe":"语气几个字","why":"为什么管用一句话","mine":"我来用的英文句子","tags":["情景类型，如 回避问题 / 自嘲 / 夸人 / 拒绝 / 安慰 / 寒暄"]}],"labels":["这个视频主要能学到什么，从 vocab（词汇）/ expr（表达）/ mindset（思维方式、洞察）/ tone（语气）里选 1–2 个"]}`;

const PROMPT_LINE = `我在{src}看视频《{title}》，听到这句，想知道母语者在什么情景下这么说、我怎么用。
上文：
{ctx}
→ 这句：{line}

严格 3 行，总共不超过 80 字：
**情景**：什么处境下会这么说
**味道**：语气几个字 + 一句话为什么这么说
**我来用**：一句我能直接说的英文
不要别的。`;

const PROMPT_FOCUS = `我是中文母语者，在用英语视频学英语。这次看这个视频的目的：{goal}
下面是{src}视频《{title}》的字幕，每行开头方括号里是秒数（语音识别可能有错，按上下文理解）。

按这个目的，挑出 3–5 段最值得我精看的地方（一段可以跨几行），按时间顺序。只输出一个 JSON 代码块，不要别的：
\`\`\`json
{"segs":[{"t":起始秒数,"end":结束秒数,"title":"这段在说什么，十个字以内","why":"为什么值得看、看的时候注意什么，一句中文","quote":"这段里最值得学的一句英文原话"}]}
\`\`\`
t 和 end 用字幕里出现过的秒数。符合目的的地方少就少挑，不要硬凑。{noteLine}
—— 字幕 ——
{transcript}`;

const PROMPT_ANNO = `我是中文母语者，在用英语视频学英语，目标是英语思维和口语表达。下面是{src}视频《{title}》的字幕，每行开头方括号里是秒数（语音识别可能有错，按上下文理解）。

按下面四类，给值得学的地方做标注。每类挑最值得的 2–6 处，没有合适的就少挑，不要硬凑：
- vocab（词汇）：值得记的词或固定搭配。note 写：这里的意思 + 一个常见搭配或例子
- expr（表达）：可以直接学着说的句子或句式。note 写：什么情景下用、我可以怎么套用
- mindset（English mindset / insight）：体现母语者思维方式、观点或洞察的地方。note 写：背后的思路，和中文的想法有什么不同
- tone（语气）：语气和分寸，比如委婉、自嘲、强调、打太极。note 写：这样说传达了什么态度，换种说法会差在哪
只输出一个 JSON 代码块，不要别的：
\`\`\`json
{"anno":[{"t":秒数,"label":"vocab","key":"标注的英文原文（词、短语或整句）","note":"中文解释，一两句"}]}
\`\`\`
t 用字幕里出现过的秒数。{noteLine}
—— 字幕 ——
{transcript}`;

const PROMPT_TR = `把下面每一行英文字幕翻译成自然的中文口语（意译，像中文字幕那样，不要翻译腔）。行和行之间可能是一句话被断开，结合上下文翻，但每行都要有对应的译文。
只输出一个 JSON 代码块：\`\`\`json
{"zh":["第 1 行的中文","第 2 行的中文"]}
\`\`\`
数组长度必须是 {n}。
—— 字幕（{n} 行）——
{lines}`;

const PROMPT_WEEK = `这是我这周所有的英语记录（视频字幕摘录、我的想法、欧路新加的生词、猜/查标记）。
请（简洁，不要开场白）：
1. 把这周的情景按类型归类（回避问题 / 自嘲 / 夸人 / 拒绝 / 安慰 / 寒暄……），每类列出"情景 → 一句最好用的说法"
2. 挑最值得复习的 10 个，卡片格式：正面（情景，中文）| 背面（英文说法 + 一句为什么）
3. 指出我反复查、还没掌握的词
—— 记录 ——
{body}`;

const fill = (t, o) => t.replace(/\{(\w+)\}/g, (_, k) => o[k] == null ? '' : String(o[k]));

// ---------- 小工具 ----------
function fetchRaw(url, opt = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(new Error('链接不对：' + url)); }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: opt.method || 'GET', timeout: opt.timeout || 20000,
      headers: Object.assign({ 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' }, opt.headers || {}) }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 6) {
        res.resume();
        return resolve(fetchRaw(new URL(res.headers.location, u).toString(), opt, hops + 1));
      }
      if (opt.toFile) {
        const out = fs.createWriteStream(opt.toFile); let n = 0;
        res.on('data', d => { n += d.length; if (n > (opt.max || 600e6)) req.destroy(new Error('文件太大')); });
        res.pipe(out); out.on('finish', () => resolve({ status: res.statusCode, url: u.toString(), headers: res.headers, size: n }));
        out.on('error', reject); return;
      }
      const chunks = []; let n = 0;
      res.on('data', d => { n += d.length; if (n > (opt.max || 20e6)) req.destroy(new Error('太大')); chunks.push(d); });
      res.on('end', () => resolve({ status: res.statusCode, url: u.toString(), headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('超时')));
    if (opt.body) req.write(opt.body);
    req.end();
  });
}
const getJson = async (url, headers) => {
  const r = await fetchRaw(url, { headers });
  const t = r.body.toString('utf8');
  try { return JSON.parse(t); } catch (e) { throw new Error('接口返回的不是 JSON（HTTP ' + r.status + '，可能被风控）'); }
};

function firstUrl(s) { const m = String(s || '').match(/https?:\/\/[^\s"'<>，。！、）)】]+/); return m ? m[0] : ''; }
function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch (e) { return ''; } }
function platformOf(o) {
  const h = hostOf(o.url || '');
  for (const [k, p] of Object.entries(PLATFORMS)) {
    if (o.pkg && p.pkgs.includes(o.pkg)) return k;
    if (h && p.hosts.some(x => h === x || h.endsWith('.' + x))) return k;
  }
  if (/小红书/.test(o.text || '')) return 'xhs';
  if (/哔哩哔哩|bilibili/i.test(o.text || '')) return 'bili';
  return o.url ? 'web' : 'life';
}
// 分享文字里尽量把标题、作者抠出来（各家 App 的分享文案格式不一样）
function parseShare(text, platform) {
  const t = String(text || '').trim(); const r = {};
  if (platform === 'bili') { const m = t.match(/【(.+?)-哔哩哔哩】/) || t.match(/【(.+?)】/); if (m) r.title = m[1]; }
  if (platform === 'xhs') {
    const m = t.match(/^(.*?)(?:\s+https?:\/\/|\s*复制本条信息)/s);
    if (m) r.title = m[1].replace(/^[\d.]+\s*/, '').replace(/[，,]?\s*$/, '').replace(/^.*?发布了一篇小红书笔记，快来看吧！\s*😆\s*\S+\s*😆\s*/, '').trim().slice(0, 120);
    const a = t.match(/^(.+?)发布了一篇小红书笔记/); if (a) r.author = a[1].trim();
  }
  if (!r.title) { const line = t.replace(/https?:\/\/\S+/g, '').trim().split('\n')[0]; if (line) r.title = line.slice(0, 120); }
  return r;
}
// 同一个视频的识别号：分享链接后面的追踪参数每次都不一样，不能整条比
function videoKey(url) {
  url = String(url || ''); if (!url) return '';
  const km = url.match(/\/(?:reel|reels|p|tv|video|shorts)\/([\w-]{6,})|[?&]v=([\w-]{11})|youtu\.be\/([\w-]{11})|[0-9a-f]{24}|BV[0-9A-Za-z]{10}|xhslink\.com\/[\w\/]+/);
  return km ? (km[1] || km[2] || km[3] || km[0]) : url.split('?')[0];
}
const safeName = s => String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 60) || '未命名';
const englishish = s => (String(s).match(/[A-Za-z]{2,}/g) || []).length;

class NotebookAdapter extends Adapter {
  constructor() { super('notebook', ['notebook']); this.items = []; this.busy = new Set(); this.asrQueue = Promise.resolve(); this.koofr = { ok: null, msg: '未同步' }; }

  async init(hub) {
    this.hub = hub;
    this.dir = path.join(hub.root, 'data', 'notebook');
    this.iconDir = path.join(this.dir, 'icons');
    this.tmp = path.join(this.dir, 'tmp');
    for (const d of [this.dir, this.iconDir, this.tmp]) fs.mkdirSync(d, { recursive: true });
    this.file = path.join(this.dir, 'items.json');
    this.mediaDir = path.join(this.dir, 'media'); fs.mkdirSync(this.mediaDir, { recursive: true });
    this.videoDir = path.join(this.dir, 'video'); fs.mkdirSync(this.videoDir, { recursive: true });
    this.thumbDir = path.join(this.dir, 'thumbs'); fs.mkdirSync(this.thumbDir, { recursive: true });
    this.labelsFile = path.join(this.dir, 'labels.json'); this.listsFile = path.join(this.dir, 'lists.json');
    try { this.labels = JSON.parse(fs.readFileSync(this.labelsFile, 'utf8')); } catch (e) { this.labels = LABELS_DEF.map(x => Object.assign({}, x)); fs.writeFileSync(this.labelsFile, JSON.stringify(this.labels, null, 2)); }
    try { this.lists = JSON.parse(fs.readFileSync(this.listsFile, 'utf8')); } catch (e) { this.lists = []; }
    this.vq = [];
    this.asrFile = path.join(this.dir, 'asr.json');
    try { this.asrSet = Object.assign({}, ASR_DEF, JSON.parse(fs.readFileSync(this.asrFile, 'utf8'))); } catch (e) { this.asrSet = Object.assign({}, ASR_DEF, { watchSince: Date.now() }); }
    if (!this.asrSet.watchDir) this.asrSet.watchDir = path.join(hub.root, 'notebook', 'inbox');
    try { fs.mkdirSync(this.asrSet.watchDir, { recursive: true }); } catch (e) {}
    this.saveAsr(); this.asrWait = 0;
    this.watchT = setInterval(() => this.watchTick(), 4000);
    setTimeout(() => this.hw(true).catch(() => {}), 3000);
    try { this.items = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.items = []; }
    for (const it of this.items) { if (!Array.isArray(it.labels)) it.labels = []; if (!Array.isArray(it.lists)) it.lists = []; if (it.videoStatus === 'fetching' || (it.videoStatus === 'err' && it.platform === 'bili' && /567/.test(it.videoMsg || ''))) it.videoStatus = ''; }
    // 上次没取完的（中台重启了）重新取
    for (const it of this.items) if (it.status === 'fetching') { it.status = 'new'; setTimeout(() => this.enrich(it.id).catch(() => {}), 5000); }
    setTimeout(() => { for (const it of this.items.slice().sort((a, b) => b.at - a.at)) if (!it.draft && this.canCache(it) && it.videoStatus !== 'err' && !(it.video && fs.existsSync(it.video))) this.cacheVideo(it).catch(() => {}); }, 15000);
  }
  cfg() { return this.hub.cfg.notebook || {}; }
  br() { if (!this._br) { const { Browser } = require('../../notebook/browser'); this._br = new Browser(this.hub.root, this.cfg()); } return this._br; }
  useBrowser() { return this.cfg().browser !== false && (process.platform === 'win32' || process.platform === 'darwin'); }
  save() { clearTimeout(this.saveT); this.saveT = setTimeout(() => { try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.items)); fs.renameSync(t, this.file); } catch (e) {} }, 300); }
  get(id) { const it = this.items.find(x => x.id === id); if (!it) throw new Error('没有这条'); return it; }
  python() {
    const c = this.cfg().python || (this.hub.cfg.music || {}).python;
    if (c) return c;
    const venv = path.join(this.hub.root, 'caption', '.venv', ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
    return fs.existsSync(venv) ? venv : (process.platform === 'win32' ? 'py' : 'python3');
  }

  // ---------- 新增一条 ----------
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
    const generic = !s || /^(web-手机|web|browser|unknown|mobile|android)$/i.test(s);
    if (!generic) return this.deviceName(s);
    const ip = req && String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
    if (ip && !ip.startsWith('127.') && ip !== '::1') {
      const devs = (this.hub && this.hub.state && this.hub.state.devices) || {};
      for (const d of Object.values(devs)) {
        const tsIp = d.tailscale && d.tailscale.ip;
        const rHost = d.reach && d.reach.host;
        const chHit = d.reach && Array.isArray(d.reach.channels) && d.reach.channels.some(c => c.host === ip);
        if (ip === tsIp || ip === rHost || chHit) return this.deviceName(d.id || d.name);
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
    return s ? this.deviceName(s) : '电脑';
  }
  add(o, req) {
    o = o || {};
    const text = String(o.text || '').slice(0, 5000);
    const url = String(o.url || firstUrl(text) || '').slice(0, 1000);
    const platform = PLATFORMS[o.platform] ? o.platform : platformOf({ url, text, pkg: o.pkg });
    const guess = parseShare(text, platform);
    const it = {
      id: o.id && /^[\w-]{6,64}$/.test(o.id) ? o.id : Date.now().toString(36) + crypto.randomBytes(3).toString('hex'),
      at: +o.at || Date.now(), device: this.detectDevice(o.device, req), source: String(o.source || 'share').slice(0, 20),
      platform, pkg: o.pkg ? String(o.pkg).slice(0, 100) : undefined, url,
      title: String(o.title || guess.title || '').slice(0, 300), author: String(o.author || guess.author || '').slice(0, 100),
      text, note: String(o.note || '').slice(0, 5000),
      transcript: Array.isArray(o.transcript) ? o.transcript.slice(0, 5000).map(s => ({ t: Math.round((+s.t || 0) * 10) / 10, text: String(s.text || '').slice(0, 1000), zh: s.zh ? String(s.zh).slice(0, 1000) : undefined })) : [],
      screen: o.screen ? String(o.screen).slice(0, 8000) : undefined,
      stars: [], expressions: [], ai: null, status: 'new', statusMsg: '',
      draft: !!o.draft || undefined, autoAi: !!o.autoAi || undefined,
      labels: this.cleanLabels(o.labels), lists: this.cleanLists(o.lists)
    };
    if (this.items.find(x => x.id === it.id)) return { ok: true, id: it.id, dup: true };
    // 同一个链接 10 分钟内重复分享：合并想法，不新建
    // 同一个视频（按识别号，不管什么时候分享的）：合并想法、类型、清单，不新建
    const key = it.url && videoKey(it.url);
    const same = key && this.items.find(x => x.url && videoKey(x.url) === key);
    if (same) {
      if (it.note && !(same.note || '').includes(it.note)) same.note = (same.note ? same.note + '\n' : '') + it.note;
      same.labels = [...new Set((same.labels || []).concat(it.labels))]; same.lists = [...new Set((same.lists || []).concat(it.lists))];
      if (same.draft && !it.draft) delete same.draft;
      if (same.status === 'err') this.enrich(same.id).catch(() => {});
      this.save(); this.koofrSoon(same.id); return { ok: true, id: same.id, merged: true, platform: same.platform };
    }
    if (it.transcript.length) { it.status = 'ok'; it.statusMsg = '字幕 ' + it.transcript.length + ' 句（' + (o.source || '设备') + ' 交来的）'; }
    this.items.unshift(it); this.save();
    // 群星学习：收进笔记本 = 正在学；这个 UP 主以后算学习区
    try { const st = this.hub.adapter('study'); if (st && st.watch) { st.pulse(it.device, '收进笔记本'); if (it.author && ['bili', 'yt', 'xhs', 'ins', 'tiktok', 'douyin'].includes(it.platform)) st.watch.learnCreator(it.platform, it.author, '收进过英语笔记本'); } } catch (e) {}
    if (!it.transcript.length && it.url) this.enrich(it.id).catch(() => {});
    else this.koofrSoon(it.id);
    return { ok: true, id: it.id, platform };
  }

  async aiRun(it) {
    it.aiStatus = 'DeepSeek 总结中…'; this.save();
    try { this.setAi(it, await this.deepseek(this.promptFor(it, true)), this.ds().model); it.aiStatus = ''; }
    catch (e) { it.aiStatus = 'AI 出错：' + e.message; }
    this.save();
  }

  // ---------- 手机悬浮窗「扒字幕」：先做成草稿 + 自动 AI，用户看过再放进笔记本 ----------
  async grab(o, req) {
    o = o || {};
    let text = String(o.url || o.text || '');
    if (!firstUrl(text) && o.waitClip !== false) {
      const clip = this.hub.adapter('clip'), t0 = Date.now() - 3000;
      for (let i = 0; i < 16 && !firstUrl(text); i++) {
        const c = clip && clip.cur;
        if (c && c.at >= t0 && /xhslink|xiaohongshu|rednote|b23\.tv|bilibili|youtu|instagram|tiktok|douyin/.test(c.text)) text = c.text;
        else await new Promise(r => setTimeout(r, 500));
      }
    }
    if (!firstUrl(text)) throw new Error('没拿到视频链接（手机复制的链接没同步到电脑）');
    // 同一个视频已经有草稿 / 笔记：直接用那条
    // 同一个视频的识别号（链接后面的追踪参数每次分享都不一样，不能整条比）
    const url = firstUrl(text), km = url.match(/\/(?:reel|reels|p|tv|video|shorts)\/([\w-]{6,})|[?&]v=([\w-]{11})|youtu\.be\/([\w-]{11})|[0-9a-f]{24}|BV[0-9A-Za-z]{10}|xhslink\.com\/[\w\/]+/);
    const key = km ? (km[1] || km[2] || km[3] || km[0]) : url.split('?')[0];
    const old = this.items.find(x => x.url && (x.url.includes(key) || x.text.includes(key)) && Date.now() - x.at < 6 * 3600e3);
    if (old) {
      old.autoAi = true;
      if (!old.transcript.length || old.status === 'err') { old.transcript = []; this.enrich(old.id).catch(() => {}); }
      else if (!old.ai) this.aiRun(old).catch(() => {});
      return { id: old.id, reused: true };
    }
    const r = this.add({ text, title: o.title, author: o.author, pkg: o.pkg, device: o.device, source: 'float', draft: true, autoAi: true }, req);
    return { id: r.id };
  }

  // ---------- 取出处 + 字幕 ----------
  async enrich(id) {
    if (this.busy.has(id)) return;
    const it = this.get(id); this.busy.add(id);
    it.status = 'fetching'; it.statusMsg = '取信息中…'; this.save();
    try {
      if (it.media) { if (!fs.existsSync(it.media)) throw new Error('视频文件不见了：' + it.media); await this.asr(it, it.media, true); }
      else if (it.platform === 'bili') await this.bili(it);
      else if (it.platform === 'xhs') await this.xhs(it);
      else if (it.platform === 'douyin' && it.url) await this.douyin(it);
      else if (['yt', 'ins', 'tiktok', 'web'].includes(it.platform) && it.url) await this.ytdlp(it);
      else { it.statusMsg = '这个平台还不会自动取字幕，可以在详情里手动粘贴'; }
      it.status = it.transcript.length ? 'ok' : (it.status === 'fetching' ? 'nosub' : it.status);
    } catch (e) { it.status = 'err'; it.statusMsg = '出错：' + e.message; }
    this.busy.delete(id); this.save();
    if (this.canCache(it)) this.cacheVideo(it).catch(() => {});
    if ((it.autoAi || (it.media && this.asrSet.autoAi)) && it.transcript.length && !it.ai && this.ds().key) await this.aiRun(it);
    if (!it.draft) this.koofrSoon(id);
  }

  // ---------- 视频缓存：精看页播放用（各平台直链会过期 / 音画分开 / 绑 IP，统一先下到电脑） ----------
  async ffmpegPath() {
    if (this._ffmpeg !== undefined) return this._ffmpeg;
    if (this.cfg().ffmpeg) return (this._ffmpeg = this.cfg().ffmpeg);
    const find = () => this.runPy(['-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'], 30000);
    let r = await find();
    if (r.code !== 0) { await this.runPy(['-m', 'pip', 'install', '-q', 'imageio-ffmpeg'], 300000); r = await find(); }
    return (this._ffmpeg = r.code === 0 ? r.out.trim().split('\n').pop().trim() : '');
  }
  // 排队下载（一次一个）；prio = 用户正打开着这条，插到最前面
  canCache(it) { return !!(it && it.url && !it.media && it.platform !== 'eudic' && it.platform !== 'life' && this.cfg().cacheVideo !== false); }
  cacheVideo(it, force, prio) {
    if (!this.canCache(it)) return Promise.resolve();
    if (!force && it.video && fs.existsSync(it.video)) { if (it.videoStatus !== 'ok') { it.videoStatus = 'ok'; this.save(); } return Promise.resolve(); }
    this.vq = this.vq || [];
    const q = this.vq.findIndex(x => x.id === it.id);
    if (q >= 0) { if (prio && q > 0) this.vq.unshift(this.vq.splice(q, 1)[0]); return this.vq.find(x => x.id === it.id).p; }
    if (this.vNow === it.id) return this.vNowP || Promise.resolve();
    let done; const p = new Promise(r => done = r);
    const job = { id: it.id, p, done };
    prio ? this.vq.unshift(job) : this.vq.push(job);
    it.videoStatus = 'fetching'; it.videoMsg = prio ? '马上开始下载视频…' : '排队下载视频（前面 ' + (this.vq.length - 1 + (this.vNow ? 1 : 0)) + ' 个）'; it.videoPct = null; this.save();
    this.vPump();
    return p;
  }
  async vPump() {
    if (this.vNow) return;
    const job = (this.vq || []).shift(); if (!job) return;
    this.vNow = job.id; this.vNowP = job.p;
    try { const it = this.items.find(x => x.id === job.id); if (it) await this.vDownload(it); } catch (e) {}
    this.vNow = null; this.vNowP = null; job.done();
    this.vPump();
  }
  async vDownload(it) {
    if (['xhs', 'douyin', 'bili'].includes(it.platform)) {
      try { await this.directVideo(it); } catch (e) { it.videoStatus = 'err'; it.videoMsg = '视频下载失败：' + e.message; it.videoPct = null; this.save(); }
      return;
    }
    it.videoMsg = '下载视频中…'; this.save();
    const ff = await this.ffmpegPath();
    const base = path.join(this.videoDir, it.id);
    for (const f of fs.readdirSync(this.videoDir)) if (f.startsWith(it.id + '.')) try { fs.unlinkSync(path.join(this.videoDir, f)); } catch (e) {}
    const args = ['-m', 'yt_dlp', '--no-playlist', '--no-warnings', '--no-part', '--newline',
      '-f', ff ? 'bv*[height<=720][ext=mp4]+ba[ext=m4a]/b[height<=720][ext=mp4]/bv*[height<=720]+ba/b[height<=720]/b' : 'b[ext=mp4]/b',
      '-o', base + '.%(ext)s'];
    if (ff) args.push('--ffmpeg-location', ff, '--merge-output-format', 'mp4');
    const ck = this.cfg().cookiesFrom;   // 比如 "chrome"：要登录才能看的视频用浏览器的登录状态
    if (ck) args.push('--cookies-from-browser', ck);
    args.push(it.url);
    let lastSave = 0, part = 0;
    const r = await new Promise(resolve => {
      const pr = spawn(this.python(), args, { windowsHide: true });
      let err = '', buf = '';
      pr.stdout.on('data', d => {
        buf += d; const lines = buf.split(/\r?\n/); buf = lines.pop();
        for (const l of lines) {
          if (/Destination:/.test(l)) part++;
          const m = l.match(/\[download\]\s+([\d.]+)%(?:\s+of\s+~?\s*([\d.]+\w+))?/);
          if (m) { it.videoPct = Math.round(+m[1]); it.videoMsg = '下载视频 ' + it.videoPct + '%' + (m[2] ? '（' + m[2] + '）' : '') + (part > 1 ? ' · 音频' : ''); if (Date.now() - lastSave > 1500) { lastSave = Date.now(); this.save(); } }
          if (/\[Merger\]/.test(l)) { it.videoMsg = '合并音画…'; this.save(); }
        }
      });
      pr.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-20000); });
      const t = setTimeout(() => { try { pr.kill(); } catch (e) {} }, 900000);
      pr.on('exit', code => { clearTimeout(t); resolve({ code, err }); });
      pr.on('error', e => { clearTimeout(t); resolve({ code: -1, err: String(e) }); });
    });
    const f = fs.readdirSync(this.videoDir).filter(x => x.startsWith(it.id + '.') && MEDIA_EXT.test(x) && !/\.f\d+\./.test(x)).sort((a, b) => (/\.mp4$/.test(b) ? 1 : 0) - (/\.mp4$/.test(a) ? 1 : 0))[0];
    it.videoPct = null;
    if (f) {
      it.video = path.join(this.videoDir, f); it.videoStatus = 'ok';
      try { it.videoSize = fs.statSync(it.video).size; } catch (e) {}
      it.videoMsg = '已缓存（' + Math.round((it.videoSize || 0) / 1048576) + ' MB）';
      try { fs.unlinkSync(path.join(this.thumbDir, it.id + '.jpg')); } catch (e) {} it.thumbAt = Date.now();
    } else {
      const e = (r.err || '').trim().split('\n').filter(l => /ERROR|error/i.test(l)).pop() || (r.err || '').trim().split('\n').pop() || '未知原因';
      it.videoStatus = 'err'; it.videoMsg = '视频下载失败：' + e.replace(/^ERROR:\s*/, '').slice(0, 220);
      if (/login|cookie|sign in|private|rate-limit/i.test(e)) it.videoMsg += '（可能要登录：config.json 的 notebook 里加 "cookiesFrom": "chrome"）';
    }
    this.save();
  }

  async bili(it) {
    let url = it.url;
    if (/b23\.tv/.test(hostOf(url))) { const r = await fetchRaw(url); url = r.url; it.url = url.split('?')[0]; }
    const bv = (url.match(/BV[0-9A-Za-z]{10}/) || [])[0];
    if (!bv) throw new Error('链接里没有 BV 号');
    const H = { Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com', Cookie: await this.biliCookie() };
    const v = await getJson('https://api.bilibili.com/x/web-interface/view?bvid=' + bv, H);
    if (v.code !== 0) throw new Error('B 站接口：' + v.message);
    const d = v.data; const p = +(url.match(/[?&]p=(\d+)/) || [])[1] || 1; const page = (d.pages || [])[p - 1] || d.pages[0];
    it.title = d.title || it.title; it.author = (d.owner || {}).name || it.author; it.cover = d.pic; it.duration = d.duration;
    it.statusMsg = '找字幕…'; this.save();
    // 1) 官方 / AI 字幕
    try {
      const pl = await getJson('https://api.bilibili.com/x/player/v2?bvid=' + bv + '&cid=' + page.cid, H);
      const subs = ((pl.data || {}).subtitle || {}).subtitles || [];
      const pick = subs.find(s => /^en/.test(s.lan)) || subs.find(s => /^ai-en/.test(s.lan)) || subs[0];
      if (pick && pick.subtitle_url) {
        const sj = await getJson(pick.subtitle_url.startsWith('//') ? 'https:' + pick.subtitle_url : pick.subtitle_url, H);
        it.transcript = (sj.body || []).map(s => ({ t: Math.round(s.from * 10) / 10, text: String(s.content || '') }));
        if (it.transcript.length) { it.statusMsg = 'B 站字幕（' + pick.lan_doc + '）' + it.transcript.length + ' 句'; return; }
      }
    } catch (e) {}
    // 2) 拿不到字幕：下音频本机识别
    it.statusMsg = '没有公开字幕，下载音频…'; this.save();
    const pu = await getJson('https://api.bilibili.com/x/player/playurl?bvid=' + bv + '&cid=' + page.cid + '&fnval=16&qn=16', H);
    // 每路音频都有主地址 + 备用地址（不同 CDN），有的节点在海外会回 567，挨个试
    const urls = [];
    for (const a of (((pu.data || {}).dash || {}).audio || [])) urls.push(a.baseUrl || a.base_url, ...(a.backupUrl || a.backup_url || []));
    for (const d of ((pu.data || {}).durl || [])) urls.push(d.url, ...(d.backup_url || []));
    const cand = urls.filter(Boolean).sort((x, y) => (/akamaized|mirrorakam/.test(y) ? 1 : 0) - (/akamaized|mirrorakam/.test(x) ? 1 : 0));
    if (!cand.length) throw new Error('取不到音频地址（' + (pu.message || pu.code) + '）');
    const f = path.join(this.tmp, it.id + '.m4a');
    let last = '';
    for (const u of cand) {
      try {
        const r = await fetchRaw(u, { headers: { Referer: 'https://www.bilibili.com/' }, toFile: f, timeout: 180000 });
        if (r.status === 200 || r.status === 206) { await this.asr(it, f); return; }
        last = 'HTTP ' + r.status + '（' + hostOf(u) + '）';
      } catch (e) { last = e.message; }
    }
    throw new Error('下载音频失败：' + last);
  }

  // B 站接口没有 buvid 会被 412 风控：先向 spi 要一对匿名 buvid（不登录、不带任何个人信息），缓存一天
  async biliCookie() {
    if (this._bc && Date.now() - this._bc.at < 86400e3) return this._bc.v;
    let b3 = crypto.randomUUID().toUpperCase() + String(Date.now() % 100000).padStart(5, '0') + 'infoc', b4 = '';
    try { const j = await getJson('https://api.bilibili.com/x/frontend/finger/spi', { Referer: 'https://www.bilibili.com/' }); if (j.data) { b3 = j.data.b_3 || b3; b4 = j.data.b_4 || ''; } } catch (e) {}
    const v = 'buvid3=' + b3 + (b4 ? '; buvid4=' + encodeURIComponent(b4) : '') + '; b_nut=' + Math.floor(Date.now() / 1000);
    this._bc = { v, at: Date.now() }; return v;
  }

  async xhs(it) {
    // 用手机浏览器的 UA：电脑 UA 会被跳到登录页；手机 UA 带着分享链接里的 xsec_token 能直接拿到笔记数据
    const MUA = 'Mozilla/5.0 (Linux; Android 16; PMA110) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';
    let url = it.url;
    let note = null, why = '', ck = '';
    try {
      const r = await fetchRaw(url, { headers: { Accept: 'text/html', 'User-Agent': MUA } });
      url = r.url; if (!/\/login/.test(url)) it.url = url;
      const html = r.body.toString('utf8');
      const m = html.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/);
      if (!m) throw new Error('小红书页面里没找到笔记数据（可能要登录 / 被风控）');
      let st; try { st = JSON.parse(m[1].replace(/\bundefined\b/g, 'null')); } catch (e) { throw new Error('笔记数据解析失败'); }
      // 两种页面结构：手机版 noteData.data.noteData，电脑版 note.noteDetailMap[id].note
      note = (((st.noteData || {}).data || {}).noteData);
      if (!note || !note.noteId) { const map = ((st.note || {}).noteDetailMap) || {}; note = (Object.values(map).find(x => x && x.note && x.note.noteId) || {}).note; }
      if (!note || !note.noteId) { note = null; throw new Error(/\/login/.test(r.url) ? '小红书要登录才给看（链接可能过期了）' : '笔记数据是空的'); }
    } catch (e) { why = e.message; }
    if (!note && this.useBrowser()) {
      it.statusMsg = '直接取不到（' + why + '），用群星浏览器打开…'; this.save();
      const b = await this.br().xhs(it.url); note = b.note; ck = b.cookie; if (b.url && !/login/.test(b.url)) it.url = b.url;
    }
    if (!note) throw new Error(why || '取不到笔记');
    it.title = note.title || it.title || (note.desc || '').slice(0, 60); it.author = (note.user || {}).nickname || it.author;
    it.desc = (note.desc || '').replace(/\[话题\]#/g, '').slice(0, 2000);
    if (note.type !== 'video' || !note.video) { it.statusMsg = '这条是图文笔记，没有视频字幕（正文已存）'; if (it.desc) it.transcript = it.desc.split(/\n+/).filter(Boolean).map(s => ({ t: 0, text: s })); return; }
    // 小红书自己的字幕：subtitles = { source: 原声, en-US: 英文, zh-CN: 中文 }（藏在 video 里的一段转义 JSON 字符串里）
    const raw = JSON.stringify(note.video).replace(/\\+"/g, '"').replace(/\\u002F/gi, '/').replace(/\\+\//g, '/');
    const tracks = {};
    for (const mm of raw.matchAll(/"([\w-]+)":\[\{"url":"(https?:[^"]+?\.srt[^"]*)","language":"([\w-]+)"/g)) tracks[mm[1]] = { url: mm[2].replace(/\\u0026/g, '&'), lang: mm[3] };
    const H = { Referer: 'https://www.xiaohongshu.com/', 'User-Agent': MUA };
    { const s0 = ((note.video.media || {}).stream) || {}; const c0 = [].concat(s0.h264 || [], s0.h265 || [], s0.av1 || []); it.directUrl = c0.map(c => c.masterUrl || c.master_url || (c.backupUrls || c.backup_urls || [])[0]).find(Boolean) || it.directUrl; it.directAt = Date.now(); }
    if (note.imageList && note.imageList[0] && !it.cover) it.cover = note.imageList[0].urlDefault || note.imageList[0].url || '';
    const pick = (tracks.source && /^en/i.test(tracks.source.lang)) ? tracks.source : tracks['en-US'] || tracks.source;
    if (pick) {
      try {
        it.transcript = srtParse((await fetchRaw(pick.url, { headers: H })).body.toString('utf8'));
        if (tracks['zh-CN']) {   // 中文翻译按时间对上去（中文那条通常更粗：一句中文对好几句英文，挂在第一句上）
          const zh = srtParse((await fetchRaw(tracks['zh-CN'].url, { headers: H })).body.toString('utf8'));
          for (const z of zh) { const e = it.transcript.find(x => x.t >= z.t - 0.3 && !x.zh); if (e) e.zh = z.text; }
        }
        if (it.transcript.length) { it.statusMsg = '小红书自带字幕 ' + it.transcript.length + ' 句（' + (pick === tracks.source ? '原声' : '英文') + (tracks['zh-CN'] ? ' + 中文对照' : '') + '）'; return; }
      } catch (e) {}
    }
    const s = ((note.video.media || {}).stream) || {};
    const cand = [].concat(s.h264 || [], s.h265 || [], s.av1 || []);
    const vurl = cand.map(c => c.masterUrl || c.master_url || (c.backupUrls || c.backup_urls || [])[0]).find(Boolean);
    if (!vurl) throw new Error('页面里没有字幕也没有视频地址');
    it.statusMsg = '没有自带字幕，下载视频本机识别…'; this.save();
    const f = path.join(this.videoDir, it.id + '.mp4');
    const dr = await fetchRaw(vurl, { headers: H, toFile: f, timeout: 180000 });
    if (dr.status !== 200) { try { fs.unlinkSync(f); } catch (e) {} throw new Error('下载视频 ' + dr.status); }
    this.setVideo(it, f);
    await this.asr(it, f, true);
  }

  // 视频已经在本地了：记下来，当精看用的视频
  setVideo(it, f) {
    it.video = f; it.videoStatus = 'ok'; it.videoPct = null;
    try { it.videoSize = fs.statSync(f).size; } catch (e) {}
    it.videoMsg = '已缓存（' + Math.round((it.videoSize || 0) / 1048576) + ' MB）';
    try { fs.unlinkSync(path.join(this.thumbDir, it.id + '.jpg')); } catch (e) {} it.thumbAt = Date.now(); this.save();
  }
  // 小红书 / 抖音：不走 yt-dlp，直接用页面里的地址下（地址过期了就重新打开页面拿）
  async directVideo(it) {
    let url = it.directUrl, H = { 'User-Agent': UA };
    if (it.platform === 'xhs') {
      H.Referer = 'https://www.xiaohongshu.com/';
      if (!url || Date.now() - (it.directAt || 0) > 3600e3) { const keep = it.transcript, st = it.status, sm = it.statusMsg; await this.xhsInfo(it); it.transcript = keep; it.status = st; it.statusMsg = sm; url = it.directUrl; if (it.video && fs.existsSync(it.video) && it.videoStatus === 'ok') return; }
    } else if (it.platform === 'douyin') {
      H.Referer = 'https://www.douyin.com/';
      const d = await this.douyinInfo(it); url = d.urls; if (d.cookie) H.Cookie = d.cookie;
    } else if (it.platform === 'bili') {
      H.Referer = 'https://www.bilibili.com/'; url = await this.biliVideoUrls(it);
    }
    const cand = [].concat(url || []).filter(Boolean);
    if (!cand.length) throw new Error('页面里没有视频地址');
    const f = path.join(this.videoDir, it.id + '.mp4'); let last = '';
    for (const u of cand.slice(0, 6)) {
      it.videoMsg = '下载视频中…（' + hostOf(u) + '）'; this.save();
      try {
        const r = await fetchRaw(u, { headers: H, toFile: f, timeout: 600000, max: 2e9 });
        if (r.status < 300 && r.size > 10000) { this.setVideo(it, f); return; }
        last = 'HTTP ' + r.status + '（' + hostOf(u) + '）';
      } catch (e) { last = e.message; }
    }
    try { fs.unlinkSync(f); } catch (e) {}
    throw new Error('下载视频失败：' + last);
  }
  // B 站：自己要 mp4 地址（不走 yt-dlp：海外节点常回 567，要挨个换 CDN）
  async biliVideoUrls(it) {
    let url = it.url;
    if (/b23\.tv/.test(hostOf(url))) { const r = await fetchRaw(url); url = r.url; }
    const bv = (url.match(/BV[0-9A-Za-z]{10}/) || [])[0]; if (!bv) throw new Error('链接里没有 BV 号');
    const H = { Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com', Cookie: (this.cfg().biliCookie || await this.biliCookie()) };
    const v = await getJson('https://api.bilibili.com/x/web-interface/view?bvid=' + bv, H);
    if (v.code !== 0) throw new Error('B 站接口：' + v.message);
    const p = +(url.match(/[?&]p=(\d+)/) || [])[1] || 1, page = (v.data.pages || [])[p - 1] || v.data.pages[0];
    const pu = await getJson('https://api.bilibili.com/x/player/playurl?bvid=' + bv + '&cid=' + page.cid + '&fnval=1&qn=64&platform=html5&high_quality=1', H);
    const urls = [];
    for (const d of ((pu.data || {}).durl || [])) urls.push(d.url, ...(d.backup_url || []));
    if (!urls.length) throw new Error('取不到视频地址（' + (pu.message || pu.code) + '）');
    return urls.filter(Boolean).sort((x, y) => (/akamaized|mirrorakam/.test(y) ? 1 : 0) - (/akamaized|mirrorakam/.test(x) ? 1 : 0));
  }
  // 只取小红书笔记信息（不转写）：给 directVideo 刷新过期地址用
  async xhsInfo(it) { const save = this.asr; this.asr = async () => {}; try { await this.xhs(it); } finally { this.asr = save; } }
  async douyinInfo(it) {
    if (!this.useBrowser()) throw new Error('抖音要用群星浏览器取（只支持 Windows）');
    const d = await this.br().douyin(it.url);
    if (d.title) it.title = String(d.title).slice(0, 300); if (d.author) it.author = d.author; if (d.duration) it.duration = d.duration; if (d.cover && !it.cover) it.cover = d.cover;
    if (d.url && /douyin\.com\/video\//.test(d.url)) it.url = d.url.split('?')[0];
    if (!d.urls.length) throw new Error('抖音页面里没有播放地址');
    return d;
  }
  // 抖音：群星浏览器打开 → 下视频 → 本机识别（抖音没有字幕轨，字幕都压在画面里）
  async douyin(it) {
    if (!this.useBrowser()) return this.ytdlp(it);
    it.statusMsg = '用群星浏览器打开抖音…'; this.save();
    await this.directVideo(it);
    it.statusMsg = '下载好了，本机识别…'; this.save();
    await this.asr(it, it.video, true);
  }

  // ---------- yt-dlp：YouTube / Instagram / TikTok / 抖音 / 其他网页视频 ----------
  // 先要字幕（人工字幕优先，没有就自动字幕，只要英文）；没有字幕就只下音频，本机识别
  runPy(args, ms) {
    return new Promise((resolve) => {
      const p = spawn(this.python(), args, { windowsHide: true });
      let out = '', err = '';
      p.stdout.on('data', d => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
      p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-20000); });
      const t = setTimeout(() => { try { p.kill(); } catch (e) {} }, ms || 180000);
      p.on('exit', code => { clearTimeout(t); resolve({ code, out, err }); });
      p.on('error', e => { clearTimeout(t); resolve({ code: -1, out, err: String(e) }); });
    });
  }
  async ytdlp(it) {
    let v = await this.runPy(['-m', 'yt_dlp', '--version'], 30000);
    if (v.code !== 0 || this._ytdlpAt && Date.now() - this._ytdlpAt > 7 * 86400e3) {
      it.statusMsg = '第一次用：安装 / 更新 yt-dlp…'; this.save();
      await this.runPy(['-m', 'pip', 'install', '-q', '-U', 'yt-dlp'], 300000);
      v = await this.runPy(['-m', 'yt_dlp', '--version'], 30000);
      if (v.code !== 0) throw new Error('yt-dlp 装不上');
    }
    this._ytdlpAt = this._ytdlpAt || Date.now();
    it.statusMsg = '取视频信息和字幕…'; this.save();
    const base = path.join(this.tmp, it.id);
    const r = await this.runPy(['-m', 'yt_dlp', '--no-playlist', '--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', 'en,en-US,en-GB,en-orig', '-i',
      '--sub-format', 'vtt/srt/best', '--convert-subs', 'srt', '--print-json', '--no-warnings', '-o', base + '.%(ext)s', it.url], 180000);
    let info = {}; try { info = JSON.parse(r.out.trim().split('\n').filter(l => l.startsWith('{')).pop() || '{}'); } catch (e) {}
    if (r.code !== 0 && !info.id) {
      // 字幕被限流（429）之类：不拿字幕，只取信息，后面走音频识别
      const r2 = await this.runPy(['-m', 'yt_dlp', '--no-playlist', '--skip-download', '--print-json', '--no-warnings', it.url], 120000);
      try { info = JSON.parse(r2.out.trim().split('\n').filter(l => l.startsWith('{')).pop() || '{}'); } catch (e) {}
      if (!info.id) throw new Error('yt-dlp：' + ((r2.err || r.err).trim().split('\n').pop() || '取不到').slice(0, 200));
    }
    it.title = info.title || it.title; it.author = info.uploader || info.channel || info.creator || it.author;
    if (info.duration) it.duration = Math.round(info.duration);
    if (info.thumbnail && !it.cover) it.cover = String(info.thumbnail).slice(0, 1000);
    if (info.description && !it.desc) it.desc = String(info.description).slice(0, 2000);
    // 找下载下来的字幕：人工的（en.srt / en-US.srt）优先于自动的（en-orig 等）
    const subs = fs.readdirSync(this.tmp).filter(f => f.startsWith(it.id + '.') && /\.(srt|vtt)$/.test(f));
    const pick = subs.find(f => /\.en(-\w+)?\.srt$/.test(f) && !/orig/.test(f)) || subs.find(f => /\.en/.test(f)) || subs[0];
    if (pick) {
      const segs = srtParse(fs.readFileSync(path.join(this.tmp, pick), 'utf8'));
      // 自动字幕是"滚动"的：后一句包含前一句，去重
      const out = [];
      for (const s0 of segs) { const t = s0.text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(); if (!t) continue; const last = out[out.length - 1]; if (last && (t === last.text || last.text.endsWith(t))) continue; if (last && t.startsWith(last.text)) { last.text = t; continue; } out.push({ t: s0.t, text: t }); }
      for (const f of subs) try { fs.unlinkSync(path.join(this.tmp, f)); } catch (e) {}
      if (out.length) { it.transcript = out; it.statusMsg = '字幕（' + pick.replace(it.id + '.', '').replace(/\.srt$/, '') + '）' + out.length + ' 句'; return; }
    }
    it.statusMsg = '没有英文字幕，下载音频本机识别…'; this.save();
    const a = await this.runPy(['-m', 'yt_dlp', '--no-playlist', '-f', 'bestaudio/best', '--no-warnings', '-o', base + '.audio.%(ext)s', it.url], 300000);
    const af = fs.readdirSync(this.tmp).find(f => f.startsWith(it.id + '.audio.'));
    if (!af) throw new Error('下载音频失败：' + (a.err.trim().split('\n').pop() || '').slice(0, 200));
    await this.asr(it, path.join(this.tmp, af));
  }

  // 本机识别（排队，一次一个）；keep = 本地视频，识别完不删
  asr(it, file, keep) {
    this.asrWait++; const ahead = this.asrWait - 1;
    if (ahead > 0) { it.statusMsg = '排队识别中（前面还有 ' + ahead + ' 个）'; this.save(); }
    const job = this.asrQueue.then(() => new Promise((resolve, reject) => {
      const out = path.join(this.tmp, it.id + '.asr.json');
      const models = path.join(this.hub.root, 'caption', 'models');
      const A = this.asrSet;
      // 默认 Whisper（快语速 / 口语 / 背景音乐更准，带逐词时间）；装不上或出错就退回 SenseVoice
      const run = (whisper, retry) => {
        const script = path.join(this.hub.root, 'notebook', whisper ? 'transcribe_whisper.py' : 'transcribe.py');
        const tag = whisper ? 'Whisper ' + A.model + (A.device === 'cpu' ? ' · CPU' : A.device === 'cuda' ? ' · 显卡' : '') : 'SenseVoice';
        it.statusMsg = '本机识别中（' + tag + (whisper && !(this.hwInfo && this.hwInfo.models || []).includes(A.model) ? '；第一次用这个模型要先下载' : '') + '）…'; this.save();
        const args = whisper ? [script, file, out, '--model', A.model, '--device', A.device, '--compute', A.compute, '--lang', A.lang] : [script, file, out, models];
        const p = spawn(this.python(), args, { windowsHide: true }); this.asrProc = p; const t0 = Date.now();
        let err = '', so = ''; p.stderr.on('data', d => { err += d; if (err.length > 8000) err = err.slice(-8000); });
        p.stdout.on('data', d => {
          so += d; const ls = so.split('\n'); so = ls.pop();
          for (const l of ls) { const m = l.match(/^P ([\d.]+) ([\d.]+)/); if (!m || !+m[2]) continue;
            const pc = Math.min(100, Math.round(+m[1] / +m[2] * 100)), el = (Date.now() - t0) / 1000;
            it.progress = pc; it.statusMsg = '识别中 ' + pc + '%（' + tag + '，已用 ' + Math.round(el) + ' 秒' + (pc > 3 ? '，还要约 ' + Math.round(el * (100 - pc) / pc) + ' 秒' : '') + '）'; this.save(); }
        });
        p.on('exit', code => {
          this.asrProc = null;
          if (code === 3 && !retry) {   // 缺库：自动装一次（SenseVoice 缺 av，Whisper 缺 faster-whisper）
            it.statusMsg = whisper ? '第一次用：安装 faster-whisper…' : '第一次用：安装音频解码库 av…'; this.save();
            const pip = spawn(this.python(), ['-m', 'pip', 'install', '-q', whisper ? 'faster-whisper' : 'av'], { windowsHide: true });
            pip.on('exit', c => c === 0 ? run(whisper, true) : whisper ? run(false, false) : reject(new Error('pip 安装 av 失败')));
            return;
          }
          if (code !== 0 && whisper) { it.whisperErr = err.trim().split('\n').slice(-2).join(' ').slice(0, 300); return run(false, false); }
          if (code !== 0) return reject(new Error('识别失败：' + err.trim().split('\n').slice(-2).join(' ')));
          try {
            const j = JSON.parse(fs.readFileSync(out, 'utf8'));
            it.transcript = j.segments; it.duration = it.duration || Math.round(j.duration); delete it.progress;
            it.statusMsg = '本机识别 ' + j.segments.length + ' 句（' + Math.round(j.duration) + ' 秒音频，用时 ' + j.secs + ' 秒，' + (j.engine || 'SenseVoice') + '）';
            for (const f of keep ? [out] : [file, out]) try { fs.unlinkSync(f); } catch (e) {}
            if (whisper && this.hwInfo && !this.hwInfo.models.includes(A.model)) this.hwInfo.models.push(A.model);
            resolve();
          } catch (e) { reject(e); }
        });
      };
      run(A.engine !== 'sensevoice', false);
    }));
    const done = () => { this.asrWait = Math.max(0, this.asrWait - 1); };
    job.then(done, done);
    this.asrQueue = job.catch(() => {});
    return job;
  }

  // ---------- 转写设置 / 硬件 / 上传 / 监视文件夹 ----------
  saveAsr() { try { fs.writeFileSync(this.asrFile, JSON.stringify(this.asrSet, null, 1)); } catch (e) {} }
  hw(force) {
    if (this.hwInfo && !force) return Promise.resolve(this.hwInfo);
    if (this.hwP) return this.hwP;
    this.hwP = new Promise(resolve => {
      const p = spawn(this.python(), [path.join(this.hub.root, 'notebook', 'transcribe_whisper.py'), '--probe'], { windowsHide: true });
      let o = '', e = ''; p.stdout.on('data', d => o += d); p.stderr.on('data', d => e += d);
      const t = setTimeout(() => p.kill(), 40000);
      p.on('exit', () => { clearTimeout(t); this.hwP = null;
        try { this.hwInfo = Object.assign(JSON.parse(o.trim().split('\n').pop()), { at: Date.now() }); }
        catch (x) { this.hwInfo = { gpus: [], cuda: 0, cudaLibs: [], models: [], err: (e || o).trim().split('\n').pop() || '探测失败' }; }
        if (this.installing) this.hwInfo.installing = this.installing;
        resolve(this.hwInfo); });
    });
    return this.hwP;
  }
  installCuda() {
    if (this.installing) return;
    this.installing = '正在装显卡运行库（cuBLAS + cuDNN，约 1GB）…';
    const p = spawn(this.python(), ['-m', 'pip', 'install', '-q', 'nvidia-cublas-cu12', 'nvidia-cudnn-cu12==9.*'], { windowsHide: true });
    let e = ''; p.stderr.on('data', d => e += d);
    p.on('exit', c => { this.installing = c === 0 ? '' : '安装失败：' + e.trim().split('\n').pop(); this.hw(true).catch(() => {}); });
  }
  addMedia(file, o) {
    const it0 = this.items.find(x => x.media === file);
    if (it0) return it0;
    const name = path.basename(file).replace(/\.[^.]+$/, '');
    const r = this.add({ platform: 'local', title: o.title || name, author: o.author || '', device: o.device || 'pc', source: o.source || 'upload', note: o.note || '' });
    const it = this.get(r.id); it.media = file;
    try { it.size = fs.statSync(file).size; } catch (e) {}
    this.save(); this.enrich(it.id).catch(() => {});
    return it;
  }
  // 浏览器拖进来的视频：流式写到 data/notebook/media/
  upload(u, req, res, json) {
    const raw = String(u.searchParams.get('name') || 'video.mp4');
    const ext = (raw.match(/\.(\w{2,5})$/) || [, 'mp4'])[1].toLowerCase();
    if (!MEDIA_EXT.test('.' + ext)) { req.resume(); return json(res, 400, { ok: false, error: '不是视频 / 音频文件' }); }
    const id = Date.now().toString(36) + crypto.randomBytes(3).toString('hex');
    const file = path.join(this.mediaDir, id + '_' + safeName(raw.replace(/\.\w+$/, '')) + '.' + ext);
    const ws = fs.createWriteStream(file); let n = 0, bad = false;
    req.on('data', c => { n += c.length; if (n > 8 * 1024 ** 3 && !bad) { bad = true; req.destroy(); ws.destroy(); try { fs.unlinkSync(file); } catch (e) {} } });
    req.pipe(ws);
    ws.on('finish', () => {
      if (bad) return;
      try { const it = this.addMedia(file, { title: raw.replace(/\.\w+$/, ''), source: 'upload', device: this.detectDevice(u.searchParams.get('device'), req) }); json(res, 200, { ok: true, id: it.id }); }
      catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
    ws.on('error', e => json(res, 500, { ok: false, error: e.message }));
  }
  // 监视文件夹：新放进去的视频（大小稳定 8 秒以上）自动转写；原文件留在原处
  watchTick() {
    const A = this.asrSet; if (!A.watch || !A.watchDir) return;
    let names; try { names = fs.readdirSync(A.watchDir); } catch (e) { return; }
    this.wSeen = this.wSeen || {};
    for (const n of names) {
      if (!MEDIA_EXT.test(n)) continue;
      const f = path.join(A.watchDir, n); let st; try { st = fs.statSync(f); } catch (e) { continue; }
      if (!st.isFile() || st.mtimeMs < (A.watchSince || 0) || this.items.some(x => x.media === f)) continue;
      const k = st.size + ':' + st.mtimeMs, w = this.wSeen[f];
      if (!w || w.k !== k) { this.wSeen[f] = { k, at: Date.now() }; continue; }
      if (Date.now() - w.at < 8000) continue;
      delete this.wSeen[f];
      this.addMedia(f, { source: 'folder' });
    }
  }
  media(id, req, res) {
    let it; try { it = this.get(id); } catch (e) { res.writeHead(404); return res.end(); }
    const file = it.media && fs.existsSync(it.media) ? it.media : it.video && fs.existsSync(it.video) ? it.video : null;
    if (!file) { res.writeHead(404); return res.end(); }
    const size = fs.statSync(file).size, type = MIME[(file.split('.').pop() || '').toLowerCase()] || 'application/octet-stream';
    const m = String(req.headers.range || '').match(/bytes=(\d*)-(\d*)/);
    if (m) {
      let a = m[1] ? +m[1] : size - +m[2], b = m[1] && m[2] ? +m[2] : size - 1;
      if (!m[1]) b = size - 1; a = Math.max(0, a); b = Math.min(b, size - 1);
      if (a > b) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); return res.end(); }
      res.writeHead(206, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
      return fs.createReadStream(file, { start: a, end: b }).pipe(res);
    }
    res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
    fs.createReadStream(file).pipe(res);
  }

  // ---------- 封面 ----------
  async makeThumb(it) {
    const out = path.join(this.thumbDir, it.id + '.jpg');
    if (fs.existsSync(out)) return out;
    if (this.thumbBusy && this.thumbBusy[it.id]) return this.thumbBusy[it.id];
    this.thumbBusy = this.thumbBusy || {};
    const job = (async () => {
      const vf = [it.video, it.media].find(f => f && fs.existsSync(f) && !/\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(f));
      const ff = vf ? await this.ffmpegPath() : '';
      if (vf && ff) {
        const at = it.duration && it.duration > 6 ? 1.5 : 0.3;
        await new Promise(res => { const p = spawn(ff, ['-y', '-loglevel', 'error', '-ss', String(at), '-i', vf, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], { windowsHide: true }); const t = setTimeout(() => { try { p.kill(); } catch (e) {} }, 30000); p.on('exit', () => { clearTimeout(t); res(); }); p.on('error', () => { clearTimeout(t); res(); }); });
        if (fs.existsSync(out) && fs.statSync(out).size > 500) return out;
      }
      if (it.cover && /^https?:|^\/\//.test(it.cover)) {
        const url = it.cover.startsWith('//') ? 'https:' + it.cover : it.cover;
        const H = { 'User-Agent': UA }; if (it.platform === 'bili') H.Referer = 'https://www.bilibili.com/';
        const r = await fetchRaw(url, { headers: H, timeout: 15000 }).catch(() => null);
        if (r && r.status < 300 && r.body && r.body.length > 500) { fs.writeFileSync(out, r.body); return out; }
      }
      return null;
    })();
    this.thumbBusy[it.id] = job;
    try { return await job; } finally { delete this.thumbBusy[it.id]; }
  }
  async thumb(id, res) {
    let it; try { it = this.get(id); } catch (e) { res.writeHead(404); return res.end(); }
    const f = await this.makeThumb(it).catch(() => null);
    if (!f) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'max-age=86400' }); fs.createReadStream(f).pipe(res);
  }

  // ---------- 复习：情景和表达按 1/3/7/16/35 天排 ----------
  reviewCards() {
    const out = [], now = Date.now();
    for (const it of this.items) {
      if (it.draft) continue;
      (it.scenes || []).forEach((x, i) => out.push({ key: it.id + ':s:' + i, kind: 'scene', it, x, front: x.scene, back: { say: x.say, zh: x.zh, vibe: [x.vibe, x.why].filter(Boolean).join('：'), mine: x.mine } }));
      (it.expressions || []).forEach((x, i) => { if (x.review || (it.labels || []).length) out.push({ key: it.id + ':e:' + i, kind: 'expr', it, x, front: x.sent ? x.sent.replace(new RegExp(x.expr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '_____') : (x.zh || x.expr), back: { say: x.expr, zh: x.zh, vibe: x.why || x.tone || '', mine: x.mine || '' } }); });
    }
    return out.map(c => {
      const r = c.x.rv || { due: 0, n: 0 };
      const tr = c.it.transcript || [], say = String(c.back.say || '').toLowerCase().slice(0, 30);
      const hit = say && tr.find(s => s.text.toLowerCase().includes(say.slice(0, Math.min(18, say.length))));
      return { key: c.key, kind: c.kind, id: c.it.id, title: c.it.title, author: c.it.author, platform: c.it.platform, labels: c.it.labels || [], lists: c.it.lists || [], front: c.front, back: c.back, t: hit ? hit.t : null, due: r.due || 0, n: r.n || 0, isDue: !r.due || r.due <= now };
    });
  }
  reviewMark(key, ok) {
    const [id, k, i] = String(key).split(':'); const it = this.get(id);
    const x = (k === 's' ? it.scenes : it.expressions || [])[+i]; if (!x) throw new Error('没有这张卡');
    const DAYS = [1, 3, 7, 16, 35, 80];
    const r = x.rv || { n: 0 };
    if (ok) { r.n = Math.min((r.n || 0) + 1, DAYS.length); r.due = Date.now() + DAYS[r.n - 1] * 86400e3; } else { r.n = 0; r.due = Date.now() + 10 * 60e3; }
    r.last = Date.now();
    x.rv = r; this.save(); return r;
  }

  // ---------- AI ----------
  srcText(it) { const P = PLATFORMS[it.platform] || PLATFORMS.web; return P.name + (it.author ? '·' + it.author : ''); }
  promptFor(it, withJson) {
    const tr = it.transcript.map(s => (it.stars.includes(s.t) ? '★ ' : '') + s.text).join('\n') || it.desc || it.text;
    return fill(PROMPT_CLIP, { src: this.srcText(it), title: it.title || '（无标题）', transcript: tr.slice(0, 30000), noteLine: it.note ? '\n我的想法：' + it.note + '（顺带用一句话回应）' : '', json: withJson ? PROMPT_JSON_TAIL : '' });
  }
  promptFP(expr, sent, src) { return fill(PROMPT_FP, { expr, sent: sent || expr, src: src || '日常' }); }
  promptWeek(since) {
    const items = this.items.filter(x => x.at >= since);
    const v = this.hub.adapter('vocab');
    const words = v ? Object.values(v.db.cards).filter(c => (c.added || 0) >= since).map(c => c.word + (c.zh ? '：' + c.zh.slice(0, 40) : '')) : [];
    let marks = []; try { marks = require('../../lib/marks').load().filter(m => m.at >= since); } catch (e) {}
    const body = [
      ...items.map(it => '## ' + this.srcText(it) + '《' + (it.title || '') + '》\n想法：' + (it.note || '无') + '\n' +
        (it.expressions.length ? '表达：' + it.expressions.map(e => e.expr).join('；') + '\n' : '') +
        'AI：' + ((it.ai || {}).summary || '无') + '\n摘录：\n' + it.transcript.filter(s => it.stars.includes(s.t)).concat(it.stars.length ? [] : it.transcript.slice(0, 15)).map(s => '- ' + s.text).join('\n')),
      words.length ? '## 欧路新加的生词\n' + words.join('\n') : '',
      marks.length ? '## 猜/查标记\n' + marks.map(m => '- [' + (m.kind === 'L' ? '查' : '猜') + '] ' + (m.text || '') + (m.note ? '（' + m.note + '）' : '')).join('\n') : ''
    ].filter(Boolean).join('\n\n');
    return fill(PROMPT_WEEK, { body: body.slice(0, 60000) });
  }
  ds() { const k = this.hub.adapter('keys'); const v = k ? k.get('deepseek') : {}; return { key: v.key || this.cfg().deepseekKey, model: v.model || this.cfg().deepseekModel || 'deepseek-chat' }; }
  async deepseek(prompt) {
    const { key, model } = this.ds();
    if (!key) throw new Error('没填 DeepSeek key：去「API 设置」填一次（或用「复制提示词」交给 Claude）');
    const body = Buffer.from(JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0.7 }));
    const r = await fetchRaw('https://api.deepseek.com/chat/completions', { method: 'POST', body, timeout: 120000,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'Content-Length': body.length } });
    const j = JSON.parse(r.body.toString('utf8'));
    if (!j.choices) throw new Error('DeepSeek：' + ((j.error || {}).message || r.status));
    return j.choices[0].message.content;
  }
  // AI 结果（自动或手动贴回来的）：存全文，尽量读出末尾的 JSON
  setAi(it, text, model) {
    it.ai = { text: String(text).slice(0, 30000), at: Date.now(), model };
    const m = String(text).match(/```json\s*([\s\S]*?)```/);
    if (m) try {
      const j = JSON.parse(m[1]);
      if (j.summary) it.ai.summary = String(j.summary).slice(0, 500);
      if (j.vibe) it.ai.vibe = String(j.vibe).slice(0, 500);
      if (Array.isArray(j.labels)) it.suggested = this.cleanLabels(j.labels);
      if (Array.isArray(j.expressions)) for (const e of j.expressions.slice(0, 20)) this.addExpr(it, e);
      if (Array.isArray(j.scenes)) it.scenes = j.scenes.slice(0, 12).map(x => ({ scene: String(x.scene || '').slice(0, 300), say: String(x.say || '').slice(0, 500), zh: String(x.zh || '').slice(0, 300),
        vibe: String(x.vibe || '').slice(0, 100), why: String(x.why || '').slice(0, 300), mine: String(x.mine || '').slice(0, 500), tags: (Array.isArray(x.tags) ? x.tags : [x.tags]).filter(Boolean).map(t => String(t).slice(0, 20)).slice(0, 4) })).filter(x => x.say);
    } catch (e) {}
    if (!it.ai.summary) { const l = String(text).split('\n').map(s => s.replace(/^[#\d.\s*、:：]+/, '').trim()).find(s => s.length > 6); it.ai.summary = (l || '').slice(0, 200); }
  }
  addExpr(it, e) {
    const expr = String(e.expr || '').trim().slice(0, 200); if (!expr) return null;
    let x = it.expressions.find(y => y.expr.toLowerCase() === expr.toLowerCase());
    if (!x) { x = { expr, at: Date.now() }; it.expressions.push(x); }
    for (const k of ['sent', 'zh', 'why', 'fp', 'tone', 'who', 'spectrum', 'mine']) if (e[k]) x[k] = (Array.isArray(e[k]) ? e[k].join('；') : String(e[k])).slice(0, k === 'fp' ? 6000 : 1000);
    return x;
  }

  // ---------- 情景库：所有视频里 AI 挑出来的「情景 → 怎么说」 ----------
  allScenes() {
    const out = [];
    for (const it of this.items) if (!it.draft && it.scenes) for (const [i, x] of it.scenes.entries()) out.push(Object.assign({ id: it.id, i, title: it.title, author: it.author, platform: it.platform, at: it.at }, x));
    return out;
  }
  scenesMd() {
    const by = {};
    for (const x of this.allScenes()) { const k = (x.tags && x.tags[0]) || '其他'; (by[k] = by[k] || []).push(x); }
    const L = ['# 情景库', '', '在什么情景下，母语者怎么说。按情景类型分组，来源是看过的视频。', ''];
    for (const [k, xs] of Object.entries(by).sort((a, b) => b[1].length - a[1].length)) {
      L.push('## ' + k + '（' + xs.length + '）', '');
      for (const x of xs) L.push('- **' + x.scene + '**', '  - 原话：' + x.say + (x.zh ? ' —— ' + x.zh : ''), '  - 味道：' + [x.vibe, x.why].filter(Boolean).join('：'), '  - 我来用：' + x.mine, '  - 出自：' + (PLATFORMS[x.platform] || PLATFORMS.web).name + (x.author ? '·' + x.author : '') + '《' + (x.title || '') + '》', '');
    }
    return L.join('\n');
  }

  // ---------- Koofr：每条一份 Markdown ----------
  md(it) {
    const P = PLATFORMS[it.platform] || PLATFORMS.web, d = new Date(it.at);
    const L = ['# ' + (it.title || '（无标题）'), '',
      '- 平台：' + P.name + (it.author ? '　博主：' + it.author : ''),
      it.url ? '- 链接：' + it.url : '', '- 时间：' + d.toLocaleString('zh-CN', { hour12: false }) + '　设备：' + it.device,
      (it.labels || []).length ? '- 类型：' + it.labels.map(k => this.labelName(k)).join('、') : '',
      (it.lists || []).length ? '- 清单：' + it.lists.map(k => this.listName(k)).join('、') : '', ''];
    if (it.note) L.push('## 我的想法', it.note, '');
    if (it.ai && it.ai.text) L.push('## AI 总结', it.ai.text, '');
    if (it.expressions.length) { L.push('## 表达'); for (const e of it.expressions) L.push('- **' + e.expr + '**' + (e.zh ? '：' + e.zh : '') + (e.sent ? '\n  > ' + e.sent : '') + (e.tone ? '\n  语气：' + e.tone : '') + (e.who ? '\n  对谁说：' + e.who : '') + (e.spectrum ? '\n  光谱：' + e.spectrum : '') + (e.why ? '\n  第一性：' + e.why : '') + (e.mine ? '\n  我来用：' + e.mine : '') + (e.fp ? '\n\n' + e.fp.split('\n').map(s => '  ' + s).join('\n') : '')); L.push(''); }
    if (it.transcript.length) { L.push('## 字幕'); for (const s of it.transcript) { L.push((it.stars.includes(s.t) ? '★ ' : '') + '[' + fmtT(s.t) + '] ' + s.text + (s.zh ? '　' + s.zh : '')); const la = (it.lineAi || {})[String(s.t)]; if (la) L.push('', '> ' + la.split('\n').join('\n> '), ''); for (const a of ((it.anno || {}).items || []).filter(x => x.t === s.t)) L.push('  - 【' + this.labelName(a.label) + '】' + (a.key ? a.key + '：' : '') + a.note); } }
    return L.filter(x => x !== null).join('\n');
  }
  koofrSoon(id) {
    (this.dirty = this.dirty || new Set()).add(id);
    clearTimeout(this.kT); this.kT = setTimeout(() => this.koofrFlush().catch(e => { this.koofr = { ok: false, msg: e.message, at: Date.now() }; }), 6000);
  }
  async koofrFlush() {
    const sl = this.hub.adapter('starlink');
    if (!sl || !sl.koofrCfg || !sl.koofrCfg()) { this.koofr = { ok: false, msg: '没配置 Koofr（凭据和群星链接共用）' }; return; }
    const ids = [...this.dirty]; this.dirty.clear();
    const mk = new Set();
    const mkcol = async p => { if (mk.has(p)) return; mk.add(p); await sl.dav('MKCOL', p); };
    for (const id of ids) {
      const it = this.items.find(x => x.id === id); if (!it || it.draft) continue;
      const P = PLATFORMS[it.platform] || PLATFORMS.web;
      const dir = ['群星', '英语笔记', P.name, safeName(it.author || '未知作者')];
      for (let i = 1; i <= dir.length; i++) await mkcol(dir.slice(0, i).join('/'));
      const rel = dir.join('/') + '/' + new Date(it.at).toISOString().slice(0, 10) + ' ' + safeName(it.title) + ' ' + it.id.slice(-4) + '.md';
      if (it.koofrPath && it.koofrPath !== rel) await sl.dav('DELETE', it.koofrPath).catch(() => {});
      const r = await sl.dav('PUT', rel, Buffer.from(this.md(it), 'utf8'));
      if (r.status >= 300) throw new Error('Koofr PUT ' + r.status);
      it.koofrPath = rel; it.koofrAt = Date.now();
    }
    // 汇总一份「情景库.md」：所有视频里的情景按类型放一起
    await mkcol('群星'); await mkcol('群星/英语笔记');
    await sl.dav('PUT', '群星/英语笔记/情景库.md', Buffer.from(this.scenesMd(), 'utf8')).catch(() => {});
    this.save();
    this.koofr = { ok: true, msg: '已同步到 Koofr「群星/英语笔记」', at: Date.now() };
  }

  // ---------- 类型 / 清单 ----------
  cleanLabels(a) { const ok = new Set(this.labels.map(x => x.id)); return [...new Set((Array.isArray(a) ? a : a ? [a] : []).map(String).map(s => { const l = this.labels.find(x => x.id === s || x.name === s); return l ? l.id : s; }).filter(s => ok.has(s)))]; }
  cleanLists(a) {
    const out = [];
    for (let s of (Array.isArray(a) ? a : a ? [a] : []).map(x => String(x).trim()).filter(Boolean)) {
      let l = this.lists.find(x => x.id === s || x.name === s);
      if (!l) l = this.listAdd(s);   // 按名字给的、还没有的清单：顺手建
      if (!out.includes(l.id)) out.push(l.id);
    }
    return out;
  }
  listAdd(name) {
    name = String(name || '').trim().slice(0, 40); if (!name) throw new Error('清单名字不能空');
    const old = this.lists.find(x => x.name === name); if (old) return old;
    const l = { id: 'l' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'), name, at: Date.now() };
    this.lists.push(l); this.saveLists(); return l;
  }
  saveLists() { try { fs.writeFileSync(this.listsFile, JSON.stringify(this.lists, null, 2)); } catch (e) {} }
  labelName(k) { return (this.labels.find(x => x.id === k) || {}).name || k; }
  listName(k) { return (this.lists.find(x => x.id === k) || {}).name || k; }

  // 精看页：按目的让 AI 标出值得看的片段（按「视频 + 目的」缓存）
  async focus(it, goal, force) {
    if (!GOALS[goal]) throw new Error('不认识这个目的：' + goal);
    if (!it.transcript.length) throw new Error('还没有字幕，先等字幕出来');
    it.focus = it.focus || {};
    if (it.focus[goal] && !force) return it.focus[goal];
    const tr = it.transcript.map(s => '[' + s.t + '] ' + s.text).join('\n').slice(0, 30000);
    const text = await this.deepseek(fill(PROMPT_FOCUS, { goal: GOALS[goal], src: this.srcText(it), title: it.title || '（无标题）', transcript: tr, noteLine: it.note ? '\n我收藏时写的想法：' + it.note : '' }));
    const m = String(text).match(/```json\s*([\s\S]*?)```/) || String(text).match(/(\{[\s\S]*\})/);
    let segs = [];
    try { segs = (JSON.parse(m[1]).segs || []); } catch (e) { throw new Error('AI 返回的不是 JSON：' + String(text).slice(0, 120)); }
    const ts = it.transcript.map(s => s.t), near = t => ts.reduce((a, b) => Math.abs(b - t) < Math.abs(a - t) ? b : a, ts[0]);
    segs = segs.slice(0, 8).map(x => ({ t: near(+x.t || 0), end: +x.end || null, title: String(x.title || '').slice(0, 60), why: String(x.why || '').slice(0, 300), quote: String(x.quote || '').slice(0, 300) })).sort((a, b) => a.t - b.t);
    it.focus[goal] = { segs, at: Date.now(), model: this.ds().model };
    this.save(); return it.focus[goal];
  }

  // 字幕下的标注：一次让 AI 按四类（词汇 / 表达 / 思维 / 语气）标出值得学的句子
  async annotate(it, force) {
    if (!it.transcript.length) throw new Error('还没有字幕，先等字幕出来');
    if (it.anno && !force) return it.anno;
    if (this.annoBusy && this.annoBusy[it.id]) return this.annoBusy[it.id];
    this.annoBusy = this.annoBusy || {};
    const job = (async () => {
      const tr = it.transcript.map(s => '[' + s.t + '] ' + s.text).join('\n').slice(0, 30000);
      const text = await this.deepseek(fill(PROMPT_ANNO, { src: this.srcText(it), title: it.title || '（无标题）', transcript: tr, noteLine: it.note ? '\n我收藏时写的想法：' + it.note + '（相关的地方多标一点）' : '' }));
      const m = String(text).match(/```json\s*([\s\S]*?)```/) || String(text).match(/(\{[\s\S]*\})/);
      let a = []; try { a = JSON.parse(m[1]).anno || []; } catch (e) { throw new Error('AI 返回的不是 JSON：' + String(text).slice(0, 120)); }
      const ts = it.transcript.map(s => s.t), near = t => ts.reduce((x, y) => Math.abs(y - t) < Math.abs(x - t) ? y : x, ts[0]);
      const ok = new Set(this.labels.map(l => l.id));
      const items = a.filter(x => ok.has(x.label) && x.note).slice(0, 40).map(x => {
        let t = near(+x.t || 0); const key = String(x.key || '').slice(0, 200);
        // AI 给的秒数偏了：按原文在字幕里找一下
        const kk = key.toLowerCase().slice(0, 24), line = it.transcript.find(s => s.t === t);
        if (kk && line && !line.text.toLowerCase().includes(kk.slice(0, 12))) { const hit = it.transcript.find(s => s.text.toLowerCase().includes(kk.slice(0, 12))); if (hit) t = hit.t; }
        return { t, label: x.label, key, note: String(x.note).slice(0, 400) };
      }).sort((x, y) => x.t - y.t);
      it.anno = { items, at: Date.now(), model: this.ds().model };
      // 标注里出现的类型：没选过类型的，当建议
      if (!(it.labels || []).length) { const c = {}; for (const x of items) c[x.label] = (c[x.label] || 0) + 1; const top = Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 2).map(x => x[0]); if (top.length && !(it.suggested || []).length) it.suggested = top; }
      this.save(); this.koofrSoon(it.id); return it.anno;
    })();
    this.annoBusy[it.id] = job;
    try { return await job; } finally { delete this.annoBusy[it.id]; }
  }
  // 中英翻译：每句加中文（分批，每批 60 行）
  async translate(it, force) {
    const tr = it.transcript; if (!tr.length) throw new Error('还没有字幕');
    if (!force && tr.every(s => s.zh)) return tr;
    if (this.trBusy && this.trBusy[it.id]) return this.trBusy[it.id];
    this.trBusy = this.trBusy || {};
    const job = (async () => {
      for (let i = 0; i < tr.length; i += 60) {
        const part = tr.slice(i, i + 60); if (!force && part.every(s => s.zh)) continue;
        const text = await this.deepseek(fill(PROMPT_TR, { n: part.length, lines: part.map((s, k) => (k + 1) + '. ' + s.text).join('\n') }));
        const m = String(text).match(/```json\s*([\s\S]*?)```/) || String(text).match(/(\{[\s\S]*\})/);
        let zh = []; try { zh = JSON.parse(m[1]).zh || []; } catch (e) { throw new Error('翻译返回的不是 JSON'); }
        part.forEach((s, k) => { if (zh[k]) s.zh = String(zh[k]).replace(/^\d+[.、]\s*/, '').slice(0, 500); });
        this.save();
      }
      this.koofrSoon(it.id); return tr;
    })();
    this.trBusy[it.id] = job;
    try { return await job; } finally { delete this.trBusy[it.id]; }
  }

  // ---------- 给界面 / 设备的接口 ----------
  isLocalVideo(x) {
    return !!((x.media && fs.existsSync(x.media)) || (x.video && x.videoStatus === 'ok' && fs.existsSync(x.video)));
  }
  summary() {
    const groups = {}, devCnt = {};
    for (const it of this.items) {
      if (it.draft) continue;
      const g = groups[it.platform] || (groups[it.platform] = { key: it.platform, name: (PLATFORMS[it.platform] || {}).name || it.platform, n: 0, authors: {} });
      g.n++; const a = it.author || '未知作者'; g.authors[a] = (g.authors[a] || 0) + 1;
      const dn = this.deviceName(it.device); devCnt[dn] = (devCnt[dn] || 0) + 1;
    }
    const v = this.hub.adapter('vocab');
    let marksN = 0; try { marksN = require('../../lib/marks').load().length; } catch (e) {}
    return { groups: Object.values(groups), devices: Object.entries(devCnt).sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n })),
      platforms: Object.fromEntries(Object.entries(PLATFORMS).map(([k, p]) => [k, { name: p.name, color: p.color, mark: p.mark, icon: fs.existsSync(path.join(this.iconDir, k + '.png')) }])),
      vocab: v ? { n: v.live().length, counts: v.counts() } : null, marks: marksN, nScenes: this.allScenes().length, koofr: this.koofr, hasKey: !!this.ds().key,
      labels: this.labels.map(l => Object.assign({}, l, { n: this.items.filter(x => !x.draft && (x.labels || []).includes(l.id)).length })),
      lists: this.lists.map(l => Object.assign({}, l, { n: this.items.filter(x => !x.draft && (x.lists || []).includes(l.id)).length })),
      inbox: this.items.filter(x => !x.draft && !(x.labels || []).length).length, goals: Object.keys(GOALS), reviewDue: this.reviewCards().filter(c => c.isDue).length };
  }
  async api(u, body, req) {
    const p = u.pathname;
    if (p === '/api/notebook') {
      const pf = u.searchParams.get('platform'), au = u.searchParams.get('author'), q = (u.searchParams.get('q') || '').toLowerCase();
      let list = this.items.filter(x => !x.draft);
      if (pf) list = list.filter(x => x.platform === pf);
      if (au) list = list.filter(x => (x.author || '未知作者') === au);
      if (q) list = list.filter(x => (x.title + ' ' + x.author + ' ' + x.note + ' ' + this.deviceName(x.device) + ' ' + x.expressions.map(e => e.expr).join(' ')).toLowerCase().includes(q));
      const lb = u.searchParams.get('label'), ls = u.searchParams.get('list'), dv = u.searchParams.get('device');
      if (lb) list = list.filter(x => (x.labels || []).includes(lb));
      if (ls) list = list.filter(x => (x.lists || []).includes(ls));
      if (dv) list = list.filter(x => this.deviceName(x.device) === dv);
      if (u.searchParams.get('inbox') === '1') list = list.filter(x => !(x.labels || []).length);
      return Object.assign(this.summary(), { items: list.slice(0, 300).map(x => { const local = this.isLocalVideo(x); return Object.assign({}, x, { transcript: undefined, screen: undefined, focus: undefined, anno: undefined, video: undefined, deviceLabel: this.deviceName(x.device), nAnno: x.anno ? x.anno.items.length : 0, hasVideo: local, isLocal: local, hasThumb: !!((x.video && x.videoStatus === 'ok') || (x.media && !/\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i.test(x.media)) || x.cover), nSub: x.transcript.length, ai: x.ai ? { summary: x.ai.summary, at: x.ai.at } : null }); }) });
    }
    if (p === '/api/notebook/item') {
      const it = this.get(u.searchParams.get('id'));
      if (u.searchParams.get('open') === '1' && this.canCache(it) && !(it.video && fs.existsSync(it.video)) && it.videoStatus !== 'err') this.cacheVideo(it, false, true).catch(() => {});
      const local = this.isLocalVideo(it);
      return { item: Object.assign({}, it, { video: undefined, deviceLabel: this.deviceName(it.device), hasVideo: local, isLocal: local }) };
    }
    if (p === '/api/notebook/scenes') return { scenes: this.allScenes() };
    if (p === '/api/notebook/wake') {   // 手机 / 平板上的群星学习：欧路被系统清掉了、自己拉不起来 → 中台用 root 拉
      const pkg = String(body.pkg || ''); if (!['com.eusoft.eudic', 'com.eusoft.eudic.play'].includes(pkg)) throw new Error('只能拉欧路');
      const dev = this.hub.adapter('device'); if (!dev) throw new Error('权限管家没开');
      const ids = Object.entries(dev.perm || {}).filter(([, v]) => (v.alive || []).includes(pkg)).map(([k]) => k);
      const r = await Promise.all(ids.map(id => dev.wake(id, pkg).then(m => id + '：' + m, e => id + '：' + e.message)));
      return { result: r };
    }
    if (p === '/api/notebook/asr') {
      const hw = await this.hw(u.searchParams.get('probe') === '1');
      return { set: this.asrSet, hw: Object.assign({}, hw, { installing: this.installing || '' }), models: WHISPER_MODELS, queue: this.asrWait,
        jobs: this.items.filter(x => x.media || x.status === 'fetching').slice(0, 30).map(x => ({ id: x.id, title: x.title, status: x.status, statusMsg: x.statusMsg, progress: x.progress, at: x.at, n: x.transcript.length, platform: x.platform })) };
    }
    if (p === '/api/notebook/asr/set') {
      const A = this.asrSet, o = body || {};
      if (['whisper', 'sensevoice'].includes(o.engine)) A.engine = o.engine;
      if (typeof o.model === 'string' && /^[\w.-]{2,40}$/.test(o.model)) A.model = o.model;
      if (['auto', 'cuda', 'cpu'].includes(o.device)) A.device = o.device;
      if (['auto', 'float16', 'int8_float16', 'int8', 'float32'].includes(o.compute)) A.compute = o.compute;
      if (['en', 'auto', 'zh', 'ja'].includes(o.lang)) A.lang = o.lang;
      if (typeof o.autoAi === 'boolean') A.autoAi = o.autoAi;
      if (typeof o.watch === 'boolean') { if (o.watch && !A.watch) A.watchSince = Date.now(); A.watch = o.watch; }
      if (typeof o.watchDir === 'string' && o.watchDir.trim() && o.watchDir.trim() !== A.watchDir) {
        const d = path.resolve(o.watchDir.trim()); fs.mkdirSync(d, { recursive: true }); A.watchDir = d; A.watchSince = Date.now();
      }
      this.saveAsr(); return { set: A };
    }
    if (p === '/api/notebook/asr/cuda') { this.installCuda(); return { installing: this.installing }; }
    if (p === '/api/notebook/asr/open') {   // 在资源管理器里打开监视文件夹
      if (process.platform === 'darwin') require('../../lib/mac').open(this.asrSet.watchDir); else spawn('explorer.exe', [this.asrSet.watchDir], { detached: true, windowsHide: false }).unref(); return {};
    }
    if (p === '/api/notebook/add') return this.add(body, req);
    if (p === '/api/notebook/lists') {   // 清单：不带 op = 列出；op = add / rename / del / order
      const o = body || {};
      if (o.op === 'add') return { list: this.listAdd(o.name), lists: this.lists };
      if (o.op === 'rename') { const l = this.lists.find(x => x.id === o.id); if (!l) throw new Error('没有这个清单'); l.name = String(o.name || '').trim().slice(0, 40) || l.name; this.saveLists(); return { lists: this.lists }; }
      if (o.op === 'del') { this.lists = this.lists.filter(x => x.id !== o.id); for (const it of this.items) if ((it.lists || []).includes(o.id)) it.lists = it.lists.filter(x => x !== o.id); this.saveLists(); this.save(); return { lists: this.lists }; }
      if (o.op === 'order' && Array.isArray(o.ids)) { this.lists.sort((a, b) => o.ids.indexOf(a.id) - o.ids.indexOf(b.id)); this.saveLists(); return { lists: this.lists }; }
      return { lists: this.lists, labels: this.labels };
    }
    if (p === '/api/notebook/review') {
      const L = this.reviewCards();
      if (body && body.key) { const r = this.reviewMark(body.key, !!body.ok); return { rv: r, left: this.reviewCards().filter(c => c.isDue).length }; }
      const lb = u.searchParams.get('label'), ls = u.searchParams.get('list');
      let due = L.filter(c => c.isDue); if (lb) due = due.filter(c => c.labels.includes(lb)); if (ls) due = due.filter(c => c.lists.includes(ls));
      return { cards: due.sort((a, b) => a.due - b.due).slice(0, 60), total: L.length, due: L.filter(c => c.isDue).length };
    }
    if (p === '/api/notebook/browser') {
      if (!this.useBrowser()) return { off: true, msg: '群星浏览器没开（只支持 Windows，config 里 notebook.browser 不是 false）' };
      if (body && body.op === 'login') return await this.br().login(body.site);
      return { sites: await this.br().status() };
    }
    if (p === '/api/notebook/anno') { const it = this.get(body.id); return { anno: await this.annotate(it, !!body.force), suggested: it.suggested || [] }; }
    if (p === '/api/notebook/translate') { const it = this.get(body.id); const tr = await this.translate(it, !!body.force); return { zh: tr.map(s => s.zh || '') }; }
    if (p === '/api/notebook/focus') { const it = this.get(body.id || u.searchParams.get('id')); return { focus: await this.focus(it, body.goal || u.searchParams.get('goal'), !!body.force) }; }
    if (p === '/api/notebook/video') { const it = this.get(body.id); this.cacheVideo(it, true, true).catch(() => {}); return { videoStatus: it.videoStatus }; }
    if (p === '/api/notebook/grab') return this.grab(body, req);
    if (p === '/api/notebook/line') {   // 看视频时点一句「问 AI」：只讲这一句，几秒出结果；顺手加 ★
      const it = this.get(body.id); const t = +body.t;
      let i = it.transcript.findIndex(x => x.t === t); if (i < 0) i = it.transcript.findIndex(x => x.text === body.text);
      const line = i >= 0 ? it.transcript[i].text : String(body.text || '');
      const ctx = it.transcript.slice(Math.max(0, i - 3), i).map(x => x.text).join('\n') || '（无）';
      if (i >= 0 && !it.stars.includes(it.transcript[i].t)) it.stars.push(it.transcript[i].t);
      it.lineAi = it.lineAi || {};
      const key = String(i >= 0 ? it.transcript[i].t : t);
      if (!it.lineAi[key]) { it.lineAi[key] = await this.deepseek(fill(PROMPT_LINE, { src: this.srcText(it), title: it.title || '', ctx, line })); this.save(); if (!it.draft) this.koofrSoon(it.id); }
      return { text: it.lineAi[key], t: +key };
    }
    if (p === '/api/notebook/confirm') { const it = this.get(body.id); delete it.draft; if (typeof body.note === 'string') it.note = body.note.slice(0, 5000); this.save(); this.koofrSoon(it.id); return { item: it }; }
    if (p === '/api/notebook/discard') { this.items = this.items.filter(x => !(x.id === body.id && x.draft)); this.save(); return {}; }
    if (p === '/api/notebook/update') {
      const it = this.get(body.id);
      for (const k of ['note', 'title', 'author', 'url']) if (typeof body[k] === 'string') it[k] = body[k].slice(0, 5000);
      if (typeof body.device === 'string' && body.device.trim()) it.device = this.deviceName(body.device);
      if (body.platform && PLATFORMS[body.platform]) it.platform = body.platform;
      if (typeof body.transcriptText === 'string') it.transcript = body.transcriptText.split('\n').map(s => s.trim()).filter(Boolean).map((s, i) => { const m = s.match(/^\[?(\d+):(\d\d)\]?\s*(.*)$/); return m ? { t: +m[1] * 60 + +m[2], text: m[3] } : { t: i, text: s }; });
      if (body.star != null) { const t = +body.star; it.stars = it.stars.includes(t) ? it.stars.filter(x => x !== t) : it.stars.concat(t); }
      if (body.ai) this.setAi(it, body.ai, 'pasted');
      if (typeof body.srt === 'string' && body.srt.trim()) { const tr = srtParse(body.srt); if (!tr.length) throw new Error('读不出字幕（要 .srt 或 .vtt 格式）'); it.transcript = tr; it.status = 'ok'; it.statusMsg = '手修字幕 ' + tr.length + ' 句（' + String(body.srtName || '导入').slice(0, 60) + '）'; it.subSrc = 'manual'; if (it.focus) it.focus = {}; delete it.anno; }
      if (Array.isArray(body.labels)) it.labels = this.cleanLabels(body.labels);
      if (Array.isArray(body.lists)) it.lists = this.cleanLists(body.lists);
      if (body.toggleLabel) { const k = this.cleanLabels([body.toggleLabel])[0]; if (k) it.labels = it.labels.includes(k) ? it.labels.filter(x => x !== k) : it.labels.concat(k); }
      if (body.toggleList) { const k = this.cleanLists([body.toggleList])[0]; if (k) it.lists = it.lists.includes(k) ? it.lists.filter(x => x !== k) : it.lists.concat(k); }
      if (body.acceptSuggested && it.suggested) { it.labels = [...new Set(it.labels.concat(it.suggested))]; }
      this.save(); this.koofrSoon(it.id); const local = this.isLocalVideo(it); return { item: Object.assign({}, it, { video: undefined, deviceLabel: this.deviceName(it.device), hasVideo: local, isLocal: local }) };
    }
    if (p === '/api/notebook/delete') {
      const it = this.items.find(x => x.id === body.id);
      if (it && it.media && path.dirname(it.media) === this.mediaDir) try { fs.unlinkSync(it.media); } catch (e) {}   // 只删拖进来的副本，监视文件夹里的原文件不动
      if (it && it.video && path.dirname(it.video) === this.videoDir) try { fs.unlinkSync(it.video); } catch (e) {}
      this.items = this.items.filter(x => x.id !== body.id); this.save(); return {};
    }
    if (p === '/api/notebook/refetch') { const it = this.get(body.id); it.transcript = []; delete it.anno; this.enrich(it.id).catch(() => {}); return {}; }
    if (p === '/api/notebook/expr') {   // 加表达 / 删表达 / 单词进复习
      const it = this.get(body.id);
      if (body.remove) { it.expressions = it.expressions.filter(e => e.expr !== body.remove); this.save(); this.koofrSoon(it.id); return { item: it }; }
      const x = this.addExpr(it, body); this.save(); this.koofrSoon(it.id);
      let review = null;
      if (body.review) {
        const v = this.hub.adapter('vocab');
        if (v && /^[A-Za-z][A-Za-z'\-]*$/.test(x.expr)) review = v.addMine({ word: x.expr, context: x.sent || '', zh: x.zh, src: this.srcText(it) });
        else { x.review = true; review = { phrase: true }; }   // 短语先在笔记本里标记，复习页以后接
      }
      return { item: it, review };
    }
    if (p === '/api/notebook/prompt') {
      const kind = u.searchParams.get('kind');
      if (kind === 'week') return { prompt: this.promptWeek(Date.now() - 7 * 86400e3) };
      const it = this.get(u.searchParams.get('id'));
      if (kind === 'fp') { const e = it.expressions.find(x => x.expr === u.searchParams.get('expr')) || { expr: u.searchParams.get('expr') }; return { prompt: this.promptFP(e.expr, e.sent, this.srcText(it)) }; }
      return { prompt: this.promptFor(it, true) };
    }
    if (p === '/api/notebook/ai') {   // 有 DeepSeek key 就当场总结
      const it = this.get(body.id);
      if (body.expr) { const e = this.addExpr(it, { expr: body.expr }); e.fp = await this.deepseek(this.promptFP(e.expr, e.sent, this.srcText(it))); this.save(); this.koofrSoon(it.id); return { item: it }; }
      this.setAi(it, await this.deepseek(this.promptFor(it, true)), this.ds().model); this.save(); this.koofrSoon(it.id); return { item: it };
    }
    if (p === '/api/notebook/icon') {   // 手机交上来的平台 App 图标（png base64）
      const k = PLATFORMS[body.platform] ? body.platform : platformOf({ pkg: body.pkg });
      if (!PLATFORMS[k] || !body.png) throw new Error('缺平台或图片');
      const buf = Buffer.from(String(body.png), 'base64');
      if (buf.length > 300e3 || buf.slice(1, 4).toString() !== 'PNG') throw new Error('不是 png');
      fs.writeFileSync(path.join(this.iconDir, k + '.png'), buf); return { platform: k };
    }
    if (p === '/api/notebook/koofr') { this.items.forEach(x => this.dirty ? this.dirty.add(x.id) : null); this.dirty = new Set(this.items.map(x => x.id)); await this.koofrFlush(); return { koofr: this.koofr }; }
    throw new Error('没有这个接口');
  }
  icon(k, res) {
    const f = path.join(this.iconDir, String(k).replace(/[^\w]/g, '') + '.png');
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' }); fs.createReadStream(f).pipe(res);
  }

  async probe() { return { _note: { items: this.items.length, koofr: this.koofr } }; }
  actions() {
    return {
      add: async (o) => this.add(o),
      koofrSync: async () => { this.dirty = new Set(this.items.map(x => x.id)); await this.koofrFlush(); return this.koofr.msg; }
    };
  }
}

function fmtT(t) { t = Math.max(0, Math.round(+t || 0)); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); }
function srtParse(s) {
  const out = [];
  for (const b of String(s).replace(/\r/g, '').split(/\n\n+/)) {
    const m = b.match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->/); if (!m) continue;
    const text = b.split('\n').filter(l => !/-->/.test(l) && !/^\d+$/.test(l.trim()) && !/^WEBVTT/.test(l)).join(' ').trim();
    if (text) out.push({ t: Math.round((+m[1] * 3600 + +m[2] * 60 + +m[3] + +('0.' + m[4])) * 10) / 10, text });
  }
  return out;
}

module.exports = NotebookAdapter;
module.exports.PLATFORMS = PLATFORMS;
