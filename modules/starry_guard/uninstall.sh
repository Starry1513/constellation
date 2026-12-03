#!/system/bin/sh
for T in iptables ip6tables; do $T -D OUTPUT -j STARRY_OPLUS 2>/dev/null; $T -F STARRY_OPLUS 2>/dev/null; $T -X STARRY_OPLUS 2>/dev/null; done
