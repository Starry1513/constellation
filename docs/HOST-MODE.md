# 群星（Constellation）「主机模式」架构设计、业界方案调研与权衡记录（ADR）

> 本文档系统梳理「主机模式（Host Mode / 常驻固定 IP 节点）」的**产品价值、大厂与高 Star 开源项目调研、群星具体架构设计（代码级实现）以及关键工程权衡（ADR）**，作为后续演进的长期技术档案。

---

## 一、背景与要解决的核心问题

群星早期定位是“单机桌面中台 + 局域网 / Tailscale 互联”，随着设备增多（Windows 台式机、MacBook、Android 手机/平板、局域网音箱）以及 AI 经 MCP 控端的需求兴起，暴露出 5 个结构性短板：

1. **主力机休眠即失联**：手机上的 `StarryHubAndroid` 和 Mac 代理强依赖某台电脑开机；Windows 一关机，面板打不开、聊天断线、学习记录收不到。
2. **跨网互联强耦合 Tailscale**：目前星链（`lib/starlink/core.js`、`LinkManager.java`）是两两直连，出门后依赖 Tailscale（受海外 DERP 延迟影响，且占用手机 VPN 通道）。
3. **临时拼接的“伪主机”碎片化**：
   - `lib/shared.js` 只转发了 `music / notebook / vocab / marks` 4 个功能，只支持纯 HTTP，不含设备网格和星链；
   - `lib/koofr.js` + `lib/studysync.js` 被迫用 WebDAV 做多端文件级合并，存在延迟与合并复杂度。
4. **公网与 Linux 无头服务器支持缺失**：`hub.js` 的 `allowed()` 仅放行 `127.x` 与 Tailscale `100.x`；多处适配器只区分 `WIN` / `MAC`，没有 Linux Headless 模式；`fs.watch` 热重载依赖桌面托盘拉起。
5. **对称协议在 NAT 场景下卡死**：现有星链用 `me.deviceId < peer.id` 决定谁主动拨 TCP；当主机在公网固定 IP、手机在 5G CGNAT 后时，若主机 ID 恰好较小，主机无法回拨进手机 NAT。

**目标**：支持将**任意一台常开电脑（MiniPC / NAS / 家里主力机）或远程 Linux 云服务器（VPS）**设为**常驻固定 IP / 域名的「主机」**，让所有个人设备形成「**以常驻主机为锚点，局域网优先直连、异地自动中继、能力统一联邦**」的个人设备网格。

---

## 二、大厂与 GitHub 高 Star 开源项目设计调研

在动手之前，我们调研了工业界大厂体系与 6 个高 Star 开源项目（涵盖 10k~110k+★），提取它们经过大规模生产验证的共性模式：

### 2.1 高 Star 开源项目横向对比

| 项目 | Star 量级 | 核心定位 | 值得群星直接吸收的关键机制 |
|---|---:|---|---|
| **RustDesk** (`rustdesk/rustdesk`, `rustdesk-server`) | ~113k★ | 自托管远程控制 | **固定 IP 双职责拆分**：`hbbs`（ID / 会合信令服）与 `hbbr`（流量中继服）分离；强制 Ed25519 公钥校验（`-k _`）防止公网中继被扫出白嫖。 |
| **frp** (`fatedier/frp`) | ~111k★ | 反向代理穿透 | **纯出站多路复用隧道**：内网 `frpc` 主动向公网 `frps` 建立长连，把无公网 IP 的家庭内网服务反向暴露到公网主机。 |
| **Home Assistant** (`home-assistant/core` + Companion App) | ~93k★ | 个人常驻中枢 + 移动端 WebView 壳 | **显式双地址模型（`Internal URL` vs `External URL`）**：在家走内网直连、出门秒切常驻域名，避免盲目超时；前端经 JS Bridge 拿短期 Token 而非把密钥放进 URL；后台长连按 Wi-Fi / 亮屏分级省电。 |
| **Syncthing** (`syncthing/syncthing`) | ~92k★ | 证书身份多端同步 | **与群星星链血缘最像**：自签名 X.509 证书即 Device ID；**连接优先级打分 + 后台无感「直连升级」（Direct Upgrade）**（走中继时后台持续探局域网直连，通了平滑顶替旧 socket）；`strelaysrv` 单端口首字节复用 + 端到端加密零知识中继。 |
| **EasyTier** (`EasyTier/EasyTier`) | ~16k★ | 异地组网 Mesh | **固定公网 IP 兼任 Bootstrap 引导节点**：设备连上固定节点拿到兄弟节点最新地址表后，尽可能直接 P2P 互联，减轻中心节点带宽压力。 |
| **MeshCentral** (`Ylianst/MeshCentral`) | ~8k★ | 纯 Node.js 多设备常驻中台 | **原生三模式（`LAN` / `WAN` / `Hybrid`）**；明确揭示家用主机开公网域名时的 **Hairpin NAT（发卡弯路由）** 陷阱，给出双地址或 Split-Brain DNS 解法。 |
| **OpenClaw** | 现象级 | Node.js 个人 AI 网关 + 多设备网格 | **Gateway（常驻大脑）vs Node（外设手脚）彻底解耦**：默认只绑定 `127.0.0.1` 交由反代 / Tailscale Serve 做 TLS 终结；设备节点以 `role: node` 反向出站注册能力面；显式配对审批 + **独立可吊销的设备级 Scoped Token**。 |

### 2.2 工业界大厂架构映射

| 大厂参考模式 | 经典实践 | 对群星的启发 |
|---|---|---|
| **Tailscale（控制面 / 数据面分离）** | Coordination Server 只管身份、路由表、密钥交换（控制面）；数据包优先 WireGuard 直连，实在不通再落入 DERP TCP 中继（数据面）。 | 群星常驻主机负责控制面（设备状态、MCP 指令、聊天、剪贴板、通知）和小包中继；大文件与投屏仍优先局域网 / USB 直连，不压垮 VPS 小带宽。 |
| **Cloudflare Tunnel（纯出站零入站暴露）** | 内网 `cloudflared` 只发起出站 TLS 长连到边缘节点，家庭/内网路由器无需开任何入站端口映射。 | 无论手机 5G 还是家里 Windows 卫星，永远**主动出站**连向主机，彻底消灭公网入站与 NAT 穿透不稳定问题。 |
| **Apple iCloud / AWS IoT Device Shadow** | 端侧离线时，云端维护最后已知“设备影子（State Shadow）”与待投递队列（Store-and-Forward），设备上线即同步差量。 | 主机天然保存设备最新快照（电量、前台 App、报告）与未送达聊天/指令队列，电脑开机或手机重连后自动补齐。 |

---

## 三、群星「主机模式」总体架构设计（我们的写法）

严格遵循 [ARCHITECTURE.md](./ARCHITECTURE.md) 的三层分层红线（内核 Core / 总线 Bus / 扩展 Plugins），在不破坏现有单机使用体验的前提下，引入 **`standalone` / `host` / `satellite` 三态节点角色**。

```mermaid
flowchart TB
  subgraph Public["常驻主机（Host Mode · 固定 IP / 域名）"]
    RP["Caddy / Nginx 反代 HTTPS（推荐）<br/>或内置 8788 TLS"]
    Hub["Constellation Hub (role=host)<br/>· 统一认证 / 独立设备 Token / 登录限流<br/>· 唯一数据中心（学习 / 笔记 / 单词 / 聊天 / Deck）<br/>· 星链固定端口 TCP 1716（被动接入 + 中继 + peers 广播）<br/>· 24×7 /v1/ 总线 & /mcp 入口"]
    RP --> Hub
  end

  subgraph HomeLAN["家庭局域网（高速直连优先）"]
    Win["Windows 卫星机 (role=satellite)<br/>本地能力：USB/无线 ADB · GPU Whisper · DLNA 音乐 · 桌面剪贴板"]
    Mac["MacBook 卫星机 (role=satellite)<br/>本地能力：桌面剪贴板 · 窗口采集 · 快捷控端"]
    PhoneHome["手机 / 平板（在家 Wi-Fi）<br/>优先 Internal LAN 直连（<5ms）"]
    Win <-->|"同网星链 P2P 直连（直连升级）"| PhoneHome
    Win <-->|"同网直连"| Mac
  end

  subgraph WAN["外出网络（5G / 咖啡馆 / 校园网）"]
    PhoneOut["手机 / 平板（5G 外网）<br/>自动切 External URL + 纯出站星链"]
    AI["云端 AI / 远程 MCP 客户端<br/>24×7 调用 /mcp & /v1/"]
  end

  Win == "纯出站：HTTP(S) 卫星上报 + StarLink TLS" ==> Hub
  Mac == "纯出站：HTTP(S) 卫星代理 + StarLink TLS" ==> Hub
  PhoneOut == "纯出站：HTTPS 面板 + StarLink TLS (1716)" ==> RP
  PhoneOut == "星链直连主机固定端口" ==> Hub
  AI == "HTTPS + Bearer / OAuth" ==> RP
```

### 3.1 配置文件与持久化设计（`data/host.json`）

借鉴 `lib/koofr.js`（`data/webdav.json`）的成功实践，主机模式配置存放在本机 `data/host.json`（已被 `.gitignore` 排除，避免敏感域名/IP/Token 误提交），同时兼容在 `config.json` 中写 `host: { ... }` 作为初始默认值。

```json
{
  "role": "host",                 // "standalone" | "host" | "satellite"
  "name": "群星·云端主机",
  "publicUrl": "https://starry.example.com",
  "internalUrl": "http://192.168.0.229:8787",
  "starlinkHost": "starry.example.com",
  "starlinkPort": 1716,
  "headless": true,               // Linux 无头服务器为 true：跳过桌面剪贴板/窗口/弹窗/fs.watch
  "allowPublic": true,            // 允许非 127.x/100.x 来源凭安全凭证访问（强制鉴权 + 限流）
  "strictAuth": false,            // 为 true 时连 Tailscale 网段也必须带凭证
  "trustProxy": true,             // 信任来自 127.0.0.1 反代的 X-Forwarded-For / X-Forwarded-Proto
  "relay": true,                  // 开启星链中继防环转发 + starry.peers 拓扑目录广播
  "shareScopes": ["music", "notebook", "vocab", "marks", "study", "keys", "deck"],
  "token": ""                     // satellite 模式连接主机所用凭证（留空则回退 beacon.secret）
}
```

### 3.2 核心模块改动一览

| 模块 / 文件 | 职责与改造内容 |
|---|---|
| `constellation/lib/host-mode.js`（新增） | 主机模式配置读写与校验、双地址解析（`resolveHubUrls`）、Linux Headless 自动探测、**独立可吊销设备 Token（SHA-256 哈希落盘在 `data/device_tokens.json`）**、**登录滑窗限流器（5 分钟 10 次失败 → 429）**、登录 HTML 表单渲染、HTTP+StarLink TCP 双连通性探测（`testHostConnection`）、安全反代 IP/Proto 解析。 |
| `constellation/hub.js` | 挂载 `/api/host`、`/api/host/test`、`/api/host/tokens`；增强 `/login`（支持 `GET` 密码表单页与 `POST` 表单登录，保留旧版 `GET /login?key=` 兼容安卓客户端，公网 HTTPS 自动加 `Secure` Cookie 属性）；`keyOk` 兼容 `beacon.secret` + 独立设备 Token；`allowed()` 适配 `trustProxy` 与 `strictAuth`；`headless` 模式下关闭 `fs.watch` 自杀重启；新增 `/api/node/fg` 供卫星电脑带设备 ID 上报学习前台窗口。 |
| `constellation/lib/shared.js` | 升级为支持 `http://` 与 `https://` 双协议转发、`Authorization: Bearer` 鉴权头、优先使用 `host-mode` 的 `satellite` 双地址（`internalUrl` 局域网优先 → `publicUrl` 常驻主机回落 → 自动发现）以及可配置的 `shareScopes`。 |
| `constellation/lib/starlink/core.js` | ① 支持 `fixedPort`（固定监听端口不漂移）；② `starry.presence` 增加 `role` 与 `fixedHost`；③ `TrustStore` 持久化 `role` / `fixedHost`；④ **打破 `deviceId` 大小限制**：对 `role === 'host'` 或配置的 `hostTargets`，客户端无条件主动出站拨号；⑤ 新增 `VIA_PRIORITY`（`usb:40 > lan:35 > wadb:30 > tailscale:20 > host:10`）实现 **Syncthing 式无感直连升级**（局域网连上自动顶替主机中继，但低优先级不会顶掉已有的高优先级局域网连接）。 |
| `constellation/adapters/link/starlink.js` | ① 读取 `host-mode` 自动设定 `role`、`fixedPort`、`hostTargets`；② 聊天/通知/剪贴板中继增加 `originId` + `hop`（最大跳数 `1`）防环；③ 主机模式上线时向已配对设备广播 `starry.peers`（含各在线兄弟设备局域网 IP），免 Root 触发同网直连升级；④ `hubCfg()` 下发给手机的地址列表保留常驻 `publicUrl`（顺序按 `Internal LAN → Persistent Host → Tailscale`）；⑤ `headless` 模式下优雅跳过桌面 Toast/响铃。 |
| `constellation/adapters/service/clip.js`、`adapters/plugin/study.js`、`adapters/service/system.js` | 增加 `headless` 守护：无头 Linux 主机不启本地桌面剪贴板监听、不启本地窗口轮询、不启本地截图拉取，专注承担中继与多端数据聚合；`study.js` 支持接收多台卫星上报的前台活动快照。 |
| `constellation/lib/mcp-stdio.js` | 未显式传参或设置 `STARRY_HUB` 时，若本机是 `satellite` 模式，自动读取主机 URL 与 Token，本地 AI 客户端无缝切到常驻主机。 |
| `constellation/ui/index.html` | 在「设置」页（WebDAV 卡片旁）新增 **「主机模式 · 常驻节点」** 卡片：三态角色切换、双地址填写、公网安全与中继开关、一键测 HTTP + 星链 TCP 连通性、以及**独立设备 Token 签发与吊销管理**。 |
| `starry_link` (`LinkManager.java`, `TrustStore.java`, `LinkService.java`, `hub/MainActivity.java`, `hub/Beacon.java`) & `starry_hub_android` | ① 修复硬编码 `"http://" + h`，原生支持 `https://` 完整 URL（兼容 443 默认端口）；② `TrustStore` 与 `LinkManager` 支持 `role = "host"` 与固定主机端点（含域名），打破 `deviceId` 大小限制无条件出站拨主机；③ 处理 `starry.peers` 自动把兄弟设备局域网 IP 加入单播直连候选；④ `hubcfg` 收到新地址时自动保留并合并常驻主机地址。 |
| `constellation/scripts/setup-host.js` & `constellation/docs/deploy/` | 一键生成无头主机 `config.json` + `data/host.json` 的引导脚本，以及可直接上线的 `starry-hub.service`（systemd）和 `Caddyfile.example`（自动 HTTPS 反代）。 |

---

## 四、关键架构权衡记录（ADR · Architectural Decision Records）

每一个架构决定背后都有取舍。以下记录我们在设计群星主机模式时的 7 项核心权衡：

### ADR-1：零依赖原则 —— 延续「HTTP + SSE + 原生 TLS StarLink」，而不引入 WebSocket / Express 依赖
- **备选方案**：像 MeshCentral / OpenClaw 一样引入 `ws` / `socket.io` + `express` 重写统一 WebSocket 网关。
- **权衡分析**：
  - 群星最大工程优势之一是 **Node.js 零第三方依赖**（`node hub.js` 拷贝到任何 VPS 10 秒即跑，无 `node_modules` 供应链风险与原生编译问题）；
  - 群星已有两条成熟长连接：HTTP/SSE（面板、`/v1/events`、`/api/agent/stream`）和基于原生 `net`/`tls` 的 KDE Connect v8 协议（星链），且安卓端已经有完整的 Java `LinkManager` 与 `TrustStore` 证书钉扎。
- **最终决策**：保持零依赖，直接在原生 `StarLink` 协议上扩展 `role`、`fixedHost`、`starry.peers` 与中继防环，在原生 HTTP 上完善反代与双地址转发。**代价**：如果未来需要浏览器直接跑双向低延迟二进制流（如网页实时投屏），届时再按需用原生 RFC 6455 写极简 WebSocket 升级（约 120 行）即可，仍不引入重框架。

### ADR-2：安全鉴权 —— 「兼容旧 `beacon.secret` + 新增独立可吊销设备 Token + 反代 HTTPS」，而非一刀切废弃旧口令
- **备选方案**：
  - A. 仅沿用全局单一 `beacon.secret`；
  - B. 彻底废弃 `beacon.secret`，强制所有已部署手机/平板重新配对换发 JWT/OAuth。
- **权衡分析**：
  - 方案 A 在公网暴露时风险过高：一旦某台旧手机丢失或某个脚本泄露口令，必须全网所有设备全部重配；且旧版 `/login?key=...` 容易在反代访问日志里留下明文密钥。
  - 方案 B 会立刻弄断用户现有的手机壳、Mac 代理和 MCP 配置。
- **最终决策**：采取**平滑双轨制**：
  1. 保留 `beacon.secret` 作为主口令向后兼容，但公网访问强烈建议经反代 HTTPS，并提供 `POST /login` 表单避免密钥出现在 URL 中；
  2. 新增 `data/device_tokens.json`（只存 `SHA-256` 哈希，不存明文），支持为每台卫星/手机/AI 客户端签发带作用域（`full` / `mcp` / `satellite` / `readonly`）的独立 Token，支持随时单设备吊销；
  3. 增加按 IP 滑动窗口的登录限流器（5 分钟 10 次失败锁 5 分钟），防范公网暴力破解。

### ADR-3：星链建连方向 —— 「`role: "host"` 客户端无条件纯出站」，而非引入 STUN/UDP 对称打洞
- **备选方案**：像 RustDesk / EasyTier 一样实现完整的 STUN + UDP Hole Punching 穿透任意 NAT4。
- **权衡分析**：
  - 对称 NAT / 运营商 5G CGNAT 下 UDP 打洞代码复杂（需维护 NAT 类型探测、保活心跳、QUIC/KCP 可靠传输层），且安卓后台对长期高频率 UDP 保活极为不友好（耗电且易被系统杀）；
  - 既然用户已经有一台常驻固定 IP 主机，星链本身又是极轻的 TCP+TLS 长连接（内核自带 `SO_KEEPALIVE`），**客户端纯出站连固定 IP 100% 穿透所有 NAT 与企业防火墙**，实现成本不到 UDP 打洞的 1/10，稳定性反而更高。
- **最终决策**：废除主机场景下的 `deviceId < peerId` 拨号限制——只要对端是 `host`，客户端无条件出站连接；同局域网时仍靠 UDP 广播 + BLE + 主机下发的 `starry.peers` 直接升级到局域网直连。

### ADR-4：流量路径 —— 「控制面与小包走主机中继，大流量走局域网直连升级」，而非全流量强行过 VPS
- **备选方案**：把投屏（scrcpy）、大文件传输、DLNA 音箱流量也全部经由公网 VPS 转发。
- **权衡分析**：
  - 个人云服务器通常是 1~5 Mbps 轻量带宽，跑 scrcpy 实时视频流或几百 MB 文件传输会瞬间卡顿并烧流量费；
  - 剪贴板、通知/验证码、群星聊天、设备状态快照、`starry.ctl` 控件树操作（每次仅几 KB）对带宽消耗极低，非常适合常驻主机 24×7 承载。
- **最终决策**：**控制面/轻量数据面全走主机，重媒体/大文件仍遵循 Syncthing 式优先级（`USB > LAN > 无线 ADB > Tailscale > Host`）**，在家自动升级为局域网直连，离家时核心能力不断线。

### ADR-5：内外网切换与 Hairpin NAT —— 「显式 `internalUrl` + `publicUrl` 双地址探测」，而非强制用户配置 Split-Brain DNS
- **备选方案**：像 MeshCentral 文档推荐的那样，让用户在家里路由器配内部 DNS（Split-Horizon DNS），把公网域名在内网劫持解析为局域网 IP。
- **权衡分析**：
  - 家用光猫/路由器大多不支持自定义 DNS 劫持，强依赖路由器配置会让换个 Wi-Fi 或普通用户极易踩 Hairpin NAT 坑；
  - Home Assistant Companion App 的实践证明：**端侧显式维护 `Internal URL` + `External URL`** 是体验最稳的方案——内网优先快速探测（短超时），不通立刻切常驻外网地址。
- **最终决策**：在 `host-mode`、`lib/shared.js` 和安卓端统一支持双地址顺序（`internalUrl` → `publicUrl` → `tailscale`），彻底免疫 Hairpin NAT 问题，且对路由器零要求。

### ADR-6：公网 TLS 证书 —— 「推荐反代（Caddy/Nginx）终结 HTTPS + 内置 8788 自签名兜底」，而非在 `hub.js` 内嵌 ACME 客户端
- **备选方案**：在 `hub.js` 里自己实现 Let's Encrypt ACME 协议自动签发和续期证书，直接监听 80/443。
- **权衡分析**：
  - 在 Linux 服务器上监听 80/443 需要特权端口权限（root 或 `CAP_NET_BIND_SERVICE`），且经常与机器上已有的 Web 服务抢端口；ACME 续期状态机在零依赖下维护成本高；
  - Caddy 只需 3 行配置即可自动申请/续期 Let's Encrypt 证书并转发到本地 `127.0.0.1:8787`。
- **最终决策**：**推荐架构是 `hub.js` 绑定 `127.0.0.1:8787`（或内网）+ `trustProxy: true` + Caddy/Nginx 反代自动 HTTPS**；无域名只有纯公网 IP 时，可直接使用群星内置的 8788 HTTPS 端口（自签名证书）或配合 Tailscale。

### ADR-7：无头服务器进程托管 —— 「关闭 `fs.watch` 自杀退出，交由 `systemd` / Docker 托管」，而非内置进程守护器
- **备选方案**：在 `hub.js` 里自己 fork 子进程做 cluster/daemon 守护。
- **权衡分析**：
  - 桌面端有托盘程序（`群星.exe` / `群星.app`）负责拉起退出后的 `hub.js`，所以 `fs.watch` 改完文件 `process.exit(0)` 能热重载；
  - Linux 服务器上没有托盘，若留着 `fs.watch` 意外退出会导致服务无人拉起；而 Linux 原生 `systemd`（`Restart=always` + `journald` 日志）已经是工业标准。
- **最终决策**：`headless` 模式（或环境变量 `STARRY_NO_WATCH=1`）自动关闭 `fs.watch` 自杀逻辑，提供开箱即用的 `systemd` 模板与 `scripts/setup-host.js` 部署脚本。

---

## 五、两种典型部署蓝图速查

### 蓝图 A：家里常开电脑 / MiniPC / NAS（全能家庭主机）
1. 在常开电脑打开群星设置 →「主机模式」→ 选 **「设为主机（常驻节点）」**；
2. 填入局域网地址（如 `http://192.168.0.229:8787`）和外网地址（如 Tailscale IP 或 DDNS 域名）、固定星链端口 `1716`；
3. 主力笔记本（Mac/Win）设为 **「卫星模式」**，指向该主机；
4. **收益**：所有数据、GPU Whisper 转写、家庭 DLNA 音乐、无线 ADB 保活全部在主机常驻，笔记本随时合盖就走。

### 蓝图 B：远程 Linux 云服务器 VPS（24×7 公网星枢）
1. 在 VPS 上拉取 `constellation/`，执行 `node scripts/setup-host.js` 生成无头配置；
2. 按 `docs/deploy/starry-hub.service` 注册 systemd 常驻，按 `docs/deploy/Caddyfile.example` 挂 HTTPS 反代，放行 TCP `443`（HTTPS）与 `1716`（星链 TLS）；
3. 手机/平板与家里电脑均指向该 VPS 的域名/IP；
4. **收益**：完全免 Tailscale 全球互联、24×7 稳定 `/mcp` 控手机、离线聊天/学习数据永不丢失；在家时手机与家里电脑自动走局域网直连传大文件与投屏。
