#!/system/bin/sh
# 群星剪贴板补丁 v1.2
# 盯系统日志里的剪贴板事件：
#  ① KDE Connect 想读剪贴板被拒（它在后台）→ 替它打开读取小窗
#  ② 别的 App 写了剪贴板（= 用户复制了东西）→ 拉起「群星链接」自己的透明读取窗，读到就发给已配对设备
# 小窗都开在单独的任务里、不进最近任务、不要动画，不把主界面带到前台
# KDE / 群星链接 自己刚写过剪贴板（别的设备复制过来的）3 秒内不处理
P=org.kde.kdeconnect_tp
A=$P/org.kde.kdeconnect.plugins.clipboard.ClipboardFloatingActivity
L=com.starry.link
LA=$L/.android.ClipReadActivity
FLAGS=0x18810000   # NEW_TASK | MULTIPLE_TASK | EXCLUDE_FROM_RECENTS | NO_ANIMATION
echo $$ > /data/adb/starry_clip.pid
while true; do
  appops set $P WRITE_CLIPBOARD allow 2>/dev/null
  appops set $L WRITE_CLIPBOARD allow 2>/dev/null
  HAVE_L=0; [ -d /data/data/$L ] && HAVE_L=1
  lastw=0; lastl=0; lastm=0
  logcat -T 1 -s ClipboardService:D 2>/dev/null | while read -r l; do
    case "$l" in
      *"op=30 result=true callingPackage=$P"*|*"op=30 result=true callingPackage=$L"*)
        lastw=$(date +%s) ;;
      *"op=30 result=true callingPackage="*)
        [ $HAVE_L = 1 ] || continue
        now=$(date +%s)
        [ $((now - lastw)) -lt 3 ] && continue
        [ $((now - lastm)) -lt 1 ] && continue
        lastm=$now
        ( sleep 0.3; am start -n $LA -f $FLAGS >/dev/null 2>&1 ) & ;;
      *"Denying clipboard access to $P"*)
        now=$(date +%s)
        [ $((now - lastw)) -lt 3 ] && continue
        [ $((now - lastl)) -lt 2 ] && continue
        lastl=$now
        am start -n $A -f $FLAGS >/dev/null 2>&1 ;;
    esac
  done
  sleep 5
done
