#!/system/bin/sh
MODDIR=${0%/*}; . $MODDIR/common.sh
echo "== 安装检测"
settings put global oplus_customize_apk_prescan_switch 0
settings put global package_verifier_enable 0
settings put global verifier_verify_adb_installs 0
settings put global package_verifier_user_consent -1
settings put global upload_apk_enable 0
echo "  预扫描=$(settings get global oplus_customize_apk_prescan_switch) 验证=$(settings get global package_verifier_enable)"
echo "== 手机管家查毒组件"
ok=0; fail=0
# 固定清单 + 动态找新版本里的同类组件
ALL=$( { echo "$COMPS"; dumpsys package $PM | grep -oE "$PM/[A-Za-z0-9_.\$]+" | grep -iE "virus|riskapp|appscan|RealTimeMonitor"; } | sort -u)
for c in $ALL; do pm disable "$c" >/dev/null 2>&1 && ok=$((ok+1)) || fail=$((fail+1)); done
echo "  已禁用 $ok 个，失败 $fail 个"
echo "$ALL" > $MODDIR/disabled_components.txt
am force-stop $PM
echo "== 整包禁用"
for p in $EXTRA_PKGS; do pm disable-user --user 0 $p >/dev/null 2>&1 && am force-stop $p && echo "  $p 已禁用" || echo "  $p 失败"; done
sed -i "s/^description=.*/description=✅ 已执行 $(date '+%m-%d %H:%M')：查毒组件 $ok 个已关。删除本模块 = 全部恢复。/" $MODDIR/module.prop
echo "完成。不需要重启。"
