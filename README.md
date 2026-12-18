<p align="center"><img src="ui/icons/starry_cover.png" alt="群星 Constellation · Starry Hub" width="800"></p>

# 群星 Constellation — Hub(中台核心)

个人设备中台的"中台层"。它把每个工具当成一个适配器,统一探测状态、统一下发动作。
零第三方依赖,直接 `node hub.js` 跑。

## 跑起来
前提:电脑上的 adb 桥接(start_adb_bridge.bat)在运行。
```
双击 start_hub.bat   或   cd constellation && node hub.js
```
然后浏览器打开 http://127.0.0.1:8787 看实时状态。

## Mac 版（菜单栏 App）
同一套中台代码，Mac 上用 `app/mac/` 里的原生菜单栏 App 代替 Windows 的托盘脚本：
```
./app/mac/build.sh
```
它会：克隆旁边的 `starry_music`（没有的话）→ 生成 Mac 用的 `config.json`（已存在就不动）→ 编译 `app/mac/main.swift` → 装成 `~/Applications/群星.app` 并打开。
需要 Xcode 命令行工具（`xcode-select --install`）和 Node.js；adb / scrcpy / tailscale 用 Homebrew 装的会自动找到。

- 左键菜单栏星座图标：在图标下方弹出磨砂透明面板（和 Windows 一样的界面）；右键：终端、投屏、重启中台、开机自启、退出
- App 负责守护 `node hub.js`：改了代码中台自己退出，App 立刻拉起新版
- Mac 专用的系统调用都在 `lib/mac.js`（剪贴板、通知、前台 App 与空闲时间、响铃、静音、锁屏、终端、磁盘、开机自启）
- 共享主机：Mac 默认 `shared.master: "auto"`，自动找开着的 Windows 中台，把群星音乐（`/music`）、英语笔记本（`/notebook`）、单词复习（`/vocab`）、英语标记（`/marks`）整个转过去——所有设备共用一份队列 / 曲库 / 笔记本 / 生词本，转写也在 Windows 的显卡上跑；找不到才用本机（`lib/shared.js`）。走 Tailscale 不用口令；只走局域网时把 Windows 的 `data/marks_token.txt` 填进 `shared.token`
- 面板「自律」里多了「英语」页：英语笔记本 · 单词复习 · 标记收件箱
- **智能学习 / 摸鱼时间统计**：实时统计每日学习与摸鱼时长，基于浏览器窗口标题自动分类；刷 B 站时能针对具体 UP 主细粒度分析（学习/知识类 UP 主归入学习，娱乐类 UP 主归入摸鱼）；离开电脑较久返回时自动弹出通知询问离线去向，支持自由选择归类（去别处学习、摸鱼、吃饭等）
- Windows 专用的小功能在 Mac 上默认关掉：实时字幕、Wallpaper Engine、平板模块、定位、维护

## 接口(给 Starry Hub 界面用)
- `GET  /api/state`   —— 当前完整状态快照(JSON)
- `GET  /api/stream`  —— SSE 实时推送,状态一变就推
- `POST /api/action`  —— `{ "adapter":"adb","action":"shell","args":{"device":"pad","cmd":"..."} }`

## 结构
```
config.json       设备表（每台设备自己的 reach 通道列表）+ 适配器开关
hub.js            核心：加载适配器、轮询、HTTP/SSE、hub.routes(设备) 选路
lib/              adapter.js 契约 / run.js 跑外部程序 / probe.js ping、端口、局域网网段
channels/         通道：lan.js 内网 / tailscale.js / host.js（ZeroTier、EasyTier、frp… 通用）
adapters/
  tailscale.js    tailnet 状态（在线、100.x、直连/中继、延迟）
  reach.js        选路：按每台设备的通道顺序探测，先内网、不通再穿透
  adb.js          adb + 投屏，按选出来的通道去连
  kde.js / stats.js / modules.js / system.js
```

## 每台设备怎么连（v0.4）
每台设备在 config.json 里写 `reach`，顺序就是优先级，群星用第一条通的；不同设备可以用不同的穿透软件。
写法见 channels/README.md。

## 加一个新能力/工具
1. 在 adapters/ 下新建 xxx.js,继承 Adapter,实现 probe() 和(可选)actions()。
2. config.json 的 adapters 里加 `"xxx": true`。
3. 完事 —— hub 和界面不用改。

路线图见项目蓝图 constellation-blueprint.md。
