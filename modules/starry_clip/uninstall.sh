#!/system/bin/sh
kill $(cat /data/adb/starry_clip.pid 2>/dev/null) 2>/dev/null
appops set org.kde.kdeconnect_tp WRITE_CLIPBOARD default
rm -f /data/adb/starry_clip.pid
