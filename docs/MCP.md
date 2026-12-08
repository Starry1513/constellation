# 星枢 · 群星 MCP 服务器

星枢是群星的设备操控：无线 ADB + 安卓原生 root 操控（无障碍服务 + 后台屏）+ 这个 MCP 接口。

让各类支持 MCP 的 AI（Antigravity、Claude 桌面版、Claude Code、Codex CLI、Cursor、Gemini CLI、手机端 Eta 等）直接操作群星：看设备、读屏幕控件、按文字点击/输入、截屏、跑 adb、调任何群星动作、看学习统计和手机通知。

- 地址：`http://127.0.0.1:8787/mcp`（tailnet 里换成电脑的 100.x 地址；加密版 `https://…:8788/mcp`，自签名证书）
- 口令：`config.json` 里的 `beacon.secret`，放在请求头 `Authorization: Bearer <口令>`
- 本机 Stdio 桥接（推荐，自动读 `config.json` 里的口令，无需把口令写进外部配置文件）：`node D:\android\constellation\lib\mcp-stdio.js`

## 各客户端怎么接

| 客户端 | 配置文件 / 命令 |
|---|---|
| **Antigravity** | `~/.gemini/config/mcp_config.json` 的 `mcpServers.starry` 配置 `node D:\android\constellation\lib\mcp-stdio.js` |
| **Claude 桌面版** | `%APPDATA%\Claude\claude_desktop_config.json` 的 `mcpServers.starry` 配置 `node D:\android\constellation\lib\mcp-stdio.js` |
| **Claude Code CLI** | `claude mcp add --scope user starry -- node D:\android\constellation\lib\mcp-stdio.js`（或 `--transport http` 加 Bearer 头） |
| **Codex CLI** | `codex mcp add starry -- node D:\android\constellation\lib\mcp-stdio.js` |
| **Cursor / Gemini CLI** | 添加 Stdio 服务 `node D:\android\constellation\lib\mcp-stdio.js`，或 HTTP 服务 `http://127.0.0.1:8787/mcp` |
| **手机上的 Eta** | MCP 设置填 `http://<电脑 Tailscale IP>:8787/mcp`，请求头 `Authorization: Bearer <群星口令>` |

### JSON 配置示例（Antigravity / Claude 桌面版 / Cursor 通用）

```json
{
  "mcpServers": {
    "starry": { "command": "node", "args": ["D:\\android\\constellation\\lib\\mcp-stdio.js"] }
  }
}
```

## 工具

| 工具 | 作用 |
|---|---|
| devices | 设备列表和在线情况 |
| device_state | 一台设备的完整状态 |
| adb_shell | 在安卓设备上跑 shell |
| screen_read | 星枢：读屏幕控件文字和坐标（首选，省额度） |
| tap / type_text / press_key / swipe / open_app | 星枢：按文字点、输入、按键、滑动、开 App |
| screenshot | 截屏（读不到控件的界面再用） |
| notifications | 同步过来的手机通知 |
| study_stats | 学习统计（日 / 周） |
| list_actions | 各适配器的动作列表 |
| hub_action | 调任意群星动作 |

## 星链控制走哪条路

1. 星链（群星链接已配对在线，不用 adb）
2. 无线 ADB（adb forward 到手机的 starry_ctl 套接字）
3. 手机上没开「群星 · 星链控制」无障碍 → 退回 adb 的 input / screencap（只能按坐标）
