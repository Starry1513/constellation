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

const DEFAULT_RULES = [
  { name: ['学习'], regex: '', cat: 'study' },
  { name: ['学习', '编程'], keys: ['app', 'title'], regex: 'GitHub|Stack Overflow|GitLab|Visual Studio Code|^Code$|Cursor|Android Studio|IntelliJ|PyCharm|WindowsTerminal|PowerShell|^cmd$|Termux|LeetCode|力扣|牛客', cat: 'study' },
  { name: ['学习', '文档'], keys: ['app', 'title'], regex: 'Notion|Obsidian|WINWORD|^Word$|EXCEL|PowerPoint|POWERPNT|Acrobat|Overleaf|Google Docs|OneNote|Zotero|WPS|Typora', cat: 'study' },
  { name: ['学习', 'AI'], keys: ['app', 'title'], regex: 'Claude|ChatGPT|DeepSeek|Gemini|Kimi', cat: 'study' },
  { name: ['学习', '英语工具'], regex: 'eudic|欧路|Anki|Duolingo|多邻国|starry\\.lookup|群星取词|有道|扇贝|不背单词|墨墨', cat: 'study' },
  { name: ['摸鱼'], regex: '', cat: 'slack' },
  { name: ['摸鱼', '视频'], regex: '哔哩哔哩|bilibili|danmaku|YouTube|抖音|aweme|快手|gifmaker|爱奇艺|qiyi|腾讯视频|qqlive|优酷|youku|Netflix|芒果TV|西瓜视频|Twitch|斗鱼|虎牙', cat: 'slack' },
  { name: ['摸鱼', '社交媒体'], regex: '小红书|xingin|微博|weibo|知乎|zhihu|Instagram|TikTok|musically|Twitter|reddit|Facebook|豆瓣|贴吧', cat: 'slack' },
  { name: ['摸鱼', '游戏'], regex: 'Steam|原神|Genshin|yuanshen|王者荣耀|sgame|League|英雄联盟|Minecraft|崩坏|星穹铁道|和平精英|mihoyo|tencent\\.tmgp', cat: 'slack' },
  { name: ['摸鱼', '漫画小说'], regex: 'venera|漫画|comic|manga|legato|kazusa|起点|番茄小说|七猫|Venera', cat: 'slack' },
  { name: ['摸鱼', '购物'], regex: '淘宝|taobao|天猫|tmall|京东|jingdong|拼多多|pinduoduo|闲鱼|idlefish', cat: 'slack' },
  { name: ['沟通'], regex: '', cat: 'neutral' },
  { name: ['沟通', '聊天'], regex: 'WeChat|微信|tencent\\.mm|^QQ$|mobileqq|Telegram|WhatsApp|Discord|Slack|Signal|Messenger|飞书|Lark|钉钉', cat: 'neutral' },
  { name: ['沟通', '邮件'], regex: 'Gmail|Outlook|Thunderbird|邮箱', cat: 'neutral' },
  { name: ['其他', '音乐'], regex: 'Spotify|网易云|cloudmusic|QQ音乐|qqmusic|starry\\.music|群星音乐|酷狗', cat: 'neutral' }
];

const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// 科目 → 规则（关键词和程序名都算），排在最前、优先级最高
function subjectRules(subjects) {
  return subjects.filter(s => !s.hidden).map(s => {
    // 关键词：标题里出现就算；程序名 / 包名：只认整个程序名或包名里的一段（不拿去匹配标题，免得网页标题里带 Claude 就算）
    const kw = (s.keywords || []).map(x => String(x).trim()).filter(x => x.length >= 2).map(esc);
    const ap = (s.apps || []).map(x => String(x).trim()).filter(Boolean).map(x => '(?:^|\\.)' + esc(x) + '(?:\\.|$)');
    // 和 ActivityWatch 的 select_keys 一样：关键词只看窗口标题，程序名 / 包名规则只看 App 名和包名
    return [kw.length ? { name: ['学习', s.name], regex: kw.join('|'), keys: ['title'], cat: 'study', sid: s.id, priority: 100 } : null,
            ap.length ? { name: ['学习', s.name], regex: ap.join('|'), keys: ['app', 'pkg'], cat: 'study', sid: s.id, priority: 100 } : null];
  }).flat().filter(Boolean);
}

const rank = r => Number.isInteger(r.priority) ? r.priority : r.name.length * 10;
const reCache = new Map();
function re(r) {
  const k = r.regex + '/' + (r.case ? '' : 'i');
  if (!reCache.has(k)) { try { reCache.set(k, new RegExp(r.regex, (r.case ? '' : 'i') + 'm')); } catch (e) { reCache.set(k, null); } }
  return reCache.get(k);
}
// 和 ActivityWatch 的 matchString 一样：所有命中的规则里取 rank 最高的。fields = { app, title, pkg }
function classify(fields, rules) {
  const all = ['app', 'title', 'pkg'].map(k => fields[k]).filter(Boolean).join('\n');
  let best = null;
  for (const r of rules) {
    if (!r.regex) continue;
    const x = re(r); if (!x) continue;
    const str = r.keys ? r.keys.map(k => fields[k]).filter(Boolean).join('\n') : all;
    if (!str || !x.test(str)) continue;
    if (!best || rank(r) > rank(best)) best = r;
  }
  return best ? { cls: best.name.join(' > '), cat: best.cat || 'neutral', sid: best.sid || null } : { cls: '未分类', cat: 'neutral', sid: null };
}

// 电脑窗口标题 → 视频平台（浏览器里的 B站 / YouTube / 小红书…）
function pcVideo(fg) {
  if (!fg || !BROWSERS.test(String(fg.p || ''))) return null;
  let t = String(fg.t || '').replace(BROWSER_SUFFIX, '').trim();
  let m;
  if ((m = t.match(/^(.*?)_哔哩哔哩_bilibili$/))) return { plat: 'bili', title: m[1].trim() };
  if (/哔哩哔哩|bilibili/i.test(t)) return { plat: 'bili', title: '' };
  t = t.replace(/^\(\d+\)\s*/, '');
  if ((m = t.match(/^(.*) - YouTube$/))) return { plat: 'yt', title: m[1].trim() };
  if (/^YouTube$/.test(t)) return { plat: 'yt', title: '' };
  if ((m = t.match(/^(.*) - 小红书(?:\s*-.*)?$/)) && !/生活(兴趣)?社区|你的生活指南/.test(m[1])) return { plat: 'xhs', title: m[1].trim() };
  if (/小红书/.test(t)) return { plat: 'xhs', title: '' };
  if (/抖音/.test(t)) return { plat: 'douyin', title: '' };
  if (/TikTok/i.test(t)) return { plat: 'tiktok', title: '' };
  if (/Instagram/i.test(t)) return { plat: 'ins', title: '' };
  return null;
}
const pkgPlat = pkg => Object.keys(PLAT).find(k => PLAT[k].pkgs.includes(pkg)) || null;

// 浏览器里别的网页：标签名用网站名（标题最后一段），比「chrome 3 小时」有用
function pcLabel(fg) {
  const p = String(fg.p || '');
  if (!BROWSERS.test(p)) return p || '?';
  const t = String(fg.t || '').replace(BROWSER_SUFFIX, '').trim();
  const parts = t.split(/\s+[-—|·]\s+/).filter(Boolean);
  const site = parts.length > 1 ? parts[parts.length - 1] : t;
  return p + ' · ' + (site.slice(0, 30) || '空白页');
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
  'com.starry.link': '群星链接', 'com.dragon.read': '番茄小说', 'com.android.settings': '设置', 'com.oplus.camera': '相机', 'com.heytap.browser': '浏览器', 'com.eusoft.eudic': '欧路词典', 'com.tencent.mm': '微信', 'com.starry.music': '群星音乐', 'com.starry.lookup': '群星取词', 'com.android.chrome': 'Chrome', 'org.mozilla.firefox': 'Firefox', 'com.coloros.gallery3d': '相册', 'com.oneplus.launcher': '桌面', 'com.android.launcher': '桌面' };
function appName(pkg) { if (APP_NAMES[pkg]) return APP_NAMES[pkg]; const p = pkgPlat(pkg); return p ? PLAT[p].name : String(pkg || '?'); }

module.exports = { PLAT, DEFAULT_RULES, subjectRules, classify, pcVideo, pkgPlat, pcLabel, appName, rank };
