# shared by service.sh / action.sh / ts
D=/data/adb/tailscale
BIN=$D/bin
SOCK=$D/tailscaled.sock
CONF=$D/config.conf
# KSU 用 ASH_STANDALONE 跑脚本：裸写 ip 会变成 busybox 的 ip，它不认安卓的命名路由表（table wlan0），
# 结果 sync_main 每 20 秒把 main 表的默认路由删掉 → tailscaled 断网。所以一律用系统的 ip
IP=/system/bin/ip
BB=/data/adb/ksu/bin/busybox
[ -x $BB ] || BB=/data/adb/magisk/busybox
mkdir -p $D/state $BIN
log() { echo "$(date '+%m-%d %H:%M:%S') $*" >> $D/log.txt; }
# defaults, overridable in config.conf
MODE=userspace          # userspace = no TUN at all (safest, zero conflict) | tun = real tailscale0 interface
TS_HOSTNAME=oneplus-pad
SOCKS=127.0.0.1:1055    # userspace mode: apps can reach the tailnet through this SOCKS5 / HTTP proxy
HTTP_PROXY_LISTEN=127.0.0.1:1056
ADB_TCP=5555            # adb over Tailscale port (empty = off)
[ -f $CONF ] && . $CONF
ts() { $BIN/tailscale --socket=$SOCK "$@"; }
