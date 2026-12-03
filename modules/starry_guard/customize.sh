SKIPUNZIP=0
ui_print "- 群星守护：KDE Connect 常驻 + 只拦截电脑↔平板的 O+ 互联"
ui_print "- 配置：/data/adb/starry_guard/config.conf"
for f in service.sh action.sh uninstall.sh common.sh; do set_perm $MODPATH/$f 0 0 0755; done
