# 群星 Device Mesh API (`v1`)

面向外部工具、脚本、独立小 App、Raycast 扩展与 AI Agent 的**多设备共享统一接口**。
屏蔽底层通道差异（有线 USB / 局域网星链 / 无线 ADB / Tailscale），只暴露 4 条基础管道。

## 鉴权

- **本机访问**（`127.0.0.1`）：免密直连。
- **局域网 / Tailscale 跨设备访问**：任选一种方式即可
  - `Authorization: Bearer <beacon.secret>`
  - `X-Starry-Token: <token>` 或查询参数 `?k=<token>`

---

## 1. 身份与路由（Mesh）

```bash
# 查看所有设备的归一化状态、最优链路、电量、前台应用与可用能力
curl -s http://127.0.0.1:8787/v1/devices

# 查看单台设备
curl -s http://127.0.0.1:8787/v1/devices/neo8
```

## 2. 状态与事件总线（Event Bus · SSE）

```bash
# 按 topic 订阅细粒度实时事件（支持 device, media, clip, notif, all）
curl -N "http://127.0.0.1:8787/v1/events?topics=device,media,clip,notif"
```

事件类型：`device.online` / `device.offline` / `device.app_changed` / `device.battery` / `media.changed` / `clip.changed` / `notif.received`。

## 3. 动作调用（Capability RPC）

```bash
# 自省：列出全部标准能力与参数说明
curl -s http://127.0.0.1:8787/v1/capabilities

# 控制手机媒体播放（暂停/继续）
curl -s -X POST http://127.0.0.1:8787/v1/devices/neo8/invoke \
  -H 'Content-Type: application/json' \
  -d '{"cap":"media.control","args":{"cmd":"play_pause"}}'

# 把文字写入手机剪贴板（target 传 all 可广播全部在线设备）
curl -s -X POST http://127.0.0.1:8787/v1/devices/neo8/invoke \
  -H 'Content-Type: application/json' \
  -d '{"cap":"clip.set","args":{"text":"hello from v1"}}'

# 跨端打开链接
curl -s -X POST http://127.0.0.1:8787/v1/devices/neo8/invoke \
  -H 'Content-Type: application/json' \
  -d '{"cap":"url.open","args":{"url":"https://www.bilibili.com"}}'
```

## 4. 数据流通道（Stream / Blob）

```bash
# 直接获取设备实时画面（原生 JPEG/PNG 二进制，响应头含 X-Starry-Via）
curl -s "http://127.0.0.1:8787/v1/devices/neo8/screen?width=900" -o screen.jpg

# 直接推送任意二进制文件到设备（星链优先，自动回落 ADB /sdcard/Download）
curl -s -X POST "http://127.0.0.1:8787/v1/devices/neo8/files?name=demo.txt" \
  --data-binary @demo.txt
```
