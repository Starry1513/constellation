# 群星跨设备网络连接与多通道发现架构设计（含大厂调研与工程权衡）

本文档记录群星（Constellation）在真实多设备、受限 Wi-Fi 环境下暴露出的断连根因，系统梳理 **大厂（Apple / Google / 华为 / OPPO O+）** 与 **GitHub 高 Star 开源项目（LocalSend / Syncthing / Tailscale / Iroh / KDE Connect）** 的网络连接设计，并完整沉淀群星新一代发现与建连内核的实现方式与工程权衡（Trade-offs）。

---

## 一、背景：真机实测暴露的 5 个典型断连根因

在真实 Wi-Fi 环境（`SZKK_5G`，`192.168.101.0/24`）下，MSI 电脑（`.84`）、realme Neo8（`.85`）、MacBook Pro（`.86`）、OPPO Find X9 Ultra（`.88`）处于同一路由器，却出现 Neo8 与 Mac 离线、X9U 仅单向连通的现象。实机抓包与交叉探活定位出 **5 个叠加根因**：

| 维度 | 实机观测现象 | 根因 |
|---|---|---|
| **1. Windows 公用防火墙** | X9U → MSI 的 `ping / TCP 1716 / TCP 8787` 100% 超时；MSI 的 `reach.note.scan` 始终为 `[]` | `WLAN` 网络分类为 `Public`，Windows 防火墙存在两条 `Node.js JavaScript Runtime \| Inbound \| Block \| Public` 规则，阻断一切入站 UDP 1716、TCP 1716、TCP 1760（`kdeScan`）与 HTTP 8787 |
| **2. 路由器广播隔离** | MSI 发 `192.168.101.255:1716` 广播 X9U 完全收不到；改发 `192.168.101.88:1716` 单播 X9U 立刻收到并回连 | 路由器过滤/隔离了传统 UDP 子网广播，导致没有防火墙的 X9U（`.88`）与 Neo8（`.85`）虽 TCP 1716 直通也无法互相发现 |
| **3. 多网卡与虚拟 IP 污染** | Windows `255.255.255.255` 默认路由跃点最低的是 `Radmin VPN`（257 < `WLAN` 286）；发给对端的 `starry.presence` 前 5 个全是 `26.x / 169.254.x / 172.30.x (vgate0) / 172.19/21.x (WSL)` | `localAddrs()` 未过滤虚拟/VPN/APIPA/Fake-IP 网卡，且 UDP 广播未按真实网卡绑定发送 |
| **4. 串行超时 + 单向 `deviceId` 死锁** | 对端旧 IP 列表有 6 个历史地址，串行拨号每个超时 5 秒共卡 30 秒；Mac（`11fb...`）< MSI（`1aa1...`）按旧规则只能等 Mac 入站连 MSI | 单向发起遇上单向防火墙即永久死锁；串行重连在换网后极慢 |
| **5. 随机 MAC + 兜底链路未就绪** | Neo8、Mac 在新 Wi-Fi 启用随机 MAC，与 `learned.json` 旧 MAC 失配；MSI 未开 `shine`、手机未装 BLE v2 APK、Tailscale 停用 | 广播/ARP/BLE/Tailscale 四条路同时失效，退化成“知道你在旁边却不知道你 IP” |

---

## 二、行业横评：大厂与 GitHub 高 Star 开源项目怎么写

### 1. 大厂跨设备互联架构对比

大厂的跨设备方案几乎全部收敛到同一个设计范式：**「带外发现（BLE / 云信令 / mDNS） + 控制面与数据面分离 + 先连通再升速」**。

| 体系 | 发现层（怎么拿到最新可达地址） | 建连与传输层 | 关键工程杀手锏 |
|---|---|---|---|
| **Apple Continuity / AirDrop**<br>（逆向参考：`SEEMOO-Lab/opendrop`） | **BLE 加密 TLV 广播**（低功耗常驻、带账号哈希负责近场唤醒）+ **mDNS**（IPv6 link-local `_airdrop._tcp.local`）+ iCloud/APNs 信令 | **AWDL**（独立于路由器的点对点 Wi-Fi 网格 `awdl0`） | **BLE 唤醒休眠 Mac**；完全绕过路由器广播隔离与客户端隔离 |
| **Google Nearby / Quick Share**<br>（开源：`google/nearby`） | **BLE 广播** + **mDNS**（`_FC9F5ED42C8A._tcp`）+ Google 账号凭证 | **Bandwidth Upgrade（带宽升级）**：先走 BLE/经典蓝牙建控制通道，再后台协商热切至 **Wi-Fi LAN / Wi-Fi Direct** | 先用最稳、最不易被防火墙拦的低速通道完成认证，再无缝升速传大文件 |
| **华为超级终端 / OpenHarmony DSoftBus**<br>（开源：`foundation/communication/dsoftbus`） | **BLE（含 UDID 哈希）** + **CoAP 局域网组播** 并发发现 | 统一 `ConnectionAddr` 抽象，按业务动态切换 WLAN / Wi-Fi P2P / 蓝牙 BR | 发现、认证、组网（LNN）、传输严格分层，底层切换对业务透明 |
| **OPPO 潘塔纳尔 / O+ Connect**<br>（本机实测验证） | **OPPO 云端账号长连接信令**（`443` 实时交换各端最新 IP）+ 系统级 BLE + mDNS | 内置虚拟隧道网卡 `vgate0`（`pantaChannelService.exe`）+ 安装期预置 14 条 `Profile=Any` 入站防火墙白名单 | **账号云端交换最新 IP** + 自带常驻虚拟隧道 + 预放行公用网络防火墙 |

### 2. GitHub 高 Star 开源项目对比

| 项目 | 核心网络策略 | 最值得群星吸收的设计 |
|---|---|---|
| **LocalSend** (`localsend/localsend`) | 主发现用 **UDP 链路本地组播 `224.0.0.167:53317`**，收到后 HTTP/HTTPS 单播回调；组播失效时降级为 **`/24` 子网并发 HTTP 快扫** | 不迷信路由器广播；子网并发快扫在酒店/公司/校园网下立竿见影；谁先扫到谁注册，无单向死锁 |
| **Syncthing** (`syncthing/syncthing`) | 三层模型：**Local Discovery**（广播/组播） + **Global Discovery (`discosrv`)**（HTTPS 轻量地址簿，只交换 IP/端口不传流量） + **TCP/QUIC + 加密盲中继 (`relaysrv`)** | **“地址簿”与“数据面”解耦**：只要有极轻量的加密地址簿，换网/跨网都能立刻拿到对端最新 IP 直连 |
| **Tailscale** (`tailscale/tailscale`) & **Iroh** (`n0-computer/iroh`) | **Magicsock**（单逻辑连接管理多候选端点）+ **DISCO**（带外探测打洞）+ **Happy Eyeballs 并发竞速** + **DERP 加密中继保底** | 绝不串行傻等死 IP 超时；候选地址按优先级并发竞速，谁先通锁谁，后台支持无感热升级 |
| **KDE Connect** (`KDE/kdeconnect-kde`) | 主靠 UDP `1716` 广播（辅以 mDNS / 蓝牙 RFCOMM），对受限 Wi-Fi 兼容最差 | 协议本身简洁成熟（TLS 证书钉扎 + JSON 行协议），但**发现层与拨号层必须自行加固** |

---

## 三、群星新一代多通道发现与建连架构

在保持 **100% 兼容 KDE Connect v8 协议与零第三方运行时依赖** 的前提下，我们对群星的连接内核进行了分层重构：

```mermaid
flowchart TB
  subgraph Discovery["发现层（6 路互补，绝不单押 UDP 广播）"]
    D1["① 网卡绑定 UDP 1716 广播<br/>（逐物理网卡 bind，绕开 VPN 路由）"]
    D2["② 零依赖 mDNS 5353<br/>（_starry._tcp.local，Windows 公用放行）"]
    D3["③ ARP 优先 + /24 1716 并发快扫<br/>（借鉴 LocalSend，防路由器禁广播）"]
    D4["④ BLE v2 加密广播<br/>（24B S2 + 轮换 Nonce，近场带 IP）"]
    D5["⑤ WebDAV 加密地址簿 SP1<br/>（借鉴 Syncthing discosrv / O+ 云信令）"]
    D6["⑥ Tailscale / ADB mDNS / 网关探测<br/>（跨网与热点场景）"]
  end

  subgraph Dial["建连与裁决层（lib/starlink/core.js）"]
    R1["地址清洗与分层排序 rankDialAddrs<br/>同网段 LAN > 同私有段 > Tailscale > 历史"]
    R2["Happy Eyeballs 并发竞速 raceDialDevice<br/>高优立即起跑，低优错峰 120ms，任一成功即止步"]
    R3["延迟双向反拨 + 确定性碰撞裁决 shouldKeepNewLink<br/>破单向防火墙死锁，双端对同一获胜链路收敛一致"]
  end

  subgraph Guard["系统可达性守护与闭环"]
    G1["lib/win.js 防火墙自检<br/>识别 Public + node.exe Inbound Block + UAC 放行"]
    G2["Reach 反哺闭环<br/>星链 LAN 连上后反向 hint 给 reach/clip/UI"]
  end

  D1 & D2 & D3 & D4 & D5 & D6 --> R1 --> R2 --> R3
  R3 --> G2
  G1 -.体检告警 / 一键修复.-> Dial
```

### 核心实现模块清单

| 模块 | 职责与关键实现 |
|---|---|
| [lib/probe.js](file:///d:/android/constellation/lib/probe.js) | 统一网卡卫生：`isVirtualIface()` 过滤 `Radmin VPN`、`vgate0`（及所有 `/32` 隧道）、`WSL/vEthernet`、`Clash/utun`、`APIPA 169.254`、`Fake-IP 198.18`；提供 `broadcastOf()` 与限幅 `/24` 的 `subnetHosts()` |
| [lib/starlink/mdns.js](file:///d:/android/constellation/lib/starlink/mdns.js) | 零依赖 RFC 6762 mDNS 编解码器（支持指针压缩），在 `224.0.0.251:5353` 宣告与发现 `_starry._tcp.local`（PTR/SRV/TXT/A），逐真实网卡 `addMembership` 与 `setMulticastInterface` |
| [lib/starlink/presence.js](file:///d:/android/constellation/lib/starlink/presence.js) | 复用现有 WebDAV 客户端实现 `PresenceBook`：用 `scrypt(beacon.secret)` 派生 AES-256-GCM 密钥，加密读写 `群星/节点/<deviceId>.json.enc`（前缀 `SP1`），按离线 `peerId` 精确 GET（不依赖 `PROPFIND`），24h TTL 自动淘汰旧记录 |
| [lib/starlink/core.js](file:///d:/android/constellation/lib/starlink/core.js) | ① 清洗并排序 `localAddrs()` / `TrustStore.remember()`；② `broadcastTargets()` 逐网卡绑定广播；③ `rankDialAddrs()` + `raceDialDevice()` 实现 Happy Eyeballs 并发竞速；④ 放宽单向 `deviceId` 死锁 + `shouldKeepNewLink()` 确定性碰撞裁决；⑤ `scanLanFallback()` 实现 ARP 优先 + `/24` 有界并发 TCP 1716 快扫 |
| [adapters/link/starlink.js](file:///d:/android/constellation/adapters/link/starlink.js) | 挂载 `PresenceBook` 周期同步、暴露 `scanLan` / `presenceSync` 动作、在 `note()` 暴露 `discovery` 可观测状态、将星链已连 LAN IP 反哺 `hub.hint()` 给 `reach` |
| [lib/win.js](file:///d:/android/constellation/lib/win.js) & [adapters/link/ctl.js](file:///d:/android/constellation/adapters/link/ctl.js) | 新增 `checkFirewall()` / `parseFirewallCheckOutput()` / `fixFirewall()`：在「星枢」Windows 体检中实时检测当前网络分类与 `node.exe` 入站 `Block` 规则，提供标准 UAC 提权一键放行 |

---

## 四、核心工程权衡设计（Trade-offs）

每一项改造都不是“把大厂功能全堆上来”，而是围绕群星 **「个人自托管、零第三方依赖、跨 Win/Mac/Android、极低后台开销」** 的定位做的明确取舍：

### 权衡 1：复用 WebDAV 加密地址簿 vs 自建云端信令/中继服务器
- **备选方案**：像 O+ Connect / Syncthing 那样部署一台公网 VPS 跑 WebSocket 信令与转发中继。
- **我们的选择**：复用用户已配置好的 **WebDAV（Koofr / 坚果云 / Nextcloud / Alist）** 存加密后的极小文件 `群星/节点/<deviceId>.json.enc`（约 200B）。
- **放弃了什么**：放弃了毫秒级云端推送唤醒（WebDAV 是轮询模型，拉取节流 90s，启动或手动刷新时立即拉取），也不承担公网数据中继（公网数据通道仍交给 Tailscale）。
- **为什么这样权衡**：个人生态最怕多维护一台常年在线的公网服务器（域名、续费、TLS、宕机维护）。WebDAV 地址簿只承担“**帮离线设备查最新 IP**”这一个低频动作，AES-256-GCM 端到端加密保证云盘不可见明文，且只按离线 `peerId` 做精准 `GET`，零服务器运维成本。

### 权衡 2：ARP 优先 + 受限 `/24` 并发 TCP 1716 快扫 vs 全网暴力扫描 / 纯被动等待
- **备选方案 A**：纯被动等广播/BLE，路由器一禁广播就失联。
- **备选方案 B**：像传统扫描器一样无条件定时扫整个局域网。
- **我们的选择**：**条件触发 + 两阶段渐进 + 严格子网限幅**：
  1. 仅在 `hasOfflinePaired() === true`（确有已配对设备离线）时触发，全部在线时零扫描流量；
  2. **阶段 1** 先扫本机 ARP 表同网段邻近主机（通常仅 3–10 个 IP，耗时 < 300ms，极度温和）；
  3. **阶段 2** 仅当阶段 1 后仍有离线配对设备，且距上次全扫 ≥ 60 秒时，才对 **前缀 ≥ `/24`（最多 254 台主机）** 的局域网做有界并发（48 路、600ms 超时）TCP `1716` 探活；遇 `/16`、`/8` 企业大网直接跳过，避免触发网管 IDS 告警。
- **为什么这样权衡**：既获得 LocalSend 同款的“禁广播照样 1 秒捞出同网设备”体验，又把网络礼貌度与功耗控制在极低水位。

### 权衡 3：零依赖自实现 RFC 6762 mDNS vs 引入第三方 npm 库 / 只守 UDP 1716
- **备选方案**：引入 `bonjour-service` / `multicast-dns` 等第三方依赖，或继续只依赖 KDE Connect 的 UDP `1716`。
- **我们的选择**：用约 200 行零依赖纯 Node.js 在 [lib/starlink/mdns.js](file:///d:/android/constellation/lib/starlink/mdns.js) 实现最小完备的 `_starry._tcp.local` PTR/SRV/TXT/A 编解码，并与 UDP 1716 并行运行。
- **为什么这样权衡**：遵守中台**零第三方依赖**工程红线；更重要的是实测 Windows 防火墙在 `Public` 模式下自带 `mDNS (UDP-In 5353) = Allow`，且大量屏蔽 `x.x.x.255` 广播的路由器仍放行 `224.0.0.251:5353`。若极端环境下 5353 端口绑定失败，静默降级不影响主流程。

### 权衡 4：延迟双向反拨 + 确定性碰撞裁决 vs 严格单向 `deviceId < peerId`
- **旧设计问题**：严格规定 `deviceId` 小的一方主动连，大的一方永远只被动等——遇到大 ID 端开单向入站防火墙（如 MSI 公用防火墙拦 Mac）直接永久死锁。
- **朴素改法的陷阱**：如果简单放开双边同时互连且新链路无条件踢旧链路，当 A 连 B（L1）与 B 连 A（L2）在几百毫秒内同时建成时，A 会踢掉 L1 留 L2，B 会踢掉 L2 留 L1，导致**双连互杀、两条全断**。
- **我们的选择**：
  1. **错峰发起**：小 ID 立即拨号；大 ID 在收到广播/mDNS 时先让出 0.8–1.5 秒宽限期（或首次 `announce` 后）再主动反拨，95% 场景直接避免碰撞；
  2. **确定性裁决（`shouldKeepNewLink`）**：万一在 3 秒窗口内、同一 `via` 上发生双边并发碰撞，双端统一按同一确定性谓词 `weDialed === (myId < peerId)` 保留**小 ID 发起的那条链路**；跨通道升级（如 `tailscale → lan`）或旧链路已存在 ≥ 3 秒（疑似半开失效重连）则无条件接受新链路。
- **为什么这样权衡**：既 100% 破除了单向防火墙死锁，又在数学上保证并发竞态下两端对唯一存活连接达成一致。

### 权衡 5：Happy Eyeballs 阶梯并发（120ms Stagger）vs 串行尝试 / 全量瞬发
- **备选方案**：串行逐个尝试（6 个旧 IP 最坏卡 30 秒）；或所有历史 IP 零延迟同时发起（浪费远端中继/Tailscale 握手资源）。
- **我们的选择**：`rankDialAddrs()` 将候选地址分为 `0: 同网段 LAN`、`1: 同私有家族`、`2: Tailscale`、`3: 其他历史私有地址`，每个较低层级比最高层级延迟 `120ms` 并发起跑，任一连接成功立刻停止后续拨号，单次 TCP 建连超时从 `5000ms` 压到 `3500ms`。
- **为什么这样权衡**：局域网正常时（~5–15ms 建连）压根不会触发 Tailscale 拨号；局域网死地址时，仅多花 120ms 就立即并发切到 Tailscale，兼顾速度与礼貌。

### 权衡 6：严格清洗虚拟网卡与 Fake-IP vs 保留全部网卡地址
- **旧设计问题**：MSI 同时装着 Radmin VPN（`26.x`）、O+ Connect（`vgate0 172.30.x/32`）、WSL（`172.19/21.x`）、Clash（`198.18.x`），不仅把真实 Wi-Fi IP 挤出 `addrs` 前列，还让 Windows 默认把 `255.255.255.255` 广播发进了 VPN 网卡。
- **我们的选择**：在 [lib/probe.js](file:///d:/android/constellation/lib/probe.js) 和 [lib/starlink/core.js](file:///d:/android/constellation/lib/starlink/core.js) 统一过滤虚拟网卡、`/32` 点对点隧道、APIPA 与 Fake-IP；`localAddrs()` 严格按「真实 LAN → Tailscale」排序；UDP 广播按物理网卡逐张 `bind(0, bindIp)` 发出。
- **边界权衡**：若有用户真的想走自定义非私有 VPN 网段（如 Radmin VPN 互联），仍可通过 `config.json` 的 `starlink.unicast` 手动显式指定，不污染自动发现主路径。

### 权衡 7：BLE v2 24B 对称加密广播（PSK + 轮换 Nonce）vs 明文广播 / 握手协商
- **硬件硬约束**：标准 BLE 广播帧净载荷上限仅 31 字节（去除 Flags 与 Manufacturer 头后仅剩 **24 字节**），不可能跑非对称密钥交换。
- **我们的选择**（[lib/ble-crypto.js](file:///d:/android/constellation/lib/ble-crypto.js) + [BleCrypto.java](file:///d:/android/starry_link/starry_link_v052/src/com/starry/link/core/BleCrypto.java)）：2B 魔数 `"S2"` + 8B 周期轮换随机 Nonce（防被动嗅探固定 MAC 追踪） + 8B 流加密明文（4B IPv4 + 2B TCP Port + 2B 短 ID） + 6B HMAC-SHA256 认证标签，密钥由 `beacon.secret` 派生，零依赖实现 Node / Python / Android / Swift 字节级互通。

### 权衡 8：防火墙自检 + 显式 UAC 授权 vs 静默失败 / 隐式绕过
- **我们的选择**：在 [lib/win.js](file:///d:/android/constellation/lib/win.js) 中主动检测当前真实网络分类与 `node.exe` 入站拦截状态，直接把体检灯变红并写明具体 Wi-Fi 名称与 Block 条数；提供 `ctl.fixWinFirewall` 动作，通过 Windows 标准 `Start-Process -Verb RunAs` 弹出 UAC 由用户亲自确认放行，绝不做任何静默提权或越权操作。

---

## 五、实机验证记录与后续演进

### 1. 本轮实机验证结果（`SZKK_5G`，保持防火墙 Public Block 与 Tailscale 关闭的极限条件下）
- **自动化单测**：`npm test` 全部 **129 / 129 通过**（含新增 [tests/network-discovery.test.js](file:///d:/android/constellation/tests/network-discovery.test.js) 8 组专项用例）。
- **realme Neo8 (`192.168.101.85`)**：中台热重载后**零手动干预自动发现并直连上线**（`starlink.online = true, via = lan`，`reach = 同局域网`，`clip = ok`），再次重启后依然秒级自动重连。
- **OPPO Find X9 Ultra (`192.168.101.88`)**：稳定保持局域网星链在线；`localAddrs()` 已净化为 `["192.168.101.84"]`，彻底清除原先排在前 5 位的 `Radmin VPN / vgate0 / WSL / APIPA` 虚拟地址污染。
- **MacBook Pro (`192.168.101.86`)**：在热重载命中 Mac DarkWake 唤醒窗口时，凭借“放宽单向死锁 + 主动反拨”成功以 MSI 出站直连上了 `192.168.101.86`（`starlink.online = true, via = lan, reach = 同局域网`）；随后 Mac 再次休眠后自然离线。
- **mDNS (`5353`)**：中台 `discovery.mdns = true` 正常监听并宣告 `_starry._tcp.local`。
- **WebDAV 加密地址簿 (`SP1`)**：实机验证时同步捕获并修复了 [lib/koofr.js](file:///d:/android/constellation/lib/koofr.js) 中 `ensureDirs()` 在默认 `baseDir = "群星"` 下误剥离顶层目录 `群星` 的缺陷；修复后在真实 Koofr 上实测 `publish` → `pullPeers` 端到端加密写入/解密闭环通过，中台已自动发布本机地址。
- **Windows 防火墙自检**：`win.checkFirewall()` 实时检出 `SZKK_5G 5` 处于 `Public` 且存在 2 条 `Node.js` 入站 `Block` 规则，并在「星枢」体检中红灯提示、提供标准 UAC 授权放行动作 `ctl.fixWinFirewall`。

### 2. 后续演进（跨端对齐）
1. **安卓端对齐**（`starry_link_v052`）：将本次已验证的「虚拟网卡清洗 + 并发竞速拨号 + 延迟双向反拨 + mDNS (`NsdManager`)」同步下沉到 `LinkManager.java`，并编译安装含 `BleCrypto` v2 的 `StarryLink.apk` 到 X9U 与 Neo8，彻底解决手机↔手机离电脑直连问题；
2. **Mac 端对齐**：同步开启 `PresenceBook` 与 `mDNS`，并利用 BLE 唤醒/监听网络变化事件，在 Mac 唤醒瞬间秒级重连 MSI 与手机。
