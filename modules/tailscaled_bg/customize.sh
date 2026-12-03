SKIPUNZIP=0
ui_print "- Tailscale 后台常驻：root 守护进程，不占安卓 VPN 通道"
ui_print "- 配置：/data/adb/tailscale/config.conf（默认 userspace 零冲突模式）"
ui_print "- 装好后重启，再点本模块的「操作」按钮拿登录链接"
for f in service.sh action.sh ts uninstall.sh; do set_perm $MODPATH/$f 0 0 0755; done
[ -d $MODPATH/bin ] && set_perm_recursive $MODPATH/bin 0 0 0755 0755
