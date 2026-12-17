#!/system/bin/sh
# Before system_server starts: if the pairing store lost our saved keys, put the backup back.
D=/data/adb/adb-wifi-keeper
K=/data/misc/adb/adb_temp_keys.xml
B=$D/adb_temp_keys.xml
mkdir -p $D
log() { echo "$(date '+%m-%d %H:%M:%S') [early] $*" >> $D/log.txt; }
if [ -s "$B" ]; then
  need=0
  if [ ! -s "$K" ]; then
    need=1
  else
    for k in $(grep -ao 'QAAAA[A-Za-z0-9+/=]\{40\}' "$B" | sort -u); do
      grep -aq "$k" "$K" || need=1
    done
  fi
  if [ $need = 1 ]; then
    [ -s "$K" ] && cp -p "$K" "$D/replaced-$(date +%Y%m%d%H%M%S).xml"
    cp "$B" "$K"
    chown system:shell "$K"; chmod 600 "$K"; chcon u:object_r:adb_keys_file:s0 "$K"
    log "pairing store was missing keys -> restored from backup"
  fi
fi
