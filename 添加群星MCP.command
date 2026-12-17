#!/bin/zsh -l
# 把群星的 MCP 接口加进这台 Mac 的 Claude Code（用户级：在哪个目录开 Claude Code 都能用）
cd "$HOME/coding/constellation" || exit 1
NODE="$(command -v node)"
if ! command -v claude >/dev/null; then echo "✗ 没找到 claude 命令（Claude Code 没装或不在 PATH 里）"; read "?按回车关闭"; exit 1; fi
if [ -z "$NODE" ]; then echo "✗ 没找到 node"; read "?按回车关闭"; exit 1; fi
claude mcp remove starry -s user >/dev/null 2>&1
claude mcp add -s user starry -- "$NODE" "$HOME/coding/constellation/lib/mcp-stdio.js"
echo; echo "—— 检查 ——"
claude mcp list 2>&1 | grep -i starry
echo; read "?完成，按回车关闭"
