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
    case 'adb_shell': return text(String(await hub.action('adb', 'shell', { device: a.device, cmd: a.cmd })) || '(没有输出)');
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
  const got = String(req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  if (!keyOk(got)) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }); return res.end('need key'); }
  if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
  let body = '';
  req.on('data', c => { body += c; if (body.length > 4e6) req.destroy(); });
  req.on('end', async () => {
    let m; try { m = JSON.parse(body); } catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })); }
    const out = Array.isArray(m) ? (await Promise.all(m.map(x => handle(hub, x)))).filter(Boolean) : await handle(hub, m);
    if (!out || (Array.isArray(out) && !out.length)) { res.writeHead(202); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(out));
  });
}

module.exports = { handle, route, TOOLS };
