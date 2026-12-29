#!/usr/bin/env node
// 把群星 MCP 转成 stdio：给支持 stdio 的客户端（Antigravity / Claude Desktop / Claude Code / Codex 等）用
//   node lib/mcp-stdio.js [http(s)://host:8787]
// 自动优先级：命令行参数 > 环境变量 STARRY_HUB > 主机模式(satellite)配置 > 本机 127.0.0.1:8787
// 口令自动从主机模式 token / 环境变量 STARRY_KEY / config.json beacon.secret 读取，不用写进各客户端配置文件
const fs = require('fs'), path = require('path'), readline = require('readline');
const hostMode = require('./host-mode');
const ROOT = path.join(__dirname, '..');
let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch (e) {}
const hm = hostMode.readRawCfg(ROOT, cfg);
const hostUrls = hm.role === 'satellite' ? hostMode.resolveHubUrls(hm) : [];
const defaultBase = hostUrls[0] || ('http://127.0.0.1:' + ((cfg.http && cfg.http.port) || 8787));
const base = (process.argv[2] || process.env.STARRY_HUB || defaultBase).replace(/\/+$/, '');
const key = process.env.STARRY_KEY || (hm.role === 'satellite' && hm.token ? hm.token : '') || (cfg.beacon || {}).secret || '';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on('line', raw => {
  const line = raw.replace(/^\uFEFF/, '').trim();
  if (!line) return;
  queue = queue.then(async () => {
    let id = null; try { id = JSON.parse(line).id; } catch (e) {}
    try {
      const r = await fetch(base + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + key }, body: line });
      if (r.status === 202) return;
      const t = await r.text();
      if (!r.ok) throw new Error('群星返回 ' + r.status + ' ' + t.slice(0, 100));
      process.stdout.write(t.replace(/\r?\n/g, ' ') + '\n');
    } catch (e) {
      if (id != null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: '连不上群星中台（' + base + '）：' + e.message } }) + '\n');
    }
  });
});
