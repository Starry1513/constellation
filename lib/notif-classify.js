// 手机通知智能分类器：区分 验证码 (otp) / 私信聊天 (dm) / 普通与推广通知 (other)
// 支持微信、QQ、企业微信、钉钉、飞书、Telegram、WhatsApp、短信，以及小红书/抖音/B站/微博/知乎等社交 App 的私信与杂讯分辨。

const DIRECT_IM_PKGS = new Set([
  'com.tencent.mm',                // 微信
  'com.tencent.mobileqq',          // QQ
  'com.tencent.tim',               // TIM
  'com.tencent.wework',            // 企业微信
  'com.alibaba.android.rimet',     // 钉钉
  'com.ss.android.lark',           // 飞书
  'org.telegram.messenger',        // Telegram
  'org.telegram.messenger.web',
  'com.whatsapp',                  // WhatsApp
  'com.discord',                   // Discord
  'jp.naver.line.android',         // LINE
  'com.facebook.orca'              // Messenger
]);

const SOCIAL_PKGS = new Set([
  'com.xingin.xhs',                // 小红书
  'com.ss.android.ugc.aweme',      // 抖音
  'com.ss.android.ugc.aweme.lite', // 抖音极速版
  'tv.danmaku.bili',               // 哔哩哔哩
  'com.sina.weibo',                // 微博
  'com.zhihu.android',             // 知乎
  'com.smile.gifmaker',            // 快手
  'com.instagram.android',         // Instagram
  'com.twitter.android'            // X / Twitter
]);

const SMS_PKGS = new Set([
  'com.android.mms',
  'com.oplus.mms',
  'com.coloros.mms',
  'com.google.android.apps.messaging',
  'com.samsung.android.messaging',
  'com.miui.mms',
  'com.huawei.message'
]);

const DIRECT_IM_APPS = /^(微信|WeChat|QQ|TIM|企业微信|钉钉|飞书|Telegram|WhatsApp|Discord|LINE)$/i;
const SOCIAL_APPS = /^(小红书|抖音|抖音极速版|哔哩哔哩|bilibili|微博|知乎|快手|Instagram|X)$/i;
const SMS_APPS = /^(信息|短信|Messages|Messaging)$/i;

// 明显的推广/点赞/直播/系统推送特征（用于过滤小红书/抖音/微信服务号等非私信通知）
const NOISE_RE = /(赞了你|点赞了|收藏了你|关注了你|新粉丝|开播了|正在直播|直播间|热搜|热点|推荐给你|猜你喜欢|为你推荐|限时优惠|满减|领红包|领券|签到|福利|抽奖|活动开始|精选内容|更新了作品|发布了新|新动态|广告|推广|营销|系统通知|账号安全提示|版本更新|发现新版本)/i;

// 社交 App 里的私信/强互动特征
const DM_HINT_RE = /(私信|发来一条|给你发了|发来消息|发来图片|发来语音|发来视频|发来表情|请求添加你|回复了你的|评论了你|@了你|提到了你|聊天消息|sent you a message|direct message|\bDM\b)/i;

// 验证码关键词（中英文）
const OTP_KW_RE = /(验证码|校验码|动态码|动态密码|动态口令|短信口令|登录码|安全码|确认码|短信码|口令码|取件码|验证代码|安全验证|登录验证|verification\s*code|security\s*code|login\s*code|sign[- ]?in\s*code|auth(?:entication)?\s*code|confirmation\s*code|2fa\s*code|passcode|one[- ]time\s*(?:password|code)|\bOTP\b)/i;

/**
 * 从通知标题与正文中提取 4~8 位数字验证码（避免误抓手机号、金额、日期、订单号）
 */
function extractOtp(title, text) {
  const full = `${title || ''} ${text || ''}`.replace(/\s+/g, ' ').trim();
  if (!full || !OTP_KW_RE.test(full)) return null;

  // 1) 优先匹配紧跟在验证码关键词之后的 4~8 位纯数字（允许少量标点/冒号/空格/“为/是”）
  const afterKw = full.match(/(?:验证码|校验码|动态码|动态密码|动态口令|短信口令|登录码|安全码|确认码|短信码|口令码|取件码|验证代码|verification\s*code|security\s*code|login\s*code|sign[- ]?in\s*code|auth(?:entication)?\s*code|confirmation\s*code|2fa\s*code|passcode|\bOTP\b)[^0-9A-Za-z]{0,10}(?:为|是|is|:|：)?[^0-9]{0,4}(\d{4,8})(?!\d)/i);
  if (afterKw) return afterKw[1];

  // 2) 匹配出现在验证码关键词之前的 4~8 位数字（如 "849206 是你的验证码"）
  const beforeKw = full.match(/(?<!\d)(\d{4,8})[^0-9]{0,12}(?:是您的|是你的|为您的|为你的|is your)?[^0-9]{0,6}(?:验证码|校验码|动态码|动态口令|登录码|验证代码|安全验证|登录验证|verification\s*code|security\s*code|auth(?:entication)?\s*code|confirmation\s*code|\bOTP\b)/i);
  if (beforeKw) return beforeKw[1];

  // 3) 兜底：全文里独立出现的 4~6 位数字（排除 11 位手机号、年份 202x、带元/¥/$ 金额）
  const cleaned = full
    .replace(/(?:￥|¥|\$|人民币|金额)\s*\d+(?:\.\d+)?/g, ' ')
    .replace(/\b20\d{2}[-/年]\d{1,2}[-/月]\d{1,2}/g, ' ')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, ' ');
  const m = cleaned.match(/(?<!\d)(\d{4,6})(?!\d)/);
  return m ? m[1] : null;
}

/**
 * 对单条手机通知分类：
 * @returns {{ kind: 'otp' | 'dm' | 'other', otp: string | null, reason: string }}
 */
function classifyNotification({ pkg = '', app = '', title = '', text = '', rid = null, category = '' } = {}) {
  const p = String(pkg || '').trim();
  const a = String(app || '').trim();
  const t = String(title || '').trim();
  const x = String(text || '').trim();
  const full = `${t} ${x}`.trim();
  const hasReply = !!rid;

  // 1. 优先识别验证码（短信或任意 App 发来的验证码都最高优先级提取）
  const otp = extractOtp(t, x);
  if (otp) {
    return { kind: 'otp', otp, reason: '验证码自动识别' };
  }

  // 2. 明确带 Android RemoteInput 回复框的通知
  if (hasReply) {
    if (NOISE_RE.test(full) && !DM_HINT_RE.test(full)) {
      return { kind: 'other', otp: null, reason: '营销/互动推送' };
    }
    return { kind: 'dm', otp: null, reason: '可快捷回复私信' };
  }

  // 3. Android 原生声明为 CATEGORY_MESSAGE 的消息通知
  if (String(category || '').toLowerCase() === 'msg') {
    if (!NOISE_RE.test(full) || DM_HINT_RE.test(full)) {
      return { kind: 'dm', otp: null, reason: '系统消息类别' };
    }
  }

  // 4. 社交内容 App（小红书、抖音、B站、微博、知乎等）：严格区分「私信」与「点赞/直播/推荐推送」
  if (SOCIAL_PKGS.has(p) || SOCIAL_APPS.test(a)) {
    if (DM_HINT_RE.test(full)) {
      return { kind: 'dm', otp: null, reason: (a || '社交') + '私信' };
    }
    if (NOISE_RE.test(full)) {
      return { kind: 'other', otp: null, reason: '社交推送/互动' };
    }
    // 社交 App 标题不是自己 App 名且正文像对话（不含明显营销词）时，保守归为 other，避免误报推广
    return { kind: 'other', otp: null, reason: '社交普通通知' };
  }

  // 5. 纯即时通讯 App（微信、QQ、飞书、钉钉、Telegram 等）
  if (DIRECT_IM_PKGS.has(p) || DIRECT_IM_APPS.test(a)) {
    if (NOISE_RE.test(full) && !DM_HINT_RE.test(full)) {
      return { kind: 'other', otp: null, reason: '服务号/系统推送' };
    }
    // 微信/QQ 常驻提示如“正在运行”或“已登录”
    if (/^(微信|QQ|Telegram)?\s*(已登录|正在运行|桌面端已登录|Windows.*已登录|Mac.*已登录)/.test(full)) {
      return { kind: 'other', otp: null, reason: '登录状态提示' };
    }
    return { kind: 'dm', otp: null, reason: (a || '即时通讯') + '消息' };
  }

  // 6. 短信 App（非验证码的普通短信）
  if (SMS_PKGS.has(p) || SMS_APPS.test(a)) {
    if (NOISE_RE.test(full)) return { kind: 'other', otp: null, reason: '营销短信' };
    return { kind: 'dm', otp: null, reason: '短信消息' };
  }

  // 7. 其他普通通知
  return { kind: 'other', otp: null, reason: '普通通知' };
}

module.exports = { classifyNotification, extractOtp };
