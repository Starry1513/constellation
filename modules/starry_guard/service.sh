#!/system/bin/sh
MODDIR=${0%/*}
. $MODDIR/common.sh
[ -f $D/log.txt ] && [ $(wc -c < $D/log.txt) -gt 200000 ] && tail -n 300 $D/log.txt > $D/l.tmp && mv $D/l.tmp $D/log.txt
until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
sleep 15
log "开机"

kde_prep() {   # 有些权限/白名单开机会被系统重置，每次开机补一遍
  cmd appops set $KDE RUN_ANY_IN_BACKGROUND allow; cmd appops set $KDE RUN_IN_BACKGROUND allow
  cmd appops set $KDE READ_CLIPBOARD allow 2>/dev/null; pm grant $KDE android.permission.READ_LOGS 2>/dev/null
  dumpsys deviceidle whitelist +$KDE >/dev/null 2>&1
  for c in notifications.NotificationReceiver mpris.MprisMediaNotificationReceiver; do
    cmd notification allow_listener $KDE/org.kde.kdeconnect.plugins.$c >/dev/null 2>&1
  done
}
# 进程在不代表 KDE 在干活：开机后常常只有无障碍/通知服务把进程挂着，真正联网的 BackgroundService 没起来
kde_alive() { dumpsys activity services $KDE/org.kde.kdeconnect.BackgroundService 2>/dev/null | grep -q ServiceRecord; }
kde_wake() {
  # root 直接起前台服务，不弹界面（Android 15 不让广播在后台起前台服务，所以旧的"开机广播"法不灵了）
  am start-foreground-service -n $KDE/org.kde.kdeconnect.BackgroundService >/dev/null 2>&1
  sleep 4; kde_alive && { log "KDE Connect 后台服务已拉起"; return; }
  am broadcast -a android.intent.action.BOOT_COMPLETED -f 0x01000000 -n $KDE/org.kde.kdeconnect.KdeConnectBroadcastReceiver >/dev/null 2>&1
  sleep 4; kde_alive && log "KDE Connect 已拉起（开机广播）" || log "KDE Connect 拉不起来"
}
CUR=""
apply_block() {
  if [ "$OPLUS_BLOCK" != 1 ]; then
    for T in iptables ip6tables; do $T -F STARRY_OPLUS 2>/dev/null; done; CUR=""; return
  fi
  U=$(uids | tr '\n' ' '); P=$(pc_ips | sort -u | tr '\n' ' ')
  [ "$U|$P" = "$CUR" ] && return
  CUR="$U|$P"
  for T in iptables ip6tables; do
    $T -N STARRY_OPLUS 2>/dev/null; $T -F STARRY_OPLUS
    $T -C OUTPUT -j STARRY_OPLUS 2>/dev/null || $T -I OUTPUT -j STARRY_OPLUS
  done
  for u in $U; do for ip in $P; do
    case $ip in *:*) T=ip6tables;; *) T=iptables;; esac
    $T -A STARRY_OPLUS -m owner --uid-owner $u -d $ip -j REJECT
  done; done
  log "拦截电脑 O+：组件 uid [$U] → 电脑 [$P]"

}

[ "$KDE_KEEP" = 1 ] && kde_prep
n=0
while true; do
  . $D/config.conf
  if [ -f $D/reload ]; then rm -f $D/reload; CUR=""; [ "$KDE_KEEP" = 1 ] && kde_prep; fi
  apply_block
  if [ "$KDE_KEEP" = 1 ]; then
    kde_alive || kde_wake
    for p in $(pidof $KDE); do echo -800 > /proc/$p/oom_score_adj 2>/dev/null; done
  fi
  n=$((n+1)); sleep 30
done
