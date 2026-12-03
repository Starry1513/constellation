#!/system/bin/sh
kill $(cat /data/adb/tailscale/pid 2>/dev/null) 2>/dev/null
pkill -f tailscaled_bg/service.sh
for v in -4 -6; do for p in 5210 5230 5250 5270; do ip $v rule del pref $p 2>/dev/null; done; ip $v route del default table main 2>/dev/null; done
# keep /data/adb/tailscale/state so a reinstall stays logged in; delete that folder by hand to forget the node
