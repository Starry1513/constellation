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
| screenshot | 截屏（PNG） |
| notifications | 同步过来的手机通知 |
| study_stats | 学习统计（日 / 周） |
| list_actions | 各适配器的动作列表 |
| hub_action | 调任意群星动作 |
