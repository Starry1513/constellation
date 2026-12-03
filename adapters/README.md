# 群星适配器：三层

| 层 | 目录 | 是什么 | 现在有 |
|---|---|---|---|
| 连接 | `link/` | 设备之间怎么连通（像 CC Switch 里的各家接口）：选路、组网、adb、群星链接 | reach、tailscale、adb、starlink、kde（旧，待 starlink 稳定后退役） |
| 服务 | `service/` | 跑在连接上的跨设备能力：剪贴板、传文件、设备详情、内容服务（音乐） | clip、device、stats、music、system、maint |
| 小功能 | `plugin/` | 单机或个人向的功能，不是互联必需，可以随时关 | study、wallpaper、caption、vocab、memory、shine、heal、modules、location（已停用） |

规则：
- 连接层不依赖服务和小功能；服务只依赖连接；小功能可以用前两层，但前两层不能反过来依赖小功能。
- 厂商专属的修补（ColorOS、某台机器）只放在小功能里。
- 加新适配器：放进对应目录，在 config.json 的 `adapters` 里写名字 = true。名字在三层里唯一，中台会自己去三个目录找。
