#!/system/bin/sh
P=com.mobiletools.systemhelper
L=/data/adb/ban_systemhelper.log
until [ "$(getprop sys.boot_completed)" = 1 ]; do sleep 3; done
sleep 10
uid=$(pm list packages -U -u $P | grep -o 'uid:[0-9]*' | head -1 | cut -d: -f2)
if [ -n "$uid" ]; then
  for t in iptables ip6tables; do
    $t -C OUTPUT -m owner --uid-owner $uid -j REJECT 2>/dev/null || $t -I OUTPUT -m owner --uid-owner $uid -j REJECT
  done
fi
if pm list packages --user 0 | grep -qx "package:$P"; then
  am force-stop $P
  r=$(pm uninstall -k --user 0 $P 2>&1)
  echo "$(date '+%F %T') found again -> uninstall: $r" >> $L
else
  echo "$(date '+%F %T') ok (absent), uid=$uid net blocked" >> $L
fi
