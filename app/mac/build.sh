#!/bin/bash
# 编译并安装 群星.app（菜单栏 App）到 ~/Applications，然后打开它。
#   ./app/mac/build.sh            编译 + 安装 + 打开
#   ./app/mac/build.sh --no-open  只编译安装
# 需要：Xcode 命令行工具（xcode-select --install）、Node.js（brew install node）
set -euo pipefail
cd "$(dirname "$0")"
HERE="$(pwd)"
ROOT="$(cd ../.. && pwd)"
APP="$HOME/Applications/群星.app"
BUILD="$HERE/.build"

command -v swiftc >/dev/null || { echo "✗ 没有 swiftc，先运行：xcode-select --install"; exit 1; }
NODE="$(command -v node || true)"
[ -z "$NODE" ] && for c in "$HOME"/.nvm/versions/node/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do [ -x "$c" ] && NODE="$c"; done
[ -z "$NODE" ] && { echo "✗ 没找到 Node.js，先运行：brew install node"; exit 1; }

# 群星音乐是单独的仓库，放在旁边（和 Windows 上 D:\\android\\starry_music 的位置关系一样）
if [ ! -d "$ROOT/../starry_music" ]; then
  echo "→ 克隆群星音乐"
  git clone -q https://github.com/Starry1513/starry_music "$ROOT/../starry_music" || echo "  （没克隆成功，音乐页先关掉）"
fi

echo "→ 配置"
"$NODE" "$HERE/setup-config.js"

# 英语笔记本在本机跑的时候（Windows 不在）要下视频、转写字幕，得往 Python 里装包；
# Homebrew 的 Python 不让直接 pip install，所以建一个虚拟环境（笔记本默认就用 caption/.venv）
if [ ! -x "$ROOT/caption/.venv/bin/python" ]; then
  PY3="$(command -v python3 || true)"
  for c in /opt/homebrew/bin/python3 /usr/local/bin/python3; do [ -x "$c" ] && { PY3="$c"; break; }; done
  if [ -n "$PY3" ]; then
    echo "→ Python 环境（英语笔记本：下视频 / 转写）"
    "$PY3" -m venv "$ROOT/caption/.venv" && "$ROOT/caption/.venv/bin/pip" install -q -U pip yt-dlp imageio-ffmpeg \
      || echo "  （没装成功，第一次用到时笔记本会自己再装）"
  fi
fi

echo "→ 编译"
rm -rf "$BUILD"; mkdir -p "$BUILD"
swiftc -O -swift-version 5 -o "$BUILD/Starry" "$HERE/main.swift" \
  -framework Cocoa -framework WebKit -framework UserNotifications 2>&1 | grep -v "warning:" || true
[ -x "$BUILD/Starry" ] || { echo "✗ 编译失败（上面是错误信息）"; exit 1; }

echo "→ 打包"
C="$BUILD/群星.app/Contents"
mkdir -p "$C/MacOS" "$C/Resources"
cp "$BUILD/Starry" "$C/MacOS/Starry"
cp "$HERE/menubar.png" "$HERE/menubar@2x.png" "$C/Resources/"
printf '%s' "$ROOT" > "$C/Resources/root.txt"
VER="$(cd "$ROOT" && git rev-parse --short HEAD 2>/dev/null || echo dev)"
cat > "$C/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.starry.constellation</string>
  <key>CFBundleName</key><string>群星</string>
  <key>CFBundleDisplayName</key><string>群星</string>
  <key>CFBundleExecutable</key><string>Starry</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.4</string>
  <key>CFBundleVersion</key><string>$VER</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/><key>NSAllowsLocalNetworking</key><true/></dict>
  <key>NSAppleEventsUsageDescription</key><string>群星要读前台 App 和窗口标题（学习统计），以及控制音量、通知。</string>
  <key>NSLocalNetworkUsageDescription</key><string>群星要在局域网里发现并连接你的手机、平板和电脑（星链、LocalSend）。</string>
  <key>NSBluetoothAlwaysUsageDescription</key><string>群星通过低功耗蓝牙接收附近设备广播的局域网 IP，用于跨子网快速直连。</string>
  <key>NSBonjourServices</key><array><string>_localsend._tcp</string><string>_kdeconnect._udp</string></array>
</dict></plist>
EOF

# App 图标：用 ui/icons/starry_512.png 生成 .icns
ICON_SRC="$ROOT/ui/icons/starry_512.png"
if [ -f "$ICON_SRC" ]; then
  SET="$BUILD/AppIcon.iconset"; mkdir -p "$SET"
  for s in 16 32 128 256 512; do
    sips -z $s $s "$ICON_SRC" --out "$SET/icon_${s}x${s}.png" >/dev/null
    d=$((s*2)); [ $d -le 512 ] && sips -z $d $d "$ICON_SRC" --out "$SET/icon_${s}x${s}@2x.png" >/dev/null
  done
  cp "$ICON_SRC" "$SET/icon_512x512@2x.png"
  iconutil -c icns "$SET" -o "$C/Resources/AppIcon.icns" 2>/dev/null || true
fi

# 本地签名（不签的话「辅助功能 / 自动化」权限每次重启都会丢）
codesign --force --deep --sign - "$BUILD/群星.app" >/dev/null 2>&1 || true

echo "→ 安装到 $APP"
pkill -x Starry 2>/dev/null && sleep 1 || true
mkdir -p "$HOME/Applications"
rm -rf "$APP"
cp -R "$BUILD/群星.app" "$APP"

echo
echo "✓ 群星.app 已装好：$APP"
echo "  菜单栏里有星座图标。左键开 / 收面板，右键是菜单（开机自启也在里面）。"
echo
echo "第一次用 macOS 会问几项权限，都点允许："
echo "  · 「群星」想要接受传入的网络连接 → 允许（手机才连得上）"
echo "  · 「群星」想要控制 System Events → 好（学习统计读前台 App）"
echo "  · 系统设置 → 隐私与安全性 → 辅助功能：打开「群星」（读窗口标题）"
if [ "${1:-}" != "--no-open" ]; then open "$APP"; fi
