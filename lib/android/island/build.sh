#!/usr/bin/env bash
set -euo pipefail
export PATH="/opt/homebrew/opt/openjdk@17/bin:/opt/homebrew/opt/openjdk/bin:$PATH"

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$DIR/../../.." && pwd)"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
AJAR="$(find "$SDK/platforms" -maxdepth 2 -name android.jar 2>/dev/null | sort -V | tail -n 1)"
BT="$(find "$SDK/build-tools" -maxdepth 1 -mindepth 1 -type d 2>/dev/null | sort -V | tail -n 1)"
AAPT2="$BT/aapt2"
D8="$BT/d8"
ZIPALIGN="$BT/zipalign"
APKSIGNER="$BT/apksigner"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# 准备资源目录（嵌入真实的 B站高清 PNG 图标）
mkdir -p "$TMP/res/drawable-nodpi" "$TMP/gen" "$TMP/classes" "$TMP/dex"
cp "$ROOT/ui/icons/apps/tv.danmaku.bili.png" "$TMP/res/drawable-nodpi/ic_bili.png"

# 1. 编译资源并生成 R.java + 基础资源包
"$AAPT2" compile --dir "$TMP/res" -o "$TMP/res.zip"
"$AAPT2" link \
  -I "$AJAR" \
  --manifest "$DIR/AndroidManifest.xml" \
  --java "$TMP/gen" \
  -o "$TMP/unsigned.apk" \
  "$TMP/res.zip"

# 2. 编译 Java -> DEX
javac --release 11 -cp "$AJAR" -d "$TMP/classes" \
  "$TMP/gen/com/starry/island/R.java" \
  "$DIR/src/com/starry/island/IslandService.java"
"$D8" --min-api 26 --lib "$AJAR" --output "$TMP/dex" $(find "$TMP/classes" -name '*.class')

# 3. 打包 classes.dex -> zipalign -> apksigner
cp "$TMP/dex/classes.dex" "$TMP/classes.dex"
(cd "$TMP" && zip -q -j unsigned.apk classes.dex)
"$ZIPALIGN" -f -p 4 "$TMP/unsigned.apk" "$TMP/aligned.apk"

KEYSTORE="$DIR/debug.keystore"
if [ ! -f "$KEYSTORE" ]; then
  keytool -genkeypair -v -keystore "$KEYSTORE" -storepass android -keypass android \
    -alias starry -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=StarryIsland,O=Constellation,C=CN" >/dev/null 2>&1
fi
OUT="$ROOT/lib/android/starry_island.apk"
"$APKSIGNER" sign --ks "$KEYSTORE" --ks-pass pass:android --key-pass pass:android --out "$OUT" "$TMP/aligned.apk"
rm -f "$OUT.idsig"
ls -lh "$OUT"
