const test = require('node:test');
const assert = require('node:assert');
const { handle } = require('../lib/mcp');
const hub = {
  state: { devices: { x9: { id: 'x9', name: 'X9', type: 'phone', adb: { online: true, battery: 80 } } }, adapters: { starlink: { note: { notifs: [{ title: 'hi' }] } } } },
  adapters: [{ id: 'adb', actions: () => ({ shell: 1, screencap: 1 }) }],
  action: async (a, n, args) => { if (a === 'adb' && n === 'shell') return 'out:' + args.cmd; throw new Error('没有动作 ' + n); },
};
const rpc = (method, params, id = 1) => handle(hub, { jsonrpc: '2.0', id, method, params });
test('initialize / tools/list', async () => {
  const r = await rpc('initialize', { protocolVersion: '2025-03-26' });
  assert.strictEqual(r.result.protocolVersion, '2025-03-26');
  assert.ok((await rpc('tools/list')).result.tools.some(t => t.name === 'screenshot'));
});
test('通知不回包；未知方法报错', async () => {
  assert.strictEqual(await handle(hub, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.strictEqual((await rpc('nope')).error.code, -32601);
});
test('工具调用', async () => {
  assert.match((await rpc('tools/call', { name: 'devices' })).result.content[0].text, /"battery": 80/);
  assert.strictEqual((await rpc('tools/call', { name: 'adb_shell', arguments: { device: 'x9', cmd: 'id' } })).result.content[0].text, 'out:id');
  const bad = (await rpc('tools/call', { name: 'hub_action', arguments: { adapter: 'adb', action: 'zz' } })).result;
  assert.ok(bad.isError);
});
test('设备参数：target 新名、device 旧名、字符串参数都认；工具描述里不再出现顶层 device', async () => {
  const sh = async (args) => (await rpc('tools/call', { name: 'adb_shell', arguments: args })).result.content[0].text;
  assert.strictEqual(await sh({ target: 'x9', cmd: 'a' }), 'out:a');
  assert.strictEqual(await sh({ device: 'x9', cmd: 'b' }), 'out:b');
  assert.strictEqual(await sh(JSON.stringify({ target: 'x9', cmd: 'c' })), 'out:c');
  assert.match((await rpc('tools/call', { name: 'device_state', arguments: { target: 'x9' } })).result.content[0].text, /X9/);
  const tools = (await rpc('tools/list')).result.tools;
  assert.ok(tools.every(t => !t.inputSchema.properties.device), '顶层 device 会被部分 MCP 桥吞掉，改用 target');
});
