// 群星学习 · 分类规则。
// 规则引擎照 ActivityWatch（aw-webui/src/util/classes.ts）的做法：每条规则一个正则，同时命中几条时
// 显式 priority 优先，否则层级越深越优先（categoryRank = 层数 × 10）。小改：每条规则多一个 cat，
// 说明这类算 学习(study) / 摸鱼(slack) / 其他(neutral)；科目（英语、面试…）自动变成「学习 > 科目」规则，优先级最高。
// 视频平台（B站 / YouTube / 小红书…）不只看规则：先认 UP 主，再看标题，见 studywatch.js。

const PLAT = {
  bili: { name: 'B站', pkgs: ['tv.danmaku.bili', 'tv.danmaku.bilibilihd', 'com.bilibili.app.in'] },
  yt: { name: 'YouTube', pkgs: ['com.google.android.youtube', 'app.revanced.android.youtube', 'app.rvx.android.youtube'] },
  xhs: { name: '小红书', pkgs: ['com.xingin.xhs'] },
  ins: { name: 'Instagram', pkgs: ['com.instagram.android'] },
  tiktok: { name: 'TikTok', pkgs: ['com.zhiliaoapp.musically', 'com.ss.android.ugc.trill'] },
  douyin: { name: '抖音', pkgs: ['com.ss.android.ugc.aweme'] }
};
const BROWSERS = /^(chrome|msedge|firefox|brave|opera|vivaldi|arc|safari|360se|360chrome|qqbrowser|sogouexplorer)$/i;
const BROWSER_SUFFIX = /\s+[-—]\s+(?:[^-—]{1,30}\s+[-—]\s+)?(?:Google Chrome|Microsoft\W*Edge|Mozilla Firefox|Firefox|Brave|Opera|Vivaldi|Arc)\s*$/;

// 工作/学习大类细分（开发 / 英语 / 课程 / 面试刷题 / 文档资料 / AI 辅助），摸鱼不细分（统一归为「摸鱼」），其余归「其他」
const DEFAULT_RULES = [
  { name: ['工作/学习'], regex: '', cat: 'study' },
  { name: ['工作/学习', '开发'], keys: ['app', 'title', 'url'], regex: 'GitHub|Stack Overflow|GitLab|Visual Studio Code|^Code$|Cursor|Antigravity|Windsurf|Trae|Zed|Xcode|Android Studio|IntelliJ|PyCharm|WebStorm|WindowsTerminal|PowerShell|^cmd$|^terminal$|iTerm|Warp|Ghostty|Termux|Token Monitor|Figma|Postman|Docker|localhost|127\\.0\\.0\\.1|vercel\\.com|cloudflare\\.com|supabase\\.com|npmjs\\.com|developer\\.mozilla', cat: 'study' },
  { name: ['工作/学习', '英语'], keys: ['app', 'title', 'pkg', 'url'], regex: 'eudic|欧路|Anki|Duolingo|多邻国|starry\\.lookup|群星取词|有道|扇贝|不背单词|墨墨|cambridge|oxford|ielts|toefl|英语|雅思|托福|单词', cat: 'study' },
  { name: ['工作/学习', '课程'], keys: ['app', 'title', 'url'], regex: 'coursera|edx\\.org|udemy|mooc|学堂在线|中国大学MOOC|canvas|blackboard|moodle|gradescope|piazza|edstem|课堂|课程|课件|讲义|作业|lecture|syllabus|assignment|exam|复习', cat: 'study' },
  { name: ['工作/学习', '面试刷题'], keys: ['app', 'title', 'url'], regex: 'LeetCode|力扣|牛客|HackerRank|Codeforces|AtCoder|面试|算法|八股|system design', cat: 'study' },
  { name: ['工作/学习', '文档资料'], keys: ['app', 'title', 'url'], regex: 'Notion|Obsidian|WINWORD|^Word$|EXCEL|PowerPoint|POWERPNT|Acrobat|Preview|Pages|Keynote|Numbers|Overleaf|Google Docs|Google 表格|Google Slides|docs\\.google\\.com|OneNote|Zotero|WPS|Typora|GoodNotes|Notability|MarginNote|语雀|Yuque|arxiv\\.org|scholar\\.google|wikipedia\\.org', cat: 'study' },
  { name: ['工作/学习', 'AI 辅助'], keys: ['app', 'title', 'url'], regex: 'Claude|ChatGPT|DeepSeek|Gemini|Kimi|Perplexity|Grok|Poe|豆包|Doubao|元宝|Copilot|Ollama|LM Studio|openai\\.com|anthropic\\.com|aistudio\\.google', cat: 'study' },
  // 摸鱼：不细分，全部统一归为「摸鱼」
  { name: ['摸鱼'], regex: 'B站|哔哩哔哩|bilibili|danmaku|YouTube|youtu\\.be|抖音|aweme|快手|gifmaker|爱奇艺|qiyi|腾讯视频|qqlive|优酷|youku|Netflix|芒果TV|西瓜视频|Twitch|斗鱼|虎牙|短剧播放器|短剧|iwara|heytap\\.yoli|IINA|VLC|PotPlayer|小红书|xingin|微博|weibo|知乎|zhihu|Instagram|TikTok|musically|Twitter|x\\.com|reddit|Facebook|豆瓣|贴吧|baidu\\.tieba|虎扑|hupu|NGA|V2EX|Threads|Steam|原神|Genshin|yuanshen|王者荣耀|sgame|League|英雄联盟|Minecraft|崩坏|星穹铁道|和平精英|mihoyo|tencent\\.tmgp|TapTap|Epic Games|venera|漫画|comic|manga|legato|kazusa|起点|番茄小说|番茄阅读|七猫|phoenix\\.read|dragon\\.read|晋江|哔咔|EhViewer|Tachiyomi|Mihon|淘宝|taobao|天猫|tmall|京东|jingdong|拼多多|pinduoduo|闲鱼|idlefish|alibaba\\.wireless|1688|得物|唯品会|Amazon|Temu', cat: 'slack', priority: 20 },
  // 其他：沟通、浏览器/搜索、网络与系统、生活、音乐（全部归在 neutral / 其他）
  { name: ['其他', '沟通'], regex: 'WeChat|微信|tencent\\.mm|^QQ$|mobileqq|tencent\\.tim|^TIM$|Telegram|challegram|WhatsApp|Discord|Slack|Signal|Messenger|飞书|Lark|钉钉|腾讯会议|Zoom|android\\.phone|android\\.incallui|android\\.mms|android\\.contacts|FaceTime|Gmail|Outlook|Thunderbird|邮箱|Spark|^Mail$', cat: 'neutral' },
  { name: ['其他', '浏览器与搜索'], regex: '^chrome\\b|android\\.chrome|^safari\\b|Firefox|mozilla\\.firefox|msedge|Brave|^Arc$|mark\\.via|heytap\\.browser|quark|夸克|googlequicksearchbox|heytap\\.quicksearchbox', cat: 'neutral', priority: 10 },
  { name: ['其他', '网络与工具'], regex: 'Shadowrocket|Clash|clash-verge|metacubex|Tailscale|Surge|Loon|Quantumult|v2ray|Mihomo|Sing-box|kernelsu|magisk|mt\\.plus|shizuku|lspatch|lsposed|android\\.shell|星链|群星链接|PixPin|好好云|vpnhotspot', cat: 'neutral' },
  { name: ['其他', '生活与出行'], regex: 'sankuai\\.meituan|美团|ele\\.me|饿了么|dianping|大众点评|AlipayGphone|支付宝|commbank|netbank|ct\\.client|mc10086|10010|shark\\.kty|记账|银行|云闪付|中国电信|中国移动|autonavi|高德|BaiduMap|^Maps$|地图|skypicker|Kiwi|ctrip|携程|12306|didi|滴滴|Uber|sf\\.activity|顺丰', cat: 'neutral' },
  { name: ['其他', '系统'], regex: 'loginwindow|^Finder$|android\\.settings|wirelesssettings|securitypermission|notificationmanager|alarmclock|soundrecorder|ocrscanner|oplus\\.camera|android\\.vending|heytap\\.market|google\\.android\\.gms|launcher|systemui|System Settings|App Store|设置|时钟|相机|相册|扫一扫|oplus\\.aimemory|oplus\\.appdetail|heytap\\.pictorial', cat: 'neutral', priority: 12 },
  { name: ['其他', '音乐'], regex: 'Spotify|网易云|cloudmusic|QQ音乐|qqmusic|starry\\.music|群星音乐|酷狗|Apple Music|maxmpz\\.audioplayer|Poweramp|汽水音乐', cat: 'neutral' }
];

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 科目 → 规则（关键词和程序名都算），排在最前、优先级最高
function subjectRules(subjects) {
  return subjects.filter(s => !s.hidden).map(s => {
    // 关键词：标题里出现就算；程序名 / 包名：只认整个程序名或包名里的一段（不拿去匹配标题，免得网页标题里带 Claude 就算）
    const kw = (s.keywords || []).map(x => String(x).trim()).filter(x => x.length >= 2).map(esc);
    const ap = (s.apps || []).map(x => String(x).trim()).filter(Boolean).map(x => '(?:^|\\.)' + esc(x) + '(?:\\.|$)');
    // 和 ActivityWatch 的 select_keys 一样：关键词只看窗口标题，程序名 / 包名规则只看 App 名和包名
    return [kw.length ? { name: ['工作/学习', s.name], regex: kw.join('|'), keys: ['title', 'url'], cat: 'study', sid: s.id, priority: 100 } : null,
            ap.length ? { name: ['工作/学习', s.name], regex: ap.join('|'), keys: ['app', 'pkg'], cat: 'study', sid: s.id, priority: 100 } : null];
  }).flat().filter(Boolean);
}

const rank = r => Number.isInteger(r.priority) ? r.priority : r.name.length * 10;
const reCache = new Map();
function re(r) {
  const k = r.regex + '/' + (r.case ? '' : 'i');
  if (!reCache.has(k)) { try { reCache.set(k, new RegExp(r.regex, (r.case ? '' : 'i') + 'm')); } catch (e) { reCache.set(k, null); } }
  return reCache.get(k);
}
// 和 ActivityWatch 的 matchString 一样：所有命中的规则里取 rank 最高的。fields = { app, title, pkg, url }
function classify(fields, rules) {
  const all = ['app', 'title', 'pkg', 'url'].map(k => fields[k]).filter(Boolean).join('\n');
  let best = null;
  for (const r of rules) {
    if (!r.regex) continue;
    const x = re(r); if (!x) continue;
    const str = r.keys ? r.keys.map(k => fields[k]).filter(Boolean).join('\n') : all;
    if (!str || !x.test(str)) continue;
    if (!best || rank(r) > rank(best)) best = r;
  }
  if (!best) return { cls: '其他', cat: 'neutral', sid: null, unclassified: true };
  const catVal = best.cat || 'neutral';
  // 摸鱼不细分，统一归为「摸鱼」
  const cls = catVal === 'slack' ? '摸鱼' : best.name.join(' > ');
  return { cls, cat: catVal, sid: best.sid || null, unclassified: false };
}

// 电脑窗口标题 / URL → 视频平台（浏览器里的 B站 / YouTube / 小红书…）
function pcVideo(fg) {
  if (!fg || !BROWSERS.test(String(fg.p || ''))) return null;
  let t = String(fg.t || '').replace(BROWSER_SUFFIX, '').trim();
  const u = String(fg.u || '').trim();
  let m;
  if ((m = t.match(/^(.*?)_哔哩哔哩_bilibili$/))) return { plat: 'bili', title: m[1].trim() };
  if (/哔哩哔哩|bilibili/i.test(t) || /bilibili\.com/i.test(u)) return { plat: 'bili', title: t.replace(/_?哔哩哔哩.*$/i, '').trim() };
  t = t.replace(/^\(\d+\)\s*/, '');
  if ((m = t.match(/^(.*) - YouTube$/))) return { plat: 'yt', title: m[1].trim() };
  if (/^YouTube$/.test(t) || /youtube\.com|youtu\.be/i.test(u)) return { plat: 'yt', title: t.replace(/\s*-\s*YouTube$/i, '').trim() };
  if ((m = t.match(/^(.*) - 小红书(?:\s*-.*)?$/)) && !/生活(兴趣)?社区|你的生活指南/.test(m[1])) return { plat: 'xhs', title: m[1].trim() };
  if (/小红书/.test(t) || /xiaohongshu\.com/i.test(u)) return { plat: 'xhs', title: '' };
  if (/抖音/.test(t) || /douyin\.com/i.test(u)) return { plat: 'douyin', title: '' };
  if (/TikTok/i.test(t) || /tiktok\.com/i.test(u)) return { plat: 'tiktok', title: '' };
  if (/Instagram/i.test(t) || /instagram\.com/i.test(u)) return { plat: 'ins', title: '' };
  return null;
}
const pkgPlat = pkg => Object.keys(PLAT).find(k => PLAT[k].pkgs.includes(pkg)) || null;

function hostOf(url) {
  try {
    if (!url || !/^https?:\/\//i.test(url)) return '';
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch (e) { return ''; }
}
// 浏览器里别的网页：优先用真实域名（chrome · github.com），无 URL 时回退标题站点名
function pcLabel(fg) {
  const p = String(fg.p || '');
  if (!BROWSERS.test(p)) return p || '?';
  const host = hostOf(fg.u);
  const t = String(fg.t || '').replace(BROWSER_SUFFIX, '').trim();
  if (host) return p + ' · ' + host.slice(0, 32);
  const parts = t.split(/\s+[-—|·]\s+/).filter(Boolean);
  const site = parts.length > 1 ? parts[parts.length - 1] : t;
  return p + ' · ' + (site.slice(0, 30) || '新标签页');
}

const APP_NAMES = {
  'tv.danmaku.bili': 'B站', 'tv.danmaku.bilibilihd': 'B站 HD', 'com.xingin.xhs': '小红书', 'com.ss.android.ugc.aweme': '抖音', 'com.smile.gifmaker': '快手',
  'com.sina.weibo': '微博', 'com.zhihu.android': '知乎', 'com.tencent.mobileqq': 'QQ', 'com.taobao.taobao': '淘宝', 'com.jingdong.app.mall': '京东',
  'com.xunmeng.pinduoduo': '拼多多', 'com.netease.cloudmusic': '网易云音乐', 'com.tencent.qqmusic': 'QQ音乐', 'com.tencent.qqlive': '腾讯视频', 'com.qiyi.video': '爱奇艺',
  'com.youku.phone': '优酷', 'com.duolingo': '多邻国', 'com.ichi2.anki': 'AnkiDroid', 'com.google.android.youtube': 'YouTube', 'com.instagram.android': 'Instagram',
  'com.zhiliaoapp.musically': 'TikTok', 'org.telegram.messenger': 'Telegram', 'com.whatsapp': 'WhatsApp', 'com.discord': 'Discord', 'com.google.android.gm': 'Gmail',
  'com.ss.android.lark': '飞书', 'com.alibaba.android.rimet': '钉钉', 'com.notion.id': 'Notion', 'md.obsidian': 'Obsidian', 'com.termux': 'Termux',
  'com.coloros.alarmclock': '时钟', 'io.legato.kazusa': '阅读', 'com.github.wgh136.venera': 'Venera 漫画', 'com.github.metacubex.clash.meta': 'Clash',
  'com.anthropic.claude': 'Claude', 'com.openai.chatgpt': 'ChatGPT', 'com.deepseek.chat': 'DeepSeek', 'com.miHoYo.Yuanshen': '原神', 'com.tencent.tmgp.sgame': '王者荣耀',
  'com.starry.link': '群星链接', 'com.dragon.read': '番茄小说', 'com.phoenix.read': '番茄阅读', 'com.phoenix.read.oversea.gp': '番茄阅读(国际)',
  'com.android.settings': '设置', 'com.oplus.camera': '相机', 'com.heytap.browser': '浏览器', 'com.eusoft.eudic': '欧路词典', 'com.tencent.mm': '微信',
  'com.starry.music': '群星音乐', 'com.starry.lookup': '群星取词', 'com.android.chrome': 'Chrome', 'org.mozilla.firefox': 'Firefox',
  'com.coloros.gallery3d': '相册', 'com.oneplus.launcher': '桌面', 'com.android.launcher': '桌面',
  'mark.via': 'Via 浏览器', 'mark.via.gp': 'Via 浏览器', 'com.google.android.googlequicksearchbox': 'Google 搜索', 'com.heytap.quicksearchbox': '系统搜索',
  'com.sankuai.meituan': '美团', 'com.dianping.v1': '大众点评', 'com.alibaba.wireless': '1688', 'com.eg.android.AlipayGphone': '支付宝',
  'com.commbank.netbank': 'CommBank', 'com.ct.client': '中国电信', 'com.greenpoint.android.mc10086.activity': '中国移动', 'com.shark.kty': '鲨鱼记账',
  'com.baidu.tieba': '百度贴吧', 'org.thunderdog.challegram': 'Telegram X', 'com.tencent.tim': 'TIM', 'com.android.mms': '短信',
  'com.android.phone': '电话', 'com.android.incallui': '通话', 'com.android.contacts': '联系人', 'com.skypicker.main': 'Kiwi 机票',
  'com.autonavi.minimap': '高德地图', 'com.android.vending': 'Play 商店', 'com.heytap.market': '软件商店', 'com.google.android.gms': 'Google 服务',
  'com.coloros.soundrecorder': '录音', 'com.coloros.ocrscanner': '扫一扫', 'com.oplus.securitypermission': '权限管理',
  'com.oplus.wirelesssettings': '无线设置', 'com.oplus.notificationmanager': '通知管理', 'com.heytap.yoli': 'OPPO 视频',
  'me.weishu.kernelsu': 'KernelSU', 'bin.mt.plus.canary': 'MT 管理器', 'com.maxmpz.audioplayer': 'Poweramp', 'com.android.shell': 'ADB Shell' };
function appName(pkg) { if (APP_NAMES[pkg]) return APP_NAMES[pkg]; const p = pkgPlat(pkg); return p ? PLAT[p].name : String(pkg || '?'); }

module.exports = { PLAT, DEFAULT_RULES, subjectRules, classify, pcVideo, pkgPlat, pcLabel, appName, rank };
