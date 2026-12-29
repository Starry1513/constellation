// 群星的 MCP 服务器：让 Claude Desktop / Claude Code 等 AI 直接用群星（看设备、跑 adb、截屏、调群星任意动作）
// 协议：MCP Streamable HTTP（POST /mcp，一次请求一个 JSON-RPC），口令 = config.json 里 beacon.secret（Authorization: Bearer）
// 不支持 HTTP 的客户端用 lib/mcp-stdio.js 转一下
const VERSION = '2025-06-18';

const TOOLS = [
  { name: 'devices', description: '列出群星里的所有设备，以及每台的在线情况（adb / 星链 / Tailscale）、电量、前台应用', inputSchema: { type: 'object', properties: {} } },
  { name: 'device_state', description: '读一台设备在群星里的完整状态（各适配器采到的全部字段）', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' } }, required: ['target'] } },
  { name: 'adb_shell', description: '在一台安卓设备上跑一条 adb shell 命令（30 秒超时），返回输出', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, cmd: { type: 'string' } }, required: ['target', 'cmd'] } },
  { name: 'screenshot', description: '截一张安卓设备当前屏幕（优先星链控制，读不到控件的界面再用它）', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target'] } },
  { name: 'screen_read', description: '星枢：读设备当前屏幕上的控件（文字、能不能点、中心坐标），比截图省得多。先用它看屏幕，再用 tap 按文字点', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, all: { type: 'boolean', description: '连没文字的控件也列出来' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target'] } },
  { name: 'tap', description: '星枢：点一下。给 text（按屏幕上的文字找，包含即可）或 id 或 desc；找不到控件时给 x,y 坐标。long=true 长按', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, text: { type: 'string' }, id: { type: 'string' }, desc: { type: 'string' }, index: { type: 'number', description: '有多个匹配时点第几个（从 0 起）' }, x: { type: 'number' }, y: { type: 'number' }, long: { type: 'boolean' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target'] } },
  { name: 'type_text', description: '星枢：往输入框里写字（默认当前聚焦的输入框；也可用 text/id 指定输入框）。enter=true 写完按回车/发送', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, value: { type: 'string' }, text: { type: 'string' }, id: { type: 'string' }, append: { type: 'boolean' }, enter: { type: 'boolean' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target', 'value'] } },
  { name: 'press_key', description: '星枢：系统按键 back / home / recents / notifications / quick / power / lock', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, key: { type: 'string', enum: ['back', 'home', 'recents', 'notifications', 'quick', 'power', 'lock'] } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target', 'key'] } },
  { name: 'swipe', description: '星枢：从 (x1,y1) 滑到 (x2,y2)，ms 毫秒', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, x1: { type: 'number' }, y1: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' }, ms: { type: 'number' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target', 'x1', 'y1', 'x2', 'y2'] } },
  { name: 'open_app', description: '星枢：按包名打开 App（比如 tv.danmaku.bili）', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, pkg: { type: 'string' } , bg: { type: 'boolean', description: '在后台屏上操作（手机上看不见的屏幕，不打扰用户；open_app 加 bg 会自动开后台屏）' }}, required: ['target', 'pkg'] } },
  { name: 'background_screen', description: '后台屏管理：start 开一块手机上看不见的屏幕（之后各工具加 bg=true 就在上面操作，不打扰用户）；to_main 把后台屏上的 App 挪到用户屏幕（付款、验证码要用户自己来时）；stop 关掉', inputSchema: { type: 'object', properties: { target: { type: 'string', description: '设备 id，见 devices（如 pad、x9）。旧参数名 device 也认' }, action: { type: 'string', enum: ['start', 'to_main', 'stop'] } }, required: ['target', 'action'] } },
  { name: 'notifications', description: '电脑上收到的手机通知（经星链同步）', inputSchema: { type: 'object', properties: {} } },
  { name: 'study_stats', description: '群星学习的统计：某天（range=day）或某周（range=week）各科目学习时长、摸鱼时长、每台设备干了什么', inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD，默认今天' }, range: { type: 'string', enum: ['day', 'week'] } } } },
  { name: 'list_actions', description: '列出群星各适配器能做的动作（给 hub_action 用）', inputSchema: { type: 'object', properties: { adapter: { type: 'string', description: '只看这一个适配器' } } } },
  { name: 'hub_action', description: '调用群星的任意动作，等于面板上点按钮。例：adapter=starlink action=ring args={device:"x9"}；adapter=study action=start args={sid:"en"}', inputSchema: { type: 'object', properties: { adapter: { type: 'string' }, action: { type: 'string' }, args: { type: 'object' } }, required: ['adapter', 'action'] } },
  { name: 'media_reach_search', description: '通过本机 Agent Reach（沙箱外共享浏览器）检索或读取平台内容（v2ex/github/youtube/bilibili/xiaohongshu/twitter/reddit/boss/linkedin/xueqiu/web），自动记录 risk_events.jsonl', inputSchema: { type: 'object', properties: { channel: { type: 'string', description: '渠道名，如 xiaohongshu / bilibili / twitter / v2ex / github / youtube / web' }, action: { type: 'string', description: '动作，默认 search（也支持 read / hot / node）' }, query: { type: 'string', description: '搜索关键词或链接' }, limit: { type: 'number', description: '返回条数，默认 10' } }, required: ['channel'] } },
  { name: 'media_crawl', description: '在本机沙箱外唤醒 9225 共享浏览器并运行 MediaCrawler 抓取（默认注入 NO_PROXY、默认 --get_comment false；当 get_comment=true 或 async=true 时自动走异步模式秒回 jobId 防超时，再用 media_crawl_status 取结果）', inputSchema: { type: 'object', properties: { platform: { type: 'string', enum: ['xhs', 'dy', 'ks', 'bili', 'wb', 'tieba', 'zhihu', 'xiaohongshu', 'douyin', 'kuaishou', 'bilibili', 'weibo'], description: '平台代码或名称' }, keywords: { type: 'string', description: '搜索关键词，多个用英文逗号分隔' }, type: { type: 'string', enum: ['search', 'detail', 'creator'], description: '默认 search' }, get_comment: { type: 'boolean', description: '是否抓评论，默认 false（为 true 时自动启用异步模式防超时）' }, async: { type: 'boolean', description: '是否异步后台执行并立即返回 jobId（默认：get_comment=true 时为 true，否则 false）' }, save_data_path: { type: 'string', description: '可选：自定义 JSONL 保存目录' } }, required: ['platform', 'keywords'] } },
  { name: 'media_crawl_status', description: '查询 media_crawl 异步任务的进度与抓取结果（完成后直接返回帖子 contents 与评论 comments 列表，支持跨公网读取）', inputSchema: { type: 'object', properties: { job_id: { type: 'string', description: 'media_crawl 返回的 jobId；不传则列出最近 10 个任务' }, read_rows: { type: 'number', description: '完成后最多返回多少条笔记与评论，默认 30，最大 100' } } } },
  { name: 'media_last30days', description: '通过本机 last30days-skill 跨平台检索近 N 天真实讨论与热点（支持 reddit/hackernews/github/polymarket/youtube/x/tiktok/instagram/threads/v2ex/juejin/bilibili/zhihu/weibo/douyin 等，自动遵守群星媒体开关并记录 risk_events.jsonl）', inputSchema: { type: 'object', properties: { topic: { type: 'string', description: '调研主题或搜索词' }, sources: { type: 'string', description: '可选：指定数据源，逗号分隔，如 reddit,hackernews,github 或 v2ex,bilibili；不传则自动选源' }, days: { type: 'number', description: '回溯天数，默认 30（1-90）' }, mode: { type: 'string', enum: ['quick', 'deep'], description: 'quick（快速，默认）或 deep（深度）' }, max_results: { type: 'number', description: '最大返回条数，默认 20' } }, required: ['topic'] } },
  { name: 'media_last30days_diagnose', description: '检查本机 last30days-skill 的可用数据源、已配置 API Key 与缺失依赖（yt-dlp / ScrapeCreators 等）', inputSchema: { type: 'object', properties: {} } },
  { name: 'voice_list', description: '列出群星录音转写目录：查看全部分类目录、标签统计与录音列表（标题、分类、标签、时长、来源设备、转写状态、本地文件夹路径、摘要），支持按分类/标签/状态/关键词筛选', inputSchema: { type: 'object', properties: { category: { type: 'string', description: '按分类目录筛选，如 面试复盘 / 收件箱 / 课程学习' }, tag: { type: 'string', description: '按标签筛选（不带 #）' }, query: { type: 'string', description: '搜索关键词（匹配标题、标签、备注、摘要与转写全文）' }, status: { type: 'string', enum: ['done', 'running', 'queued', 'error', 'cancelled', 'active'], description: '按转写状态筛选' }, limit: { type: 'number', description: '最多返回条数，默认 30' } } } },
  { name: 'voice_read', description: '读取指定群星录音的元数据、星标重点及转写逐字稿（支持纯文本、带时间戳分段、完整 Markdown 或 SRT 字幕；长录音支持 offset/limit 分页）', inputSchema: { type: 'object', properties: { id: { type: 'string', description: '录音记录 id（由 voice_list 或 voice_search 获取）' }, format: { type: 'string', enum: ['text', 'segments', 'markdown', 'srt'], description: '返回格式，默认 text（带时间戳逐字稿）' }, offset: { type: 'number', description: '分段起始偏移（默认 0）' }, limit: { type: 'number', description: '分段返回条数（默认 200，最大 1000）' } }, required: ['id'] } },
  { name: 'voice_search', description: '跨全部已转写的群星录音全文检索关键词，返回命中的录音目录信息及带时间戳的对话片段', inputSchema: { type: 'object', properties: { query: { type: 'string', description: '要检索的关键词或短语' }, category: { type: 'string', description: '可选：限定分类目录' }, tag: { type: 'string', description: '可选：限定标签' }, limit: { type: 'number', description: '最多返回录音条数，默认 20' } }, required: ['query'] } },
  { name: 'voice_update', description: '更新某条群星录音的目录标记（标题、分类目录、标签、备注、一句话摘要），自动同步移动磁盘文件夹并重建目录.md', inputSchema: { type: 'object', properties: { id: { type: 'string', description: '录音记录 id' }, title: { type: 'string', description: '新标题' }, category: { type: 'string', description: '目标分类目录（不存在会自动创建）' }, tags: { type: 'array', items: { type: 'string' }, description: '标签数组（替换现有标签）' }, note: { type: 'string', description: '备注内容' }, summary: { type: 'string', description: '一句话摘要' } }, required: ['id'] } },
];

const text = v => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) }] });

async function call(hub, name, a) {
  a = a || {};
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e) { a = {}; } }
  // 设备参数：新名 target；旧名 device / dev 继续兼容（有的 MCP 桥会吞掉顶层的 device）
  a.device = a.target ?? a.device ?? a.dev;
  const st = hub.state || { devices: {}, adapters: {} };
  switch (name) {
    case 'devices':
      return text(Object.values(st.devices).map(d => {
        const o = { id: d.id, name: d.name, type: d.type };
        for (const k of ['adb', 'starlink', 'tailscale', 'device']) if (d[k] && typeof d[k] === 'object') {
          const s = d[k]; o[k] = {};
          for (const f of ['online', 'connected', 'reachable', 'battery', 'charging', 'top', 'fg', 'app', 'screen', 'ip', 'via']) if (s[f] != null) o[k][f] = s[f];
        }
        return o;
      }));
    case 'device_state': {
      const d = st.devices[a.device]; if (!d) throw new Error('没有设备 ' + a.device + '，可用：' + Object.keys(st.devices).join(', '));
      return text(d);
    }
    case 'adb_shell':
      return text(String(await hub.action('adb', 'shell', { device: a.device, cmd: a.cmd })) || '(没有输出)');
    case 'screenshot': {
      if (hub.adapter('ctl')) {
        const r = await hub.action('ctl', 'shot', { device: a.device, width: 900, bg: !!a.bg });
        if (r.result && r.result.png) return { content: [{ type: 'image', data: r.result.png, mimeType: 'image/png' }] };
        return { content: [{ type: 'image', data: r.result, mimeType: 'image/jpeg' }] };
      }
      const b64 = await hub.action('adb', 'screencap', { device: a.device });
      return { content: [{ type: 'image', data: b64, mimeType: 'image/png' }] };
    }
    case 'screen_read': {
      const r = await hub.action('ctl', 'ui', { device: a.device, all: !!a.all, bg: !!a.bg });
      return text(require('../adapters/link/ctl').uiText(r.result) + '\n（经' + ({ starlink: '星链', adb: '无线 ADB' }[r.via] || r.via) + '）');
    }
    case 'tap': case 'type_text': case 'press_key': case 'swipe': case 'open_app': {
      const op = { tap: 'tap', type_text: 'input', press_key: 'key', swipe: 'swipe', open_app: 'open' }[name];
      const r = await hub.action('ctl', op, a);
      return text(String(r.result) + '（经' + ({ starlink: '星链', adb: '无线 ADB', 'adb-raw': 'adb 命令' }[r.via] || r.via) + '）');
    }
    case 'background_screen': {
      const r = await hub.action('ctl', { start: 'bgStart', to_main: 'bgToMain', stop: 'bgStop' }[a.action], { device: a.device });
      return text(r.result);
    }
    case 'notifications': { const n = (st.adapters.starlink || {}).note || {}; return text(n.notifs || []); }
    case 'study_stats': {
      const r = await hub.action('study', 'stats', { date: a.date, range: a.range || 'day' });
      return text(r);
    }
    case 'list_actions': {
      const out = {};
      for (const ad of hub.adapters) if (!a.adapter || ad.id === a.adapter) { try { out[ad.id] = Object.keys(ad.actions()); } catch (e) {} }
      return text(out);
    }
    case 'hub_action': { const r = await hub.action(a.adapter, a.action, a.args || {}); return text(r == null ? '完成' : r); }
    case 'media_reach_search': { const r = await hub.action('media', 'reachSearch', a); return text(r); }
    case 'media_crawl': { const r = await hub.action('media', 'crawl', a); return text(r); }
    case 'media_crawl_status': { const r = await hub.action('media', 'crawlStatus', a); return text(r); }
    case 'media_last30days': { const r = await hub.action('media', 'last30days', a); return text(r); }
    case 'media_last30days_diagnose': { const r = await hub.action('media', 'last30daysDiagnose', a); return text(r); }
    case 'voice_list': { const r = await hub.action('voice', 'list', { category: a.category, tag: a.tag, query: a.query, status: a.status, limit: a.limit || 30 }); return text(r); }
    case 'voice_read': { const r = await hub.action('voice', 'read', { id: a.id, format: a.format || 'text', offset: a.offset, limit: a.limit }); return text(r); }
    case 'voice_search': { const r = await hub.action('voice', 'search', { query: a.query, category: a.category, tag: a.tag, limit: a.limit || 20 }); return text(r); }
    case 'voice_update': { const r = await hub.action('voice', 'update', { id: a.id, title: a.title, category: a.category, tags: a.tags, note: a.note, summary: a.summary }); return text(r); }
  }
  throw new Error('没有这个工具：' + name);
}

// 处理一条 JSON-RPC；通知（没有 id）返回 null
async function handle(hub, m) {
  const ok = result => ({ jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id: m.id == null ? null : m.id, error: { code, message } });
  if (!m || m.jsonrpc !== '2.0' || typeof m.method !== 'string') return err(-32600, 'Invalid Request');
  if (m.id == null) return null;
  const p = m.params || {};
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: p.protocolVersion || VERSION, capabilities: { tools: {} },
        serverInfo: { name: 'starry-hub', title: '群星 · 星枢', version: '1.1.0' },
        instructions: '星枢 = 群星的设备操控：无线 ADB（发现、配对、自动重连、截屏、shell）+ 安卓原生 root 操控（手机上的无障碍服务读屏幕、按文字点、写字、手势；后台屏在用户看不见的虚拟屏上干活）+ 这个 MCP 接口，三条路（星链 / 无线 ADB / adb 命令）自动挑。群星是用户自己的设备中台：电脑、手机（X9）、平板等。先用 devices 看有哪些设备和 id，再操作。操作手机 / 平板时先 screen_read 读控件、tap 按文字点，读不到的界面（游戏、视频）再 screenshot。要在用户正在用手机时干活（测试 App、帮忙操作），先 background_screen start，再给各工具加 bg=true，不会抢用户的屏幕。adb_shell / hub_action 会真的改设备，删除或重置类操作先问用户。' });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: TOOLS });
    case 'tools/call':
      try { return ok(await call(hub, p.name, p.arguments)); }
      catch (e) { return ok({ content: [{ type: 'text', text: '出错：' + e.message }], isError: true }); }
    default: return err(-32601, 'Method not found: ' + m.method);
  }
}

// HTTP 入口：hub.js 里在 /mcp 调它
function route(hub, keyOk, req, res) {
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const got = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  if (!keyOk(got)) {
    const origin = require('./mcp-oauth').originOf(req);
    res.writeHead(401, Object.assign({ 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }, cors));
    return res.end('need key');
  }
  if (req.method !== 'POST') { res.writeHead(405, Object.assign({ Allow: 'POST, OPTIONS' }, cors)); return res.end(); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
  req.on('end', async () => {
    let m; try { m = JSON.parse(body); } catch (e) { res.writeHead(400, Object.assign({ 'Content-Type': 'application/json' }, cors)); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); }
    const out = Array.isArray(m) ? (await Promise.all(m.map(x => handle(hub, x)))).filter(Boolean) : await handle(hub, m);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202, cors); return res.end(); }
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, cors));
    res.end(JSON.stringify(out));
  });
}

module.exports = { handle, route, TOOLS };
