#!/system/bin/sh
uid=$(pm list packages -U -u com.mobiletools.systemhelper | grep -o 'uid:[0-9]*' | head -1 | cut -d: -f2)
[ -n "$uid" ] && for t in iptables ip6tables; do $t -D OUTPUT -m owner --uid-owner $uid -j REJECT 2>/dev/null; done
