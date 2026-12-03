#!/system/bin/sh
# KernelSU「操作」按钮：看状态；没登录就给出登录链接；改过配置就重启守护进程
MODDIR=${0%/*}
. $MODDIR/common.sh
echo "== Tailscale 后台常驻  模式: $MODE  主机名: $TS_HOSTNAME"
pid=$(cat $D/pid 2>/dev/null)
if [ -z "$pid" ] || ! kill -0 $pid 2>/dev/null; then echo "守护进程没在跑（看 $D/log.txt）"; exit 0; fi
if [ "$(cat $D/mode 2>/dev/null)" != "$MODE" ]; then
  touch $D/restart; echo "配置改成了 $MODE 模式，正在重启守护进程，约 30 秒后再点一次「操作」"; exit 0
fi
st=$(ts status --json 2>/dev/null | grep -m1 '"BackendState"' | cut -d'"' -f4)
echo "状态: $st"
if [ "$st" = NeedsLogin ] || [ "$st" = NoState ] || [ "$st" = Stopped ]; then
  args="--hostname=$TS_HOSTNAME --accept-dns=false"; [ "$MODE" = tun ] && args="$args --netfilter-mode=off"
  $BB timeout 15 $BIN/tailscale --socket=$SOCK up $args > $D/up.txt 2>&1
  url=$(grep -o 'https://login.tailscale.com/[^ ]*' $D/up.txt | head -1)
  [ -n "$url" ] && { echo "$url" > $D/login_url.txt; echo "请在任意设备浏览器打开登录："; echo "$url"; } || cat $D/up.txt
else
  rm -f $D/login_url.txt
  echo "本机 IP: $(ts ip -4 2>/dev/null)"; echo; ts status 2>&1 | head -20
  [ "$MODE" = userspace ] && echo && echo "平板 App 访问 tailnet：SOCKS5 $SOCKS / HTTP $HTTP_PROXY_LISTEN"
fi
