#!/system/bin/sh
MODDIR=${0%/*}
until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
sleep 15
nohup sh $MODDIR/clipd.sh >/dev/null 2>&1 &
