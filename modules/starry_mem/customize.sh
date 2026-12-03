mkdir -p /data/adb/starry_mem
[ -f /data/adb/starry_mem/policy.conf ] || cp $MODPATH/policy.default /data/adb/starry_mem/policy.conf
set_perm_recursive $MODPATH 0 0 0755 0755
