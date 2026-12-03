#!/system/bin/sh
MODDIR=${0%/*}; . $MODDIR/common.sh
L=$MODDIR/disabled_components.txt; [ -f $L ] && C=$(cat $L) || C="$COMPS"
for c in $C; do pm enable "$c" >/dev/null 2>&1; done
for p in $EXTRA_PKGS; do pm enable $p >/dev/null 2>&1; done
settings put global oplus_customize_apk_prescan_switch 1
settings put global verifier_verify_adb_installs 1
settings put global package_verifier_user_consent 1
settings delete global package_verifier_enable
settings delete global upload_apk_enable
