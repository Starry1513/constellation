# 群星 MCP 服务器

让 Claude（桌面版 / Claude Code）直接操作群星：看设备、跑 adb、截屏、调任何群星动作、看学习统计和手机通知。

- 地址：`http://127.0.0.1:8787/mcp`（tailnet 里换成电脑的 100.x 地址；加密版 `https://…:8788/mcp`，自签名证书）
- 口令：`config.json` 里的 `beacon.secret`，放在请求头 `Authorization: Bearer <口令>`

## Claude 桌面版（stdio）

编辑 `%APPDATA%\Claude\claude_desktop_config.json`：

```json
{
  "mcpServers": {
    "starry": { "command": "node", "args": ["D:\\android\\constellation\\lib\\mcp-stdio.js"] }
  }
}
```

桥接脚本会自己从 config.json 读口令，不用写进去。

## Claude Code（HTTP）

```
claude mcp add --transport http starry http://127.0.0.1:8787/mcp --header "Authorization: Bearer <口令>"
```

## 工具

| 工具 | 作用 |
|---|---|
| devices | 设备列表和在线情况 |
| device_state | 一台设备的完整状态 |
| adb_shell | 在安卓设备上跑 shell |
| screen_read | 星链控制：读屏幕控件文字和坐标（首选，省额度） |
| tap / type_text / press_key / swipe / open_app | 星链控制：按文字点、输入、按键、滑动、开 App |
| screenshot | 截屏（读不到控件的界面再用） |
| notifications | 同步过来的手机通知 |
| study_stats | 学习统计（日 / 周） |
| list_actions | 各适配器的动作列表 |
| hub_action | 调任意群星动作 |

## 星链控制走哪条路

1. 星链（群星链接已配对在线，不用 adb）
2. 无线 ADB（adb forward 到手机的 starry_ctl 套接字）
3. 手机上没开「群星 · 星链控制」无障碍 → 退回 adb 的 input / screencap（只能按坐标）
