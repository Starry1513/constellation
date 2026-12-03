# 通道（channels）

一台设备可以有好几条路能连到：内网、Tailscale、ZeroTier、frp 中转……
每台设备在 config.json 里写自己的 `reach` 列表，**按顺序就是优先级**，群星挑第一条通的用。

```json
"reach": [
  { "via": "lan", "host": "auto" },                 // 内网：auto = 自动找（KDE Connect 点名 / Tailscale / adb 广播），不用填 IP
  { "via": "tailscale", "name": "oneplus-pad" },    // Tailscale：name 是 tailnet 里的机器名
  { "via": "zerotier", "host": "10.147.20.5" },     // 任意组网软件：给个地址就行
  { "via": "frp", "host": "vps.example.com", "port": 6001 }  // 端口转发类：探测这个端口
]
```

- 一个 `via` 对应本文件夹里同名的 `.js`；没有同名文件的（zerotier / easytier / frp / ddns …）都走 `host.js`，只要给 `host`（可选 `port` / `ports`）。
- 想接一个需要特殊探测的新软件：新建 `channels/<名字>.js`，导出 `{ label, probe(ch, device, ctx) }`，返回 `{ ok, host, ms }`。
- 其他能力（adb、投屏…）不再写死地址：在设备的 `adb` 里按 via 写目标，例如 `"adb": { "lan": "auto", "tailscale": ":5555" }`，
  群星会按当前能通的通道顺序去连。`":5555"` 表示"这条通道的地址 + 5555 端口"。
