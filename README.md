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
