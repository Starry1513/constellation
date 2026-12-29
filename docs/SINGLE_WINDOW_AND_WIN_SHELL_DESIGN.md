# 群星「单应用独立虚拟屏（单窗当前 App）与 Windows 原生小窗壳」架构设计、业界对比与工程权衡

> 本文记录群星（Constellation）在 **Windows 11 桌面原生壳（`群星.exe`）**、**顶栏悬浮灵动岛（`IslandHud`）** 与 **安卓单应用独立虚拟屏（「单窗当前 App」/ `mirrorApp`）** 上的完整设计、实机排障复盘、大厂与 GitHub 高 Star 开源方案横评，以及群星最终采用的实现方式与核心工程权衡（Trade-offs）。

---

## 一、背景：实机测试暴露的 5 个典型问题与根因

在真实设备（**OPPO Find X9 Ultra / ColorOS Android 17** + **Windows 11 2560×1600 @ 175% HiDPI**）上围绕「单窗当前 App」与 Windows 原生小窗做了全链路实测与抓包/截屏，定位出 **5 个根因**：

| 序号 | 实机现象 | 抓包 / `dumpsys` / `logcat` 实证 | 根本原因 |
|---|---|---|---|
| **1** | 手机前台开着小红书/微信，后台播着群星音乐，点「单窗当前 App」却单窗打开了音乐 App | `GET /api/island` 中 `active.pkg="com.starry.music"`；前端与后端均按 `active.pkg \|\| fgPkg` 顺序取值 | **优先级倒置 + 前端传旧缓存**：Web 面板（`islCmd`）、Windows 灵动岛（`Main.cs`）和 `island.js` 均优先取了后台媒体会话包名，且前端直接传 3 秒前的缓存包名，后端又读 `snapshot(false)` 缓存 |
| **2** | 手机在锁屏或刚切回桌面时点「单窗当前 App」，报错「未识别到当前应用」或弹出黑窗 | `dumpsys window` 返回 `mCurrentFocus=Window{... NotificationShade}`、`mFocusedApp=null`；在桌面时返回 `com.android.launcher/.Launcher`，`scrcpy` 打印 `WARN: Cannot create launch intent for app com.android.launcher` | **前台探测过于脆弱且未过滤系统桌面**：仅查 `dumpsys window` 且只跳过 `com.android.systemui`，既未结合 `dumpsys activity activities` / `recents`，也没拦截无 `LAUNCHER` 入口的系统桌面与辅助透明页（`ClipReadActivity`） |
| **3** | 手机主屏正开着微信 / B站等 `singleTask` 应用，点「单窗当前 App」后电脑端不出画面或黑屏 | `dumpsys activity activities` 显示新建虚拟屏 `Display #10` 为空，目标任务仍停留在主屏 `Display #0` | **Android 多屏任务复用机制**：对已在主屏运行的 `singleTask` / `singleTop` 应用，直接 `am start --display <id>` 在不少 OEM ROM 上会复用到 `Display #0`，导致虚拟屏无 Activity、编码器不出帧 |
| **4** | 手机息屏/待机状态下点单窗，电脑端等很久也没弹窗且没有任何提示 | `logcat` 显示 `DisplayPowerController[display=14] policy=DOZE, dozeState=OFF`，`scrcpy` 窗口保持 `SDL_WINDOW_HIDDEN`（`vis=False`）等待首帧 | **ColorOS 虚拟屏跟随主屏息屏策略**：非系统特权虚拟屏在主屏 `Dozing` 时不会渲染首帧，而原有 `adb.js` 用 `stdio: 'ignore'` 盲起后立刻提示「已打开独立窗口」 |
| **5** | Windows 原生壳实测中出现中台无故热重载、灵动岛图标方角溢色、通知卡片方框按钮、重启偶发撞锁 | 只读扫描 `lib/*.js` 触发 `hub.js` 重启；截图可见 WPF `Border.ClipToBounds` 不按圆角裁切子 `<Image>` | Windows NTFS 元数据触发 `fs.watch` 假 `change`；WPF 圆角裁切需用 `ImageBrush`；`ToastHost` 缺圆角 `ControlTemplate`；旧进程未释放 Mutex 即拉新进程 |

---

## 二、大厂体系与 GitHub 高 Star 开源项目横向对比

### 1. 大厂跨屏单应用与桌面微交互范式

大厂的「手机应用在电脑独立成窗」本质上都建立在 Android **Multi-Display（`VirtualDisplay`）+ `SurfaceFlinger` 离屏合成 + `InputManager` 跨屏事件注入** 之上，但在系统特权与任务调度上各有侧重：

| 大厂体系 | 虚拟屏与任务调度机制 | 优势 | 普通开发者 / 免 Root 生态的边界 |
|---|---|---|---|
| **Microsoft Phone Link（Link to Windows）** | 通过与三星 / OPPO / 荣耀 / 一加等厂商预装的系统级 `Link to Windows Service` 调用 `DisplayManager.createVirtualDisplay()`，为每个打开的手机 App 分配独立虚拟屏并做 **Activity Task Re-parenting**（把任务迁入/迁出虚拟屏），在 Windows 侧以独立 Win32 窗口承载视频流 | 多 App 真正并行、不抢主屏、支持任务栏固定单个手机 App | 依赖厂商系统签名 APK 与深度 ROM 合作，仅限合作机型，且不能在非合作安卓平板/刷机设备上通用 |
| **OPPO 跨屏互联 / O+ Connect（潘塔纳尔）** | 在 ColorOS 框架层深度定制 `OplusMirageDisplaySecureSurfaceManager` 与 `InsensibleVirtualDisplayManager`，允许应用在后台无感虚拟屏渲染（即使主屏息屏也能维持虚拟屏 `state=ON`），支持同时展开多个独立应用窗 | **主屏息屏照常推流**、不打断主屏、与系统剪贴板/文件直连融合度最高 | 强绑定 OPPO / 一加 / 真我生态与官方桌面端，不开放给第三方跨平台（Mac / 自建中台）调度 |
| **华为多屏协同（Multi-Screen Collaboration）** | 基于鸿蒙 / EMUI 分布式软总线（DSoftBus）+ 一主两副（最多 3 个独立窗口）虚拟屏架构，结合平行视界能力动态调整虚拟屏宽高比与 DPI，关闭电脑窗时将任务平滑回迁手机 | 窗口缩放自适应极佳、任务生命周期无损切换 | 仅限华为手机与华为电脑生态闭环 |
| **Apple iPhone Mirroring & Dynamic Island** | 桌面端无边框独立窗口镜像手机，并结合 macOS `NSPanel`（`nonactivatingPanel`）实现顶栏悬浮胶囊与 Handoff 接力；交互克制，绝不抢当前键盘焦点 | 焦点礼仪极佳，悬停即用、移开即隐，零视觉打扰 | 仅限 Apple 生态，且 iPhone 侧仍受单物理屏模型限制（无法同时在电脑和手机各用不同 App） |

### 2. GitHub 高 Star 开源项目横向对比

| 项目 | GitHub 热度 | 核心架构 / 技术栈 | 核心亮点 | 局限与群星吸收 / 避坑点 |
|---|---|---|---|---|
| **[Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)** | ~120k–150k+ Stars | C + SDL + Java `scrcpy-server`（经 ADB 注入 `shell` UID 2000） | **Android 虚拟屏事实标准（v3.0+）**：免 Root 通过 `--new-display=WxH/DPI`、`--start-app=<pkg>`、`--no-vd-destroy-content`、`--no-vd-system-decorations` 直接调用系统隐藏 `DisplayManager` / `SurfaceControl` API，低延迟硬编推流 | 纯 CLI 工具，不知道「手机当前前台是什么 App」，也不会处理 `com.android.launcher` 误传或息屏 `DOZE` 状态提示；`--start-app=+<pkg>` 会强杀原进程。**群星将其作为底层推流引擎，在外层补齐实时前台探测、可启动校验、无损任务迁移与状态提示** |
| **[barry-ran/QtScrcpy](https://github.com/barry-ran/QtScrcpy)** | ~20k+ Stars | C++ / Qt GUI 封装 | 极低开销原生渲染、多机群控、自定义键鼠映射 | 偏重整机投屏与手游映射，缺少与跨端剪贴板/媒体/Handoff/顶栏灵动岛的统一联动 |
| **[viarotel-org/escrcpy](https://github.com/viarotel-org/escrcpy)** | 活跃高星 | Electron + Vue 3 GUI 封装 | 图形化管理 scrcpy 参数、多设备列表与快捷应用启动，开箱即用 | Electron 常驻内存偏重（百 MB 级），偏向“打开大窗口管理投屏”，不符合群星“右下角 297 KB 轻壳 + 顶栏隐身灵动岛随时一甩即用”的定位 |
| **[NetrisTV/ws-scrcpy](https://github.com/NetrisTV/ws-scrcpy)** | 数千 Stars | Node.js + WebSocket + WebCodecs / Broadway 浏览器渲染 | 无需本地安装客户端，浏览器直接看屏控屏 | 浏览器解码延迟与键鼠中文输入体验不如原生 SDL 窗口，且无法在桌面独立弹出无边框应用窗 |
| **[TheBoredTeam/boring.notch](https://github.com/TheBoredTeam/boring.notch)** & **[cjpais/Handy](https://github.com/cjpais/Handy)** | 数千 ~ 44k Stars | SwiftUI `NSPanel` / Tauri 悬浮覆层 | 顶部屏幕边缘利用 **Fitts 定律** 极速触发；`Topmost + NoActivate` 严守不抢焦点红线 | 前者仅限 macOS，后者在 Windows 用独立 WebView 悬浮窗易多开 Chromium 进程且受浏览器右键菜单干扰。**群星在 Windows 采用原生 WPF `IslandHud` 实现顶栏灵动岛，零额外渲染进程且焦点控制像素级精准** |

---

## 三、群星的实现方案

### 1. 「单窗当前 App」端到端闭环架构

```mermaid
flowchart TB
    subgraph Entry["三端入口（点击单窗当前 App 时统一传空 pkg）"]
        E1["Web 灵动岛按钮：ui/index.html islCmd('mirror_app') → pkg=''"]
        E2["Windows 顶栏原生灵动岛：Main.cs / starry.ps1 BtnMirrorCur → pkg=''"]
        E3["快捷应用图标 / 外部 API：显式传入 pkg（如 com.tencent.mm）"]
    end

    subgraph Resolve["实时前台解析与裁决（adapters/plugin/island.js）"]
        R1["单条 ADB Shell 联合采集（约 100ms）：media_session + volume + window + activities + recents"]
        R2["IGNORED_FG_PKGS 黑名单过滤：排除 systemui / 各大 OEM 桌面 / 权限窗 / ClipReadActivity"]
        R3["四级优先级裁决：1 真前台 fgPkg → 2 播放中媒体 → 3 最近用户应用 recentPkg → 4 暂停媒体"]
    end

    subgraph Launch["校验、推流与无损迁移（adapters/link/adb.js）"]
        L1["启动前 3 合 1 体检（约 100ms）：resolve-activity 入口校验 + mWakefulness + 主屏 Task ID"]
        L2["拉起 scrcpy（透传 ADB）：--new-display + --start-app + --no-vd-destroy-content"]
        L3["1.6s 异步巡检无损迁移：若虚拟屏为空且原任务滞留主屏，执行 am display move-stack"]
        L4["桌面窗口置顶：win.bringPidToFront / mac.bringPidToFront"]
    end

    E1 --> R1
    E2 --> R1
    R1 --> R2 --> R3 --> L1
    E3 --> L1
    L1 -- "无 LAUNCHER 入口" --> ERR["直接返回中文错误提示，绝不弹空窗/黑窗"]
    L1 -- "校验通过" --> L2
    L2 --> L3
    L2 --> L4
```

### 2. 「单窗当前 App」关键时序（含已运行应用无损迁移）

```mermaid
sequenceDiagram
    participant U as 用户（PC 顶栏/小窗）
    participant I as island.js
    participant A as adb.js
    participant P as Android 手机（ColorOS）
    participant S as scrcpy 3.3.4

    U->>I: POST /api/island/control { cmd: "mirror_app", pkg: "" }
    I->>P: 单条 adb shell（window + activities + recents + media）
    P-->>I: fgPkg / recentPkg / active media
    I->>I: 优先 fgPkg（不被后台音乐抢占），过滤桌面/系统窗
    I->>A: mirrorApp({ device, pkg, name })
    A->>P: resolve-activity + mWakefulness + 查主屏 Task ID
    alt 无 LAUNCHER 入口（如 com.android.launcher）
        A-->>U: 报错「不是可独立启动的应用」
    else 校验通过
        A->>S: spawn(--new-display, --start-app=pkg, --no-vd-destroy-content, env.ADB)
        A->>U: 返回 toast（若息屏附带「亮屏解锁后画面即刻显示」）
        Note over A,P: 1.6s 后异步巡检（仅亮屏且主屏存在同名任务时）
        A->>P: 检查新建 scrcpy Display 是否有 Activity
        opt 虚拟屏为空（singleTask 滞留 Display #0）
            A->>P: am display move-stack <taskId> <vdId>（无损迁入）
        end
        Note over S,P: 用户关闭电脑单窗时，--no-vd-destroy-content 将 App 平滑回迁手机
    end
```

### 3. Windows 原生桌面壳（`群星.exe`）双形态小窗架构

对标 Mac 版 `app/mac/main.swift → 群星.app`，我们在 Windows 上用 **纯 C# 5 / `.NET Framework 4.8`**（系统自带 `csc.exe` 零外部工具链编译，成品仅 **297 KB**）实现了原生外壳，同时保留 `app/starry.ps1` 作为脚本兜底：

- **右下角磨砂小窗（`GlassForm` + `WebView2`）**：WinForms 宿主 + DWM Win11 亚克力磨砂/圆角 API（`DwmSetWindowAttribute` 20/33/38）+ `mini (380×640)` / `normal (430×760)` / `large (560×880)` 三档自适应 DPI 尺寸 + 失焦自动收起与后台 WebDAV 静默拉取（`win_bg:hide_panel`）。
- **顶部贴边无焦点灵动岛（`IslandHud`）**：WPF 透明窗 + `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`，实测 175% DPI 下顶部居中误差 ≤ `0.5 px`，收起态仅 `136×13` 贴顶把手，悬停展开 `478×92` 深空玻璃卡片（媒体播控 + 双向 Handoff + 单窗直开 + 常用 App 圆角图标 + B站链接胶囊 + 录音拖放），全程不抢当前窗口键盘焦点。
- **深空玻璃交互通知卡片（`ToastHost`）**：消费 `data/toast.jsonl`，支持配对接受/拒绝、LocalSend 接收/拒收与点击直达，离屏排版后 `140ms` 淡入右下角，采用 `ToastPillBtn` 胶囊按钮。
- **单实例与无感重启**：`Local\StarryConstellationApp` 互斥锁防止多开，二次双击 119ms 内退出并唤醒已有小窗；`app.cmd` 重启时先 `Dispose()` 释放互斥锁再以 `--restarting` 拉起新实例，彻底消除撞锁竞争。

### 4. 核心代码落点清单

| 模块 | 文件路径 | 核心改动与职责 |
|---|---|---|
| 前台识别与单窗调度 | [adapters/plugin/island.js](file:///D:/android/constellation/adapters/plugin/island.js) | `IGNORED_FG_PKGS`、联合 `parseForegroundPkg(fgTxt, actTxt)` 与 `parseRecentPkg(recTxt)`、`_readDevice` 单条 shell 采集、`mirror_app` 实时重读与真前台优先裁决 |
| 虚拟屏启动与无损迁移 | [adapters/link/adb.js](file:///D:/android/constellation/adapters/link/adb.js) | `mirrorApp` 启动前 3 合 1 体检（`resolve-activity` / `mWakefulness` / `Task ID`）、透传 `ADB` 环境变量、`--no-vd-destroy-content`、1.6s `am display move-stack` 无损迁入 |
| 外部进程启动器 | [lib/run.js](file:///D:/android/constellation/lib/run.js) | `launch(file, args, cwd, env)` 支持透传自定义环境变量 |
| Windows 平台适配层 | [lib/win.js](file:///D:/android/constellation/lib/win.js) | UIAutomation 浏览器标签读取（Handoff）、`bringPidToFront` 窗口置顶、安全 `rundll32` 打开 URL、托盘交互通知队列、Windows 权限体检与系统设置直达 |
| Windows 原生桌面壳 | [app/win/Main.cs](file:///D:/android/constellation/app/win/Main.cs) | `群星.exe` 源码：`GlassForm` + `IslandHud`（`ImageBrush` 抗锯齿圆角、`BtnMirrorCur` 传空 `pkg`）+ `ToastHost`（`ToastPillBtn` 胶囊）+ `AssemblyResolve` + Mutex 无感重启 |
| PowerShell 兜底壳 | [app/starry.ps1](file:///D:/android/constellation/app/starry.ps1) | 与 `Main.cs` 保持功能与视觉 1:1 同步 |
| Web 面板灵动岛 | [ui/index.html](file:///D:/android/constellation/ui/index.html) | `islCmd('mirror_app')` 无显式覆写时传空 `pkg` 走实时探测；`#isl-fg-hint` 支持 `当前 xxx / 最近 xxx` 展示 |
| 热重载稳定性保护 | [hub.js](file:///D:/android/constellation/hub.js) | `fs.watch` 维护 `mtimeMs:size` 签名表，过滤 Windows NTFS 访问时间/扫描触发的假 `change` 重启 |
| 自动化回归测试 | [tests/handoff-island.test.js](file:///D:/android/constellation/tests/handoff-island.test.js) & [tests/win-adapt.test.js](file:///D:/android/constellation/tests/win-adapt.test.js) | 覆盖后台音乐防抢占、桌面/锁屏过滤、最近应用回退、Windows 适配与 `群星.exe` 关键不变量 |

---

## 四、关键工程权衡（Trade-offs）全记录

| 决策点 | 备选方案 A | 群星选择（方案 B） | 权衡理由与取舍 |
|---|---|---|---|
| **1. 已运行 App 的单窗迁移策略** | 统一传 `scrcpy --start-app=+<pkg>`（`+` 前缀会先 `am force-stop` 再冷启动） | **默认不强杀**；加上 `--no-vd-destroy-content`，并在 1.6s 后若虚拟屏仍为空时调用 `am display move-stack <taskId> <vdId>` 无损迁入 | **用户体验第一**：点击「单窗当前 App」时用户往往正在微信打字、看 B 站视频或浏览帖子，强杀进程会直接丢草稿、断进度；`move-stack` 保留完整内存态，且关窗时自动把 App 迁回手机。代价是极少数老 ROM 不支持 `move-stack` 时仍需手动在虚拟屏拉起，但绝不破坏用户数据 |
| **2. 前端点击「单窗当前 App」是否传缓存 `pkg`** | 前端直接把当前轮询到的 `ISL_CUR.pkg \|\| fgPkg` 传给后端（0ms 额外等待） | **前端传空 `pkg`（`""`）**，由 `island.js` 实时发起一次 `adb shell` 重读当前前台 | 3 秒轮询间隔足够用户切走 App，更致命的是前端常把后台音乐 `ISL_CUR.pkg` 当成当前应用；实时重读仅增加 ~80–120ms，却能换来 **100% 命中此刻真正在看的 App**，性价比极高 |
| **3. 前台探测范围与过滤策略** | 只查 `dumpsys window`；或维护「允许单窗的应用白名单」 | **单条 shell 合并 3 个信息源**（`window` + `activities` + `recents`）+ **`IGNORED_FG_PKGS` 系统黑名单** + `resolve-activity` 启动前兜底校验 | 合并成单条 `adb shell` 避免 3 次进程/通道往返开销；用黑名单而非白名单确保任意小众 App（如盒马、Outlook、学习软件）都能单窗打开，同时用 `resolve-activity` 兜底拦住所有不可启动系统包 |
| **4. 手机息屏（`DOZE`）时的处理** | 自动发 `KEYCODE_WAKEUP` 点亮手机屏幕，或静默失败 | **不擅自亮屏/干预物理机**，正常拉起 `scrcpy` 并在 Toast 中明确提示「手机当前息屏，亮屏解锁后画面即刻显示」 | 非系统特权虚拟屏在 ColorOS 锁屏态下受 `policy=DOZE` 限制无法越过锁屏渲染；擅自点亮手机在夜间或开会时突兀且仍过不了锁屏密码，明确告知状态比黑盒等待体验更好 |
| **5. Windows 桌面外壳技术栈** | Electron（~150MB）/ Tauri（需 Rust 工具链）/ 纯 PowerShell 脚本（启动慢、任务管理器只显示 `powershell.exe`） | **原生 C# 5 / `.NET Framework 4.8` 单文件 `群星.exe`（297 KB）** + 动态 `AssemblyResolve` 加载现有 `app/webview2/` + 保留 `hub.js` 热重载 | 零额外运行时与编译依赖（Windows 10/11 原生内置 `.NET 4.8` 与 `csc.exe`），支持原生嵌入多分辨率 `starry.ico`、同时混编 WinForms（WebView2 亚克力窗）与 WPF（`WS_EX_NOACTIVATE` 无焦点灵动岛），内存远低于 Electron，且改完前端/Node 代码免重新编译 `.exe` |
| **6. WPF 图标圆角与热重载稳定性** | `Border ClipToBounds="True"` + `<Image>`；原生 `fs.watch` 裸监听 | **`Border.Background = ImageBrush`** 抗锯齿圆角；**`hub.js` 维护 `mtimeMs:size` 签名** | WPF 的 `ClipToBounds` 只做矩形裁切不认 `CornerRadius`，`ImageBrush` 是原生零开销抗锯齿圆角解法；Windows NTFS 在杀软/搜索读文件时会触发 `fs.watch` 假 `change`，签名比对彻底根治中台无故重启，且完全跨平台零依赖 |

---

## 五、后续可演进方向

1. **动态窗口缩放（`--flex-display`）**：待 `scrcpy` 升级至支持 `--flex-display` 的稳定版后，可在 Windows 单窗拖拽改大小时实时同步虚拟屏分辨率与 DPI，体验进一步逼近华为多屏协同。
2. **无 ADB 场景降级提示**：当前单窗依赖 ADB + `scrcpy`；当设备仅星链在线而无线 ADB 离线时，可在弹窗直接附带「一键连无线 ADB」引导按钮，缩短排障路径。
3. **可选「单窗自动唤醒亮屏」开关**：对于放在桌面支架且免密/信任设备解锁的手机，可在设置页提供可选开关，让用户在单窗启动前自动发送一次 `KEYCODE_WAKEUP`。
