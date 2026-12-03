#!/system/bin/sh
# 开机后启动内存管家守护进程
MODDIR=${0%/*}
until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
sleep 20
nohup sh $MODDIR/memd.sh >/dev/null 2>&1 &
nohup sh $MODDIR/wpd.sh >/dev/null 2>&1 &
