# 群星中台（Constellation Hub）AI 开发与接管说明

本仓库是「群星」跨设备中台桌面核心（Node.js 零第三方依赖 + Windows 托盘 WebView2 面板），统一管理电脑、手机、平板的连接、控制、通知、学习统计与群星音乐拓展，并向 AI 暴露 MCP 控制接口。

---

## 一、目录与三层架构

```
hub.js                     核心服务：加载适配器、定时轮询、HTTP(8787)/HTTPS(8788)/SSE、静态面板
config.json                本机私密配置（设备表、reach 选路、适配器开关、beacon.secret 口令，不进 Git）
config.example.json        脱敏配置模板
app/starry.ps1             Windows 右下角托盘常驻 + 亚克力透明 WebView2 面板守护脚本（群星.vbs 拉起）
app/mac/                   Mac 菜单栏 App（main.swift + build.sh），作用同 starry.ps1；Mac 系统调用在 lib/mac.js
ui/index.html + linear.css 磨砂星空 + Linear 风格界面（同时服务电脑面板与安卓壳；电脑专属项标 data-pc="1"）
lib/
  api-v1.js                对外统一总线（Device Mesh API v1：Mesh / Event Bus / Capability RPC / Blob）
  mcp.js / mcp-stdio.js    MCP Streamable HTTP 服务端与本机 Stdio 桥接脚本
  starlink/                KDE Connect / 群星链接 TLS 协议栈与自签证书管理
docs/
  ARCHITECTURE.md          「3 个主分区 + 1 个隐身底座」架构分层与 UI 演进规划
  API-v1.md                Device Mesh API v1 四条管道接口文档与 curl 示例
  MCP.md                   MCP 接入说明
adapters/                  三层适配器（config.json 的 adapters 字段控制开关，改完自动热重载）
  link/                    连接层：reach（选路）、tailscale、adb（含扫码配对与 App 更新）、starlink、localsend、ctl（星链控制）、kde
  service/                 服务层：system（控制台）、device、clip（跨端剪贴板）、music（群星音乐外壳）、keys（统一 API 密钥）、stats、maint
  plugin/                  小功能：study（学习计时与统计）、vocab（欧路单词复习）、notebook、caption（离线实时字幕）、wallpaper、heal、modules
tests/                     Node 内置测试（运行 `npm test`）
```

> **联动仓库**：安卓端星链与无障碍控制在 `../starry_link/starry_link_v052`（`com.starry.link`），安卓中台壳在 `../starry_hub_android`（`com.starry.hub`），音乐核心在 `../starry_music`。

---

## 二、星链控制（`adapters/link/ctl.js`）：三条路自动选路

调用 `ctl.exec(dev, op, args)` 操作安卓设备时，按以下顺序自动选路、失败平滑降级：

1. **路 ① 星链直通（`via: "starlink"`，免 ADB）**
   - 条件：`starlink.ctlReady(dev)` 为真（已配对、TCP 在线、手机端群星链接 `>= 0.6.0` 支持 `starry.ctl.request`）。
   - 经星链 TLS 长连接发送 `starry.ctl.request` 包，手机上的 `com.starry.link.android.Ctl` 无障碍服务执行并返回 `starry.ctl`，局域网与 Tailscale 穿透下均可用。
   - 若返回 `error` 以 `"off"` 开头（手机未开无障碍），继续尝试下一条路；其他明确错误（如找不到控件文字）直接抛出。
2. **路 ② 无线 ADB 套接字（`via: "adb"`）**
   - 条件：`adb` 适配器已拿到该设备 `serial`。
   - 执行 `adb -s <serial> forward tcp:0 localabstract:starry_ctl`（分配的本机端口缓存在 `this.fw[serial]`；断线自动清除重 forward）。
   - 连 `127.0.0.1:<port>` 发送单行 `{"op":"...","args":{...}}\n`，读取单行 `{"ok":true,"result":...}\n`（手机端校验 Peer UID 仅允许 `0`/`2000`/自身 UID）。
3. **路 ③ 原生 ADB 命令兜底（`via: "adb-raw"`）**
   - 条件：手机未开「群星 · 星链控制」无障碍服务，但 `adb` 在线。
   - 退回 `adb shell` 的 `input tap / swipe / keyevent / text`、`monkey`、`screencap`。仅能按坐标点、输英文数字，无法读取控件树（`ui`）。

---

## 三、`starry.ctl.request` 协议包与操作表

- **请求包**：`{ "id": <ts>, "type": "starry.ctl.request", "body": { "rid": "<随机串>", "op": "<操作>", "args": { ... } } }`
- **响应包**：`{ "id": <ts>, "type": "starry.ctl", "body": { "rid": "<同请求>", "ok": true, "result": ... } }`（失败为 `{ "rid", "ok": false, "error": "..." }`）

| `op` | `args` 参数 | `result` 返回值 |
|---|---|---|
| `info` | `{}` | `{ w, h, pkg, sdk }`（分辨率、当前前台包名、Android SDK 版本） |
| `ui` | `{ all?: false }` | `{ pkg, nodes: [{ text?, desc?, id?, cls?, b: [l,t,r,b], f?: "cesXxfs" }] }`（`c`可点 `e`可输 `s`可滚 `X`已勾 `x`未勾 `f`聚焦 `S`选中） |
| `tap` | `{ text?, id?, desc?, exact?: false, index?: 0, long?: false }` 或 `{ x, y, long?: false }` | `"点了「…」"` / `"按位置点了「…」"` / `"点了 (x,y)"` |
| `input` | `{ value, text?, id?, desc?, append?: false, enter?: false }` | `"已输入"`（支持中文；未传定位时写当前焦点输入框；`enter: true` 触发回车/发送） |
| `key` | `{ key: "back"\|"home"\|"recents"\|"notifications"\|"quick"\|"power"\|"lock" }` | `"按了 <key>"` |
| `swipe` | `{ x1, y1, x2, y2, ms?: 300 }` | `"滑了"` |
| `open` | `{ pkg }` | `"打开了 <pkg>"` |
| `shot` | `{ width?: 720 }` | Base64 JPEG 字符串（`adb-raw` 时为 `{ png: "<Base64 PNG>" }`；两次截屏需间隔 1s） |

---

## 四、控制服务的开启与自动恢复

系统连杀两次无障碍服务后会将其冻结不再自动绑定。双端恢复机制如下：

1. **一键开启（`ctl.enable`）**：经 ADB 执行 `settings get secure enabled_accessibility_services`，先将 `com.starry.link/com.starry.link.android.Ctl` 从列表移除，1 秒后再写回并置 `accessibility_enabled=1`，同时 `pm grant com.starry.link android.permission.WRITE_SECURE_SETTINGS`。
2. **手机端自愈**：获得过一次 `WRITE_SECURE_SETTINGS` 后，手机端 `LinkService` 每 5 分钟检查一次：若用户未手动关闭但 `Ctl.inst == null`，自动重写一次设置让系统重新绑定（无需连电脑）。
3. **电脑端兜底**：`ctl.probe()` 每 30 秒探测一次；若 `svc === false` 且 `adb` 在线，每 10 分钟自动调 `enable` 重开。

---

## 五、MCP 工具（`lib/mcp.js`）

- **HTTP 接口**：`POST http://127.0.0.1:8787/mcp`（头 `Authorization: Bearer <beacon.secret>`）
- **Stdio 桥接**：`node lib/mcp-stdio.js`（自动读 `config.json` 口令，推荐本机客户端使用）
- **14 个工具**：`devices`、`device_state`、`screen_read`（读控件首选，省额度）、`tap`、`type_text`、`press_key`、`swipe`、`open_app`、`screenshot`（无控件界面再用）、`adb_shell`、`notifications`、`study_stats`、`list_actions`、`hub_action`。

---

## 六、开发、测试与安全约定

- **跑测试**：`npm test`（使用 `node --test "tests/**/*.test.js"`）。
- **端侧隔离**：修改 `ui/index.html` 时注意该页面同时运行在桌面 WebView2 和手机 `StarryHubAndroid` 中；仅限桌面端的功能需加 `data-pc="1"` 并检查 `!IS_MOBILE`。
- **双平台**：Windows 专用代码用 `process.platform === 'win32'` 包住；Mac 的对应做法写进 `lib/mac.js`，在调用处加 `MAC` 分支，不要动 Windows 分支。
- **分层边界**：遵循 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的「群星互联（Core）→ 星枢总线（Control & Bus）→ 扩展生态（Plugins）+ 隐身环境依赖底座」架构；外部工具与独立模块统一走 `/v1/`（[docs/API-v1.md](docs/API-v1.md)）和 MCP 接入，不往内核堆叠业务代码。
- **隐私安全**：绝不把 `config.json`（含 `beacon.secret`）、`data/`、`*.bak*` 提交进 Git。
