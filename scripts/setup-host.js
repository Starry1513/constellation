#!/usr/bin/env node
// 群星「主机模式」一键初始化脚本（适用于远程 Linux VPS / 家庭 MiniPC / NAS）
// 用法：
//   node scripts/setup-host.js --public https://starry.example.com [--internal http://192.168.0.229:8787] [--starlink-port 1716] [--headless] [--bind 127.0.0.1]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const hostMode = require('../lib/host-mode');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) out[k] = true;
    else { out[k] = next; i++; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const cfgPath = path.join(ROOT, 'config.json');
const examplePath = path.join(ROOT, 'config.example.json');

let cfg;
if (fs.existsSync(cfgPath)) {
  cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  console.log('[setup-host] 保留现有 config.json，仅更新主机模式所需配置');
} else {
  cfg = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  const secret = crypto.randomBytes(20).toString('base64url');
  const headless = args.headless !== undefined ? !!args.headless : (process.platform === 'linux');
  cfg.http = {
    host: String(args.bind || (args.public && /^https:\/\//i.test(args.public) ? '127.0.0.1' : '0.0.0.0')),
    port: Number(args.port) || 8787,
  };
  cfg.tools = { tailscale: 'tailscale', adb: 'adb', scrcpy: '', kdeconnect: '' };
  cfg.devices = [{ id: 'host', name: String(args.name || ('群星主机·' + os.hostname())), type: 'pc', self: true }];
  // 无头远程主机默认关闭桌面/Windows 专属小功能，保留核心互联与数据中心适配器
  const desktopOnly = ['caption', 'wallpaper', 'heal', 'shine', 'memory', 'modules', 'kde', 'maint', 'location', 'media', 'music', 'handoff', 'island'];
  if (headless) {
    for (const k of desktopOnly) if (k in cfg.adapters) cfg.adapters[k] = false;
  }
  cfg.beacon = Object.assign({}, cfg.beacon, { secret });
  cfg.starlink = { name: String(args.name || ('群星主机·' + os.hostname())), type: 'desktop' };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  console.log('[setup-host] 已生成 config.json（已自动生成随机 beacon.secret，请妥善保管）');
}

const headless = args.headless !== undefined ? !!args.headless : hostMode.detectHeadless();
const saved = hostMode.saveCfg(ROOT, {
  role: 'host',
  name: args.name || ('群星主机·' + os.hostname()),
  publicUrl: args.public || '',
  internalUrl: args.internal || '',
  starlinkHost: args['starlink-host'] || '',
  starlinkPort: args['starlink-port'] !== undefined ? Number(args['starlink-port']) : 1716,
  headless,
  allowPublic: true,
  trustProxy: true,
  relay: true,
}, cfg);

console.log('[setup-host] 已写入 data/host.json：');
console.log(JSON.stringify(saved, null, 2));
console.log('\n下一步：');
console.log('  1. 测试启动：STARRY_NO_WATCH=1 node hub.js');
console.log('  2. 生产常驻：参考 docs/deploy/starry-hub.service 注册 systemd 服务');
console.log('  3. 公网 HTTPS：参考 docs/deploy/Caddyfile.example 反代到 127.0.0.1:' + ((cfg.http && cfg.http.port) || 8787));
console.log('  4. 放行防火墙：TCP 443（HTTPS 面板 & MCP）与 TCP ' + (saved.starlinkPort || 1716) + '（星链加密长连）');
