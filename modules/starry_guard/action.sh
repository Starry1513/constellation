#!/system/bin/sh
MODDIR=${0%/*}
. $MODDIR/common.sh
touch $D/reload
echo "== 群星守护"
pid=$(pidof $KDE); echo "KDE Connect：${pid:+运行中 pid $pid}${pid:-没在运行（30 秒内自动拉起）}"
echo "拦截电脑 O+：$([ "$OPLUS_BLOCK" = 1 ] && echo 开 || echo 关)"
echo "  电脑地址：$(pc_ips | sort -u | tr '\n' ' ')"
echo "  规则条数：$(iptables -S STARRY_OPLUS 2>/dev/null | grep -c REJECT)"
echo; echo "最近日志："; tail -6 $D/log.txt
