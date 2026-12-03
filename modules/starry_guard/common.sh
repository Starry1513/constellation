D=/data/adb/starry_guard
mkdir -p $D
[ -f $D/config.conf ] || cp ${MODDIR}/config.conf.default $D/config.conf
. $D/config.conf
KDE=org.kde.kdeconnect_tp
log() { echo "$(date '+%m-%d %H:%M:%S') $*" >> $D/log.txt; }
uids() { for p in $OPLUS_PKGS; do stat -c %u /data/data/$p 2>/dev/null; done | sort -u; }
# 电脑的地址：配置里写死的 + 从 Tailscale 状态里自动找到的局域网 IP
pc_ips() {
  for ip in $PC_IPS; do echo $ip; done
  TS=/data/adb/modules/tailscaled_bg/ts
  [ -f $TS ] && sh $TS status --json 2>/dev/null | tr -d ' \n' | sed 's/"HostName":/\n&/g' | grep "^\"HostName\":\"$PC_TS_NAME\"" |
    grep -oE '"(192\.168|10)\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+' | tr -d '"' | cut -d: -f1
  # 电脑是唯一通过 adb 连平板的设备：adbd 连接的对端就是电脑的局域网 IP（记下来，adb 没连时也能用）
  a=$(ss -tnp 2>/dev/null | grep '"adbd"' | awk '{print $5}' | sed 's/^\[::ffff://; s/\]:.*//; s/:[0-9]*$//' | grep -E '^(192\.168|10)\.' | sort -u)
  [ -n "$a" ] && echo "$a" > $D/pc_lan
  [ -f $D/pc_lan ] && cat $D/pc_lan
}
