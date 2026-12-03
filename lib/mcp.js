// 群星的 MCP 服务器：让 Claude Desktop / Claude Code 等 AI 直接用群星（看设备、跑 adb、截屏、调群星任意动作）
// 协议：MCP Streamable HTTP（POST /mcp，一次请求一个 JSON-RPC），口令 = config.json 里 beacon.secret（Authorization: Bearer）
// 不支持 HTTP 的客户端用 lib/mcp-stdio.js 转一下
const VERSION = '2025-06-18';

const TOOLS = [
  { name: 'devices', description: '列出群星里的所有设备，以及每台的在线情况（adb / 星链 / Tailscale）、电量、前台应用', inputSchema: { type: 'object', properties: {} } },
  { name: 'device_state', description: '读一台设备在群星里的完整状态（各适配器采到的全部字段）', inputSchema: { type: 'object', properties: { device: { type: 'string', description: '设备 id，见 devices' } }, required: ['device'] } },
  { name: 'adb_shell', description: '在一台安卓设备上跑一条 adb shell 命令（30 秒超时），返回输出', inputSchema: { type: 'object', properties: { device: { type: 'string' }, cmd: { type: 'string' } }, required: ['device', 'cmd'] } },
  { name: 'screenshot', description: '截一张安卓设备当前屏幕（PNG）', inputSchema: { type: 'object', properties: { device: { type: 'string' } }, required: ['device'] } },
  { name: 'notifications', description: '电脑上收到的手机通知（经星链同步）', inputSchema: { type: 'object', properties: {} } },
  { name: 'study_stats', description: '群星学习的统计：某天（range=day）或某周（range=week）各科目学习时长、摸鱼时长、每台设备干了什么', inputSchema: { type: 'object', properties: { date: { type: 'string', description: 'YYYY-MM-DD，默认今天' }, range: { type: 'string', enum: ['day', 'week'] } } } },
  { name: 'list_actions', description: '列出群星各适配器能做的动作（给 hub_action 用）', inputSchema: { type: 'object', properties: { adapter: { type: 'string', description: '只看这一个适配器' } } } },
  { name: 'hub_action', description: '调用群星的任意动作，等于面板上点按钮。例：adapter=starlink action=ring args={device:"x9"}；adapter=study action=start args={sid:"en"}', inputSchema: { type: 'object', properties: { adapter: { type: 'string' }, action: { type: 'string' }, args: { type: 'object' } }, required: ['adapter', 'action'] } },
];

const text = v => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) }] });

async function call(hub, name, a) {
  a = a || {};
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
      const b64 = await hub.action('adb', 'screencap', { device: a.device });
      return { content: [{ type: 'image', data: b64, mimeType: 'image/png' }] };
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
        serverInfo: { name: 'starry-hub', title: '群星', version: '1.0.0' },
        instructions: '群星是用户自己的设备中台：电脑、手机（X9）、平板等。先用 devices 看有哪些设备和 id，再操作。adb_shell / hub_action 会真的改设备，删除或重置类操作先问用户。' });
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
