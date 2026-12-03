#!/system/bin/sh
MODDIR=${0%/*}
. $MODDIR/common.sh
. $MODDIR/fetch.sh
[ -f $D/log.txt ] && [ $(wc -c < $D/log.txt) -gt 200000 ] && tail -n 400 $D/log.txt > $D/l.tmp && mv $D/l.tmp $D/log.txt
[ -f $CONF ] || cp $MODDIR/config.conf.default $CONF

# 只留一个守护循环：软重启（ksud soft-reboot）不会杀掉上一轮的 service.sh，多个循环会互相抢 tun
o=$(cat $D/svc.pid 2>/dev/null)
if [ -n "$o" ] && [ "$o" != "$$" ] && kill -0 $o 2>/dev/null && grep -q tailscaled_bg /proc/$o/cmdline 2>/dev/null; then
  log "service.sh 已经在跑（$o），这一份退出"; exit 0
fi
echo $$ > $D/svc.pid

until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
log "boot completed"

# binaries (retry while the network comes up)
i=0; until fetch_bins; do i=$((i+1)); [ $i -ge 60 ] && { log "giving up on binaries"; exit 1; }; sleep 30; done

start_daemon() {
  . $CONF
  set -- --statedir=$D/state --socket=$SOCK --port=41641 --no-logs-no-support
  if [ "$MODE" = tun ]; then set -- "$@" --tun=tailscale0
  else set -- "$@" --tun=userspace-networking --socks5-server=$SOCKS --outbound-http-proxy-listen=$HTTP_PROXY_LISTEN; fi
  # 清掉残留的 tailscaled（旧进程占着 tailscale0 会让新的起不来：device or resource busy）
  for p in $(pidof tailscaled); do kill $p 2>/dev/null; done
  i=0; while pidof tailscaled >/dev/null && [ $i -lt 10 ]; do sleep 1; i=$((i+1)); done
  for p in $(pidof tailscaled); do kill -9 $p 2>/dev/null; done
  rm -f $SOCK
  HOME=$D TS_LOGS_DIR=$D/logs nohup $BIN/tailscaled "$@" >> $D/daemon.log 2>&1 &
  echo $! > $D/pid
  echo $MODE > $D/mode; log "tailscaled started pid=$! mode=$MODE"
  i=0; while [ ! -S $SOCK ] && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done
  # Android has no usable resolv.conf/iptables for tailscale: never touch system DNS or firewall
  args="--hostname=$TS_HOSTNAME --accept-dns=false"
  [ "$MODE" = tun ] && args="$args --netfilter-mode=off"
  [ "$MODE" = tun ] && sync_main   # 先把出口路由备好，tailscaled 才连得上控制服务器
  # 开机时网络还没就绪，tailscale set 可能一直卡住 → 最多等 20 秒，绝不拖住后面的守护循环
  $BB timeout 20 $BIN/tailscale --socket=$SOCK set $args >> $D/log.txt 2>&1 || log "tailscale set 超时/失败（不影响运行，下一轮会再同步路由）"
  CUR_MODE=$MODE
  [ "$CUR_MODE" = tun ] && sync_main
}

# tun mode: tailscaled marks its own packets (fwmark 0x80000) and sends them via "lookup main", with an
# "unreachable" rule behind it. Android keeps per-network tables and leaves main empty, so tailscaled could
# not reach anything. Mirror the current default network's default route into main (only marked tailscaled
# packets use it); tailscaled restores its rules if deleted, so we feed them instead of fighting them.
# App traffic: only 100.64.0.0/10 is pulled into tailscale0 by rule 5270 / table 52; everything else
# keeps following Android's own rules (your VPN / Wi-Fi / mobile data).
sync_main() {
  for v in -4 -6; do
    t=$($IP $v rule | grep 'fwmark 0x0/0xffff iif lo lookup' | awk '{print $NF}' | tail -1)
    r=$([ -n "$t" ] && $IP $v route show table $t | grep -m1 '^default')
    if [ -n "$r" ]; then
      [ "$($IP $v route show table main | grep -m1 "^default" | sed "s/ onlink//; s/ *$//")" = "$(echo "$r" | sed "s/ *$//")" ] || { $IP $v route replace $r onlink table main 2>/dev/null || $IP $v route replace $r table main; log "main default ($v) -> $r"; }
    else
      $IP $v route del default table main 2>/dev/null
    fi
  done
}

# adb over Tailscale: classic adb on a fixed port, reachable ONLY via tailscale0 (and lo), so the PC can
# `adb connect <pad 100.x>:5555` from anywhere. Keys already trusted for wireless debugging are copied into
# adb_keys so no "allow debugging?" prompt appears. Set ADB_TCP= (empty) in config.conf to turn it off.
adb_tcp() {
  [ -n "$ADB_TCP" ] || return 0
  K=/data/misc/adb/adb_keys
  for k in $(grep -ao 'QAAAA[A-Za-z0-9+/=]*' /data/misc/adb/adb_temp_keys.xml 2>/dev/null | sort -u); do
    grep -q "$k" $K 2>/dev/null || echo "$k constellation@tailnet" >> $K
  done
  [ -f $K ] && { chown system:shell $K; chmod 640 $K; chcon u:object_r:adb_keys_file:s0 $K; }
  for T in iptables ip6tables; do
    $T -N TS_ADB 2>/dev/null; $T -F TS_ADB
    $T -A TS_ADB -i lo -j RETURN; $T -A TS_ADB -i tailscale0 -j RETURN; $T -A TS_ADB -j DROP
    $T -C INPUT -p tcp --dport $ADB_TCP -j TS_ADB 2>/dev/null || $T -I INPUT -p tcp --dport $ADB_TCP -j TS_ADB
  done
  if [ "$(getprop service.adb.tcp.port)" != "$ADB_TCP" ] || ! adb_tcp_listening; then
    setprop service.adb.tcp.port $ADB_TCP; setprop ctl.restart adbd
    log "adb tcp on :$ADB_TCP (tailscale0 only)"
  fi
}

# 固定端口有没有真的在听（/proc/net/tcp* 里 LISTEN=0A）
adb_tcp_listening() {
  h=$(printf ':%04X' $ADB_TCP)
  cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v h="$h" '$4=="0A" && substr($2,length($2)-4)==h {f=1} END {exit !f}'
}

# 看门狗：系统开关"无线调试"或换网络时会把 service.adb.tcp.port 改成 -1 并重启 adbd，固定端口就掉了。
# 连续两轮（约 40 秒）都没在听才补回来，避免和系统正在切换时打架；补的时候顺便把防火墙规则和密钥也补齐。
adb_miss=0
adb_tcp_watch() {
  [ -n "$ADB_TCP" ] || return 0
  if [ "$(getprop service.adb.tcp.port)" = "$ADB_TCP" ] && adb_tcp_listening; then adb_miss=0; return 0; fi
  adb_miss=$((adb_miss+1))
  [ $adb_miss -ge 2 ] || return 0
  adb_miss=0; log "adb :$ADB_TCP 掉了（port=$(getprop service.adb.tcp.port)），补回来"; adb_tcp
}

backoff=5
start_daemon
adb_tcp
while true; do
  pid=$(cat $D/pid 2>/dev/null)
  if [ -f $D/restart ]; then rm -f $D/restart; kill $pid 2>/dev/null; sleep 2; log "restart requested"; start_daemon; continue; fi
  if [ -z "$pid" ] || ! kill -0 $pid 2>/dev/null; then
    log "tailscaled died, restarting in ${backoff}s"; sleep $backoff
    [ $backoff -lt 300 ] && backoff=$((backoff*2)); start_daemon; continue
  fi
  backoff=5
  [ "$CUR_MODE" = tun ] && sync_main
  . $CONF; adb_tcp_watch
  [ $(wc -c < $D/daemon.log) -gt 2000000 ] && tail -n 2000 $D/daemon.log > $D/d.tmp && cat $D/d.tmp > $D/daemon.log && rm $D/d.tmp
  sleep 20
done
