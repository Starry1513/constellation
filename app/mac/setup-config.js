// 第一次在 Mac 上跑：根据 config.example.json 生成一份 Mac 用的 config.json（已存在就不动）。
// Windows 专用的小功能（实时字幕、Wallpaper Engine、平板模块、定位、维护…）默认关掉。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const ROOT = path.resolve(__dirname, '..', '..');
const out = path.join(ROOT, 'config.json');
if (fs.existsSync(out)) { console.log('config.json 已存在，保留原样'); process.exit(0); }

const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
cfg.tools = { tailscale: 'tailscale', adb: 'adb', scrcpy: 'scrcpy', kdeconnect: '' };
// 先只放本机；手机 / 平板会经星链、Tailscale 自动发现，也可以把 Windows 那份 config.json 里的设备条目抄过来
cfg.devices = [{ id: 'mac', name: '我的 Mac', type: 'pc', self: true }];   // Tailscale 的本机节点会自动对上 self
const off = ['caption', 'wallpaper', 'heal', 'shine', 'memory', 'modules', 'kde', 'maint', 'location'];
for (const k of Object.keys(cfg.adapters)) if (off.includes(k)) cfg.adapters[k] = false;
// 群星音乐是单独的仓库（../starry_music），没有就先关掉音乐页
if (!fs.existsSync(path.join(ROOT, '..', 'starry_music', 'integrations', 'constellation.js'))) cfg.adapters.music = false;
cfg.beacon = Object.assign({}, cfg.beacon, { secret: crypto.randomBytes(18).toString('base64url') });
cfg.starlink = { name: '群星·Mac', type: 'laptop' };
// Mac 不另起一套音乐：自动找开着音乐的那台中台（Windows），切歌、歌单、曲库、文件管理都转过去，所有设备共用一份
cfg.music = Object.assign({}, cfg.music, { python: '', master: 'auto', masterToken: '' });
fs.writeFileSync(out, JSON.stringify(cfg, null, 2));
console.log('已生成 config.json（口令是新随机的；要和 Windows 版共用口令，把那边的 beacon.secret 抄过来）');
