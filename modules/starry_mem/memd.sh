#!/system/bin/sh
# 群星内存管家守护进程（root）。只管第三方 App，系统进程不碰。
# 规则文件：/data/adb/starry_mem/policy.conf，每行： 包名 策略 [参数]
#   keep       常驻：加进省电白名单，永远不杀
#   normal     正常：不管（并撤掉之前加过的限制）
#   limit      限制后台：后台不让跑任务（appops RUN_ANY_IN_BACKGROUND ignore）
#   leave N    离开 N 分钟就关：不在前台超过 N 分钟，把它所有进程都杀掉
#   cap X      超过 X MB 就关：在后台、而且占用超过 X MB 时杀掉
#   off        彻底关：挂起（点开会提示已暂停）+ 有进程就杀，直到改回别的策略
# 注意：平板装了保活类 LSPosed 模块，am force-stop 会被立刻拉起，所以这里用 kill -9。
D=/data/adb/starry_mem
mkdir -p $D
P=$D/policy.conf; S=$D/status.json; L=$D/log.txt; ST=$D/state
[ -f $P ] || touch $P
echo $$ > $D/pid
log() { echo "$(date '+%m-%d %H:%M:%S') $*" >> $L; [ $(wc -l < $L) -gt 400 ] && tail -200 $L > $L.t && mv $L.t $L; }
log "启动 pid=$$"
applied=""
fg_pkg() { dumpsys activity activities 2>/dev/null | grep -m1 -E "topResumedActivity|mResumedActivity" | sed -E 's/.* u0 ([^/ ]+)\/.*/\1/'; }
killall_pkg() {  # $1 包名 → 杀掉它的所有进程（用本轮的进程表），返回杀了几个
  n=0
  for pid in $(awk -v p="$1" '$4==p || index($4, p":")==1 {print $1}' $D/ps.t); do kill -9 $pid 2>/dev/null && n=$((n+1)); done
  echo $n
}
apply_once() {  # 策略变了才做一次的设置
  pkg=$1; pol=$2
  case "$pol" in
    keep)  cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow; pm unsuspend $pkg >/dev/null 2>&1; dumpsys deviceidle whitelist +$pkg >/dev/null;;
    normal) cmd appops set $pkg RUN_ANY_IN_BACKGROUND allow; pm unsuspend $pkg >/dev/null 2>&1;;
    limit|leave|cap) cmd appops set $pkg RUN_ANY_IN_BACKGROUND ignore; pm unsuspend $pkg >/dev/null 2>&1; dumpsys deviceidle whitelist -$pkg >/dev/null 2>&1;;
    off)   cmd appops set $pkg RUN_ANY_IN_BACKGROUND ignore; dumpsys deviceidle whitelist -$pkg >/dev/null 2>&1; pm suspend $pkg >/dev/null 2>&1;;
  esac
}
mkdir -p $ST
tick=0
while true; do
  now=$(date +%s); fg=$(fg_pkg)
  ps -A -o PID,UID,RSS,NAME 2>/dev/null | awk '$2 ~ /^u0_a|^[0-9]+$/ && ($2 ~ /^u0_a/ || $2+0 >= 10000)' > $D/ps.t
  [ -n "$fg" ] && echo $now > "$ST/fg_$fg"
  sig=$(md5sum $P 2>/dev/null | cut -c1-32)
  if [ "$sig" != "$applied" ]; then
    while read -r pkg pol arg; do case "$pkg" in ''|\#*) continue;; esac; apply_once $pkg $pol; done < $P
    applied=$sig; log "规则已应用"
  fi
  # 每 15 秒：执行 leave / off
  while read -r pkg pol arg; do
    case "$pkg" in ''|\#*) continue;; esac
    [ "$pkg" = "$fg" ] && continue
    case "$pol" in
      off) k=$(killall_pkg $pkg); [ "$k" -gt 0 ] && log "彻底关 $pkg（杀 $k 个进程）";;
      leave)
        [ -f "$ST/fg_$pkg" ] || echo $now > "$ST/fg_$pkg"     # 第一次见到：从现在开始算，不立刻杀
        last=$(cat "$ST/fg_$pkg" 2>/dev/null || echo $now); lim=$(( ${arg:-10} * 60 ))
        if [ $((now - last)) -ge $lim ]; then
          k=$(killall_pkg $pkg); [ "$k" -gt 0 ] && log "离开 ${arg:-10} 分钟：关 $pkg（$k 个进程）"
        fi;;
    esac
  done < $P
  # 每 60 秒：按 App 统计内存（RSS，把 包名:子进程 合并），处理 cap，写状态给群星
  if [ $((tick % 4)) -eq 0 ]; then
    [ $((tick % 240)) -eq 0 ] && pm list packages -3 2>/dev/null | cut -d: -f2 > $D/user_pkgs.txt   # 第三方 App 名单（每小时刷新）
    awk '{n=$4; sub(/:.*/,"",n); print n, $3, $4}' $D/ps.t > $D/rss.t; tmp=$D/rss.t
    awk '{s[$1]+=$2; n[$1]++; if(!($1 in p)) p[$1]=""; p[$1]=p[$1] (p[$1]==""?"":"|") $3 "=" int($2/1024)} END{for(k in s) printf "%s %d %d %s\n", k, s[k]/1024, n[k], p[k]}' $tmp | sort -k2 -n -r > $D/apps.txt
    while read -r pkg pol arg; do
      [ "$pol" = "cap" ] || continue; [ "$pkg" = "$fg" ] && continue
      mb=$(awk -v p=$pkg '$1==p{print $2}' $D/apps.txt); [ -z "$mb" ] && continue
      [ $mb -gt ${arg:-500} ] && { k=$(killall_pkg $pkg); log "超过 ${arg}MB（${mb}MB）：关 $pkg（$k 个进程）"; }
    done < $P
    mt=$(awk '/MemTotal/{print int($2/1024)}' /proc/meminfo); ma=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
    stt=$(awk '/SwapTotal/{print int($2/1024)}' /proc/meminfo); sf=$(awk '/SwapFree/{print int($2/1024)}' /proc/meminfo)
    temp=$(cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null)
    {
      printf '{"at":%s,"fg":"%s","mem":{"total":%s,"avail":%s,"swapTotal":%s,"swapUsed":%s},"apps":[' $now "$fg" $mt $ma $stt $((stt - sf))
      first=1
      head -70 $D/apps.txt | while read -r pkg mb n procs; do
        pol=$(awk -v p=$pkg '$1==p{print $2" "$3}' $P)
        last=$(cat "$ST/fg_$pkg" 2>/dev/null || echo 0)
        [ $first -eq 1 ] || printf ','; first=0
        grep -qx "$pkg" $D/user_pkgs.txt 2>/dev/null && u=1 || u=0
        printf '{"pkg":"%s","mb":%s,"n":%s,"procs":"%s","policy":"%s","lastFg":%s,"user":%s}' $pkg $mb $n "$procs" "$pol" $last $u
      done
      printf '],"log":"%s"}' "$(tail -12 $L | sed 's/\\/\\\\/g; s/"/\\"/g' | awk '{printf "%s\\n", $0}')"
    } > $S.t && mv $S.t $S
  fi
  tick=$((tick + 1))
  sleep 15
done
