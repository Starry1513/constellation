# 群星「录音转写小窗与顶栏灵动岛」架构设计、业界对比与工程权衡

> 本文记录群星（Constellation）桌面端「录音上传 → Subtitle Edit 自动转写 → 文件夹目录归档」在**小窗与顶栏灵动岛**交互上的设计过程，完整涵盖大厂交互范式、GitHub 高 Star 开源项目横向对比、群星具体实现方案与关键工程权衡。

---

## 一、大厂交互范式与 GitHub 高 Star 同类项目横向对比

在桌面端做“录音/音频转文字 + 快捷入口”，真正的瓶颈从来不是后端模型，而是**窗口焦点管理、拖拽摩擦、进度可见性与结果取用路径**。我们调研了大厂经典范式与 7 个 GitHub 高 Star 开源项目：

### 1. 大厂桌面微交互范式

| 范式来源 | 核心机制 | 解决的痛点 | 群星借鉴点 |
|---|---|---|---|
| **Apple Dynamic Island & Live Activities** | 收起态（微弱呼吸点 + 极简数字）→ 悬停/事件展开态（实时进度条 + 核心动作）→ 完结态（短时弹出结果卡片） | 既不打断当前工作，又能在后台长耗时任务（转写/下载）推进时提供余光感知 | 群星顶栏 `IslandHud` 收起态仅在转写中宽出 `42px` 显示 `转写 64%`，空闲自动缩回 `136×14` 隐身条 |
| **macOS Dropover / Shelf 拖放架** | 窗口设 `Topmost + NoActivate`，拖拽文件经过屏幕边缘/顶部时自动张开目标投放区 | 传统托盘小窗在用户点去资源管理器拖文件时因失焦而消失 | 顶栏 WPF `IslandHud` 开启 `AllowDrop="True"`，拖音频经过屏幕顶部自动展开 `VoiceDropLayer`，松手即转写 |
| **Windows 11 Tray Flyout（托盘弹出窗）** | 右下角点击图标弹出 380–430px 亚克力磨砂工具窗，`Deactivate` 时自动收起 | 轻巧随用随走，但点击系统文件选择器（`OpenFileDialog`）会触发 `Deactivate` 导致小窗瞬间闪退 | 为 `GlassForm` 增加带 3 分钟安全上限的 `pin:on / pin:off` 锁，仅在选文件/拖拽期间临时暂停 `autoHide` |

### 2. GitHub 高 Star 同类项目横向对比

| 项目 | GitHub Stars | 窗口/技术栈 | 核心设计亮点 | 已知局限 / 群星避坑点 |
|---|---|---|---|---|
| [cjpais/Handy](https://github.com/cjpais/Handy) | ~44k | Tauri 2 多入口 WebView (`recording_overlay`) | 严格 `NoActivate + Topmost` 绝不抢键盘焦点；极简三态状态机（Idle / Recording / Transcribing）；音频事件 30 FPS 节流防 WebView 暴涨；高赞社区提案支持闲置态直接点击 | Windows 独立 WebView2 悬浮窗容易误弹浏览器右键菜单、多屏错位且多开一套 Chromium 渲染进程占内存。**群星用原生 WPF `IslandHud` 实现顶栏浮岛，内存与焦点控制更稳** |
| [chidiwilliams/buzz](https://github.com/chidiwilliams/buzz) | ~23.7k | PyQt 桌面窗 + 任务队列 | 音频文件队列与实时转写并存；清晰展示排队数、百分比与多格式导出（SRT/TXT/VTT） | 主窗体偏重，缺少常驻顶栏微提示。群星把 Buzz 的队列状态浓缩进了顶栏灵动岛和窄小窗卡片 |
| [Meetily (`zackriya-solutions/meeting-minutes`)](https://github.com/zackriya-solutions/meeting-minutes) | ~18k–33k | Tauri 置顶无边框浮条 (`alwaysOnTop` Pill) | 浮在会议/浏览器上方，免 Alt-Tab 切回主面板，一眼看进度并支持直达笔记 | 偏重会议实时录制；群星聚焦本地录音文件 + 手机星链分享录音，把完成后的**「复制全文」「打开目录」**直接做到浮岛卡片上 |
| [thewh1teagle/vibe](https://github.com/thewh1teagle/vibe) | ~8.6k | Tauri 单窗 Whisper 客户端 | 首屏即大号拖拽区，无多余层级，转写完一键复制或切格式 | 非常适合作为 **380–430px 托盘窄小窗** 的信息架构参考：隐藏侧栏与次要提示，突出“选/拖文件 → 进度 → 一键复制” |
| [CapsWriter-Offline](https://github.com/HaujetZhao/CapsWriter-Offline) | ~7.1k | Python 托盘常驻 + 拖文件转录 | 极低心智负担：拖音视频文件即自动产出 `.srt` + `.txt` + `.json`；右键托盘一键复制最近结果 | 缺少文件夹分类与可视化目录管理。群星吸收其托盘右键「复制最近转写全文」快捷习惯，并补齐分类归档与 `目录.md` |
| [Beingpax/VoiceInk](https://github.com/Beingpax/VoiceInk) | ~6.7k | 原生 Swift `NSPanel` (`NotchRecorderView` + `MiniRecorderView`) | 顶栏刘海/灵动岛双态视图，内嵌实时字幕预览 + 取消/复制动作 | macOS 独占；群星把同款“顶栏实时转写预览 + 完成直出复制”体验带到了 Windows 原生 WPF 壳 |
| [TheBoredTeam/boring.notch](https://github.com/TheBoredTeam/boring.notch) | 数千+ | 原生 SwiftUI 刘海交互岛 + File Shelf | **把文件直接拖到屏幕顶部灵动岛松手**，天然利用屏幕顶边 Fitts 定律（无限上边界，一甩鼠标即命中） | 纯 macOS 文件暂存架；群星结合 Fitts 定律把顶边投放区直接绑定到 Subtitle Edit 转写队列，拖上去松手就出文字稿 |

---

## 二、群星小窗与灵动岛架构设计

### 1. 端到端数据流与三端入口协同

```mermaid
flowchart LR
    subgraph Desktop["Windows 原生外壳 群星.exe (Main.cs)"]
        I1["顶栏灵动岛 IslandHud<br/>(WPF Topmost + WS_EX_NOACTIVATE + AllowDrop)"]
        I2["托盘磨砂小窗 GlassForm<br/>(WebView2 380-430px + pin:on/off)"]
        I3["托盘右键菜单<br/>(录音转写 / 复制最近全文 / 打开目录)"]
    end

    subgraph Mobile["手机 / 平板 / Mac"]
        M1["手机星链分享音频<br/>(starlink.receiveFile 自动入队)"]
        M2["安卓群星 App / Mac 网页<br/>(/voice 流式上传 + shared.js 透传)"]
    end

    subgraph Hub["群星中台 Node.js (hub.js)"]
        V1["adapters/plugin/voice.js<br/>串行队列 + SE 配置同步 + 目录生成"]
        V2["adapters/plugin/island.js<br/>聚合媒体/接力/voice.hudSnapshot()"]
        V3["lib/mcp.js<br/>voice_list / voice_read / voice_search / voice_update"]
    end

    subgraph Engine["本机 Subtitle Edit v5.2"]
        SE["faster-whisper-xxl.exe (CUDA float16)<br/>+ 内置 ffmpeg.exe 兜底转码"]
    end

    subgraph Disk["本地目录归档 D:\StarryRecordings"]
        D1["分类 / YYYY-MM-DD_HHmm_标题/<br/>音频 + .srt + .txt + .md + meta.json"]
        D2["根目录 目录.md + 分类目录.md + catalog.json"]
    end

    I1 -- "拖入/点选路径\nPOST /api/voice/import-paths\n(仅限 127.0.0.1 零拷贝)" --> V1
    I1 <-- "自适应轮询 GET /api/island\n(闲置 3.15s / 转写中 1.75s)" --> V2
    I2 -- "HTTP 流式上传\nPOST /api/voice/upload" --> V1
    I3 -- "GET /api/voice/hud\n写入系统剪贴板" --> V1
    M1 --> V1
    M2 --> V1
    V1 --> SE --> D1 --> D2
    V1 --> V2
    V1 --> V3
```

### 2. 顶栏灵动岛 `IslandHud` 四态状态机

```mermaid
stateDiagram-v2
    [*] --> IdlePeek: 收起态 136x14 (紫点/媒体色点)
    IdlePeek --> MainExpanded: 鼠标悬停 / 点击 (540x94 媒体+接力+单窗+转写按钮)
    MainExpanded --> IdlePeek: 鼠标移开 750ms 后自动收起

    IdlePeek --> DropZone: 拖入音频文件经过顶栏
    MainExpanded --> DropZone: 拖入音频文件经过顶栏
    DropZone --> VoiceRunning: 松手 -> import-paths 零拷贝入队

    IdlePeek --> VoicePeek: 后台转写启动 (178x14 琥珀点 + 转写 XX%)
    VoicePeek --> VoiceRunning: 鼠标悬停展开 (进度条 + 实时句预览 + 取消/打开页/切媒体)
    VoiceRunning --> VoicePeek: 鼠标移开自动收起

    VoicePeek --> VoiceDonePopup: 转写完成 (isFresh=true 自动展开 9s)
    VoiceRunning --> VoiceDonePopup: 转写完成 (复制全文 / 打开目录 / 查看 / ×)
    VoiceDonePopup --> IdlePeek: 点击 × 或 9s 后收起
```

---

## 三、关键实现细节与 6 项核心工程权衡（Trade-offs）

### 权衡 1：顶栏浮岛用「原生 WPF `IslandHud`」还是「独立 WebView2 窗口」？
- **GitHub 常见写法**：Handy、Meetily、Vibe 均基于 Tauri，把悬浮胶囊做成第二个轻量 HTML/React 窗口（多入口 WebView）。
- **群星选择**：继续扩展 [Main.cs](file:///d:/android/constellation/app/win/Main.cs) 里已有的原生 WPF `IslandHud`（`WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` + `AllowDrop="True"`）。
- **权衡依据**：
  1. **零额外内存开销**：不再多拉起一套 WebView2 / Chromium 渲染进程（省 ~80–150MB 常驻内存）；
  2. **原生拖放与剪贴板无沙箱限制**：WPF `DataFormats.FileDrop` 可直接拿到真实本地文件路径，配合 `Clipboard.SetText` 零延迟复制；同时彻底规避 Handy 在 Windows 上遇到的 WebView2 悬浮窗误弹右键菜单、失焦闪烁问题；
  3. **代价与取舍**：WPF XAML 样式不如 CSS 灵活，C# 5 语法也略显啰嗦；因此我们在 `IslandHud` 里只放最核心的 4 个高频动作（拖入转写、看实时进度、完结一键复制、打开目录），把分类编辑、全文检索、音文联动播放留给 WebView2 里的 [voice.html](file:///d:/android/constellation/ui/voice.html)，**原生壳抓效率、Web 抓交互密度**。

### 权衡 2：拖拽音频走「本机路径零拷贝 `import-paths`」还是「HTTP 二进制流上传」？
- **问题**：用户一次拖入 1 小时的 WAV/MP4 录音可能达到 300MB–1GB。如果 C# 壳把文件读进内存再 HTTP POST 给本机 `127.0.0.1:8787`，既占内存又慢。
- **群星选择**：双轨制 ——
  - 跨设备（手机/平板/Mac/浏览器）走流式 `POST /api/voice/upload`（边收边写盘，上限 2GB）；
  - 本机原生顶栏灵动岛拖入/点选文件走 `POST /api/voice/import-paths`，由 Node 直接校验并复制到归档目录，毫秒级入队。
- **安全边界**：`importLocalPaths()` 在服务端严格校验 `req.socket.remoteAddress` 必须为 `127.0.0.1` 或 `::1`，且只接受白名单音视频扩展名（`AUDIO_EXT`），杜绝局域网/Tailscale 远端探测本机任意文件。

### 权衡 3：直接调 Subtitle Edit 底层 `faster-whisper-xxl.exe` 还是拉起 `SubtitleEdit.exe` GUI？
- **实测依据**：查看本机 `D:\coding\Subtitle Edit\tools-log.txt` 与 `Settings.json` 证实，Subtitle Edit v5.2 的 Audio-to-Text 本质就是调用同目录下的 `Purfview-Faster-Whisper-XXL\faster-whisper-xxl.exe`，且本机 GPU 必须带 `--compute_type float16`（缺失会抛 `CUBLAS_STATUS_NOT_SUPPORTED`）。
- **群星选择**：
  - 自动读取 SE 的 `Settings.json` 继承模型/语言/CLI 参数，静默调用 `faster-whisper-xxl.exe --output_format srt txt json --beep_off`，**绝不弹出黑框或打断当前窗口**；
  - 实测发现 `faster-whisper-xxl.exe` 的 `-f txt` 会在每行前带 `[00:00.000 --> 00:05.360]` 时间戳，因此我们在 `voice.js` 中优先用解析后的 `.srt` 生成**纯净无时间戳的 `.txt`**（方便直接粘贴进文档或喂给 AI），保留 `.srt` 给时间轴与 Subtitle Edit 校对，`.md` 同时带 YAML Frontmatter 与可读时间戳；
  - **实机避坑（Windows CUDA 退出码 `0xC0000409`）**：真机长音频测试发现，Purfview `faster-whisper-xxl.exe` 在完成转写、输出 `Operation finished in: ...` 并写完 `.srt`/`.txt` 后，进程退出卸载 CUDA/CTranslate2 DLL 时偶发返回 `3221226505`（`0xC0000409`）。参照 Subtitle Edit 自身策略，`voice.js` 在子进程结束后**先检验产物文件（`.srt`/`.txt`）是否有效落盘**，有效即直接判定成功，仅在无有效产物且退出码非零时才触发 `ffmpeg` 16kHz WAV 兜底重试；
  - 保留 **「Subtitle Edit 校对」+「重读 .srt 同步」** 双向闭环：需要人工精修时一键拉起 `SubtitleEdit.exe`，保存后一键同步回 `.txt` / `.md` / `目录.md`。

### 权衡 4：托盘小窗 `autoHide` 失焦闪退怎么解？
- **问题**：[Main.cs](file:///d:/android/constellation/app/win/Main.cs) 的托盘小窗（`GlassForm`）默认开启 `autoHide: true`，任何失焦都会立即 `HidePanel()`。当用户在 430px 小窗的 `<iframe src="/voice?embed=1">` 里点「选择音频文件」触发 Windows 系统文件框时，主窗体瞬间失焦消失。
- **群星选择**：引入轻量 `pin:on` / `pin:off` 双向消息协议：
  - `voice.html` 在 `fileIn.click()` 和 `dragenter` 前向父窗发 `postMessage('pin:on', '*')` → `index.html` 透传给 WebView2 `tell('pin:on')` → `Main.cs` 暂停 `Deactivate` 隐藏；
  - 选完文件（`change`）或窗口重获焦点（`focus`）后自动发 `pin:off` 恢复自动隐藏；
  - **兜底保护**：`Main.cs` 为 `_hidePinned` 设了 3 分钟自动过期天花板（`_pinHideUntil`），即使页面异常崩溃也不会导致托盘小窗永远无法自动收起。

### 权衡 5：无手机连接时，灵动岛的录音能力能否独立工作？
- **问题**：原有 `adapters/plugin/island.js` 的 `control()` 一上来就强校验 `if (!adb) / if (!target) throw new Error('没有已连接的安卓设备')`，如果电脑没连手机，灵动岛的按钮就会报错。
- **群星选择**：
  - `island.snapshot()` 无条件聚合 `voice.hudSnapshot()`；
  - `island.control()` 将 `voice_dismiss` / `voice_cancel` / `voice_open_dir` / `voice_open_se` 前置到 ADB 检查之前；
  - 这样哪怕手机完全离线、没开 ADB，单电脑使用群星顶栏灵动岛拖入录音、看进度、复制全文也 100% 可用。

### 权衡 6：灵动岛状态同步选「自适应轮询」还是「新增 SSE 长连接」？
- **权衡**：C# 5 `.NET Framework 4.8` 零第三方库环境下维护独立 SSE 断线重连和缓冲解析会引入额外线程与边界复杂度；而 `StarryApp` 本身已有 350ms 主 UI 定时器与轻量 `AsyncHttp` 线程池。
- **群星选择**：**自适应轮询** —— 闲置时每 9 tick（~3.15s）拉一次 `/api/island`，检测到 `_island.VoiceBusy == true` 时自动加密到每 5 tick（~1.75s），转写结束立刻恢复低频。既保证了进度条与实时句流畅刷新，又保持了 `群星.exe`（297 KB）零依赖的极简可靠。

---

## 四、后续可平滑扩展的方向

1. **本机一键录音（麦克风 / WASAPI 系统内录）**：后续可在顶栏灵动岛 `BtnVoice` 旁增加录制开关，直接调用 SE 自带的 `ffmpeg.exe`（`dshow` / WASAPI）录制线上会议或口述备忘，停录即进入同一条 Subtitle Edit 转写归档流水线。
2. **Mac 桌面壳对等同步**：[main.swift](file:///d:/android/constellation/app/mac/main.swift) 的 `IslandHUD` 同样轮询 `/api/island` 并经 `lib/shared.js` 转发至 Windows 显卡主机，后续可按同等 `NSDraggingDestination` 拖放协议给 Mac 顶栏岛补齐拖音频直传。
