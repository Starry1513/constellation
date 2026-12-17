#!/system/bin/sh
D=/data/adb/adb-wifi-keeper
K=/data/misc/adb/adb_temp_keys.xml
B=$D/adb_temp_keys.xml
mkdir -p $D
log() { echo "$(date '+%m-%d %H:%M:%S') $*" >> $D/log.txt; }
# keep the log small
[ -f $D/log.txt ] && [ $(wc -c < $D/log.txt) -gt 200000 ] && tail -n 500 $D/log.txt > $D/log.tmp && mv $D/log.tmp $D/log.txt

until [ "$(getprop sys.boot_completed)" = "1" ]; do sleep 5; done
log "boot completed"

# Pairings never expire (default: forgotten after 7 days without a connection).
settings put global adb_allowed_connection_time 0
settings put global adb_enabled 1

wifi_up() { ip -4 addr show wlan0 2>/dev/null | grep -q 'inet '; }

# Wait for Wi-Fi, then switch wireless debugging off and on once: fixes the "shows ready but refuses" state.
i=0; while ! wifi_up && [ $i -lt 120 ]; do sleep 5; i=$((i+1)); done
sleep 15
settings put global adb_wifi_enabled 0; sleep 3
settings put global adb_wifi_enabled 1; sleep 5
log "wireless debugging restarted, port=$(getprop service.adb.tls.port)"

n=0
while true; do
  # Keep it on whenever Wi-Fi is up (ColorOS/realmeUI turns it off on network changes).
  if wifi_up && [ "$(settings get global adb_wifi_enabled)" != "1" ]; then
    settings put global adb_wifi_enabled 1
    log "was off -> switched wireless debugging back on, port=$(getprop service.adb.tls.port)"
  fi
  # Back up the pairing store every 10 minutes when it holds at least one key.
  if [ $((n % 10)) = 0 ] && [ -s "$K" ] && grep -aq 'QAAAA' "$K"; then
    if ! cmp -s "$K" "$B"; then cp "$K" "$B"; chmod 600 "$B"; log "pairing store backed up"; fi
  fi
  n=$((n+1))
  sleep 60
done
