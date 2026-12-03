#!/system/bin/sh
# 群星视频壁纸的 root 助手：读 Wallpaper Engine 手机端下载的壁纸包（.mpkg），给「群星视频壁纸」App 用。
#  · 目录：/sdcard/Android/data/com.starry.wallpaper/files/we/<壁纸id>/ 里放 preview.jpg、project.json、entries.txt
#  · App 想用哪张：写 files/req.txt（内容是壁纸 id）→ 这里把包里的视频原样取出来存成 files/videos/<id>.mp4，
#    再把路径写进 files/current.txt，壁纸会自己换。场景类（实时渲染）壁纸交给电脑渲染（pcreq.txt）。
WE=/data/data/io.wallpaperengine.weclient/files/downloads
APP=/sdcard/Android/data/com.starry.wallpaper/files
OUT=$APP/we; V=$APP/videos; D=/data/adb/starry_mem
mkdir -p $OUT $V
# 文件夹/文件都要归 App 自己的 uid：安卓 11+ 的 Android/data 是直接挂给 App 的，root 建的 drwxr-s--- 目录 App 进不去（壁纸会一直换不上）
L=/data/media/0/Android/data/com.starry.wallpaper/files
fixperm() { O=$(stat -c %u:%g $L 2>/dev/null) && chown -R $O $L/videos $L/current.txt $L/status.txt 2>/dev/null; chmod 2771 $L/videos 2>/dev/null; }
fixperm
echo $$ > $D/wpd.pid
u32() { od -An -tu4 -N4 -j $2 "$1" | tr -d ' '; }
# 解析 mpkg 头：PKGMxxxx + 条目数 + [名字长度 名字 偏移 大小]…，数据区紧跟在头后面
parse() {
  f=$1; o=0
  L=$(u32 $f $o); o=$((o + 4 + L))
  n=$(u32 $f $o); o=$((o + 4))
  i=0; : > $2.t
  while [ $i -lt $n ] && [ $i -lt 400 ]; do
    L=$(u32 $f $o); o=$((o + 4))
    name=$(tail -c +$((o + 1)) $f | head -c $L); o=$((o + L))
    off=$(u32 $f $o); size=$(u32 $f $((o + 4))); o=$((o + 8))
    printf '%s\t%s\t%s\n' "$name" $off $size >> $2.t
    i=$((i + 1))
  done
  sed "s/\$/\t$o/" $2.t > $2; rm -f $2.t
}
take() {  # 包 条目名 → stdout
  line=$(awk -F'\t' -v n="$2" '$1==n' $3 | head -1); [ -z "$line" ] && return 1
  off=$(echo "$line" | cut -f2); size=$(echo "$line" | cut -f3); base=$(echo "$line" | cut -f4)
  tail -c +$((base + off + 1)) $1 | head -c $size
}
catalog() {
  for f in $WE/*.mpkg; do
    id=$(basename $f .mpkg); d=$OUT/$id
    [ -f $d/kind2 ] && [ $d/entries.txt -nt $f ] && continue
    mkdir -p $d; parse $f $d/entries.txt
    take $f project.json $d/entries.txt > $d/project.json 2>/dev/null
    pv=$(grep -o '"preview" *: *"[^"]*"' $d/project.json | sed 's/.*"\([^"]*\)"$/\1/')
    [ -n "$pv" ] && take $f "$pv" $d/entries.txt > $d/preview 2>/dev/null
    echo $(stat -c %s $f) > $d/size
    # 包里有视频就算视频壁纸（PC 端的场景壁纸传到手机时，大多已经被预渲染成 wallpaper.mp4 了）
    cut -f1 $d/entries.txt | grep -qiE '\.(mp4|webm|mov|mkv)$' && echo video > $d/kind || echo scene > $d/kind
    touch $d/kind2
  done
  for d in $OUT/*; do [ -f $WE/$(basename $d).mpkg ] || rm -rf $d; done   # WE 里删了的也删掉
  chmod -R a+rwX $OUT; echo $(date +%s) > $OUT/.catalog
}
use() {
  id=$1; d=$OUT/$id; f=$WE/$id.mpkg
  [ -f $f ] || { echo "error 找不到这张壁纸" > $APP/status.txt; return; }
  type=$(cat $d/kind 2>/dev/null)
  if [ "$type" != "video" ]; then record $id; return; fi
  vf=$(grep -o '"file" *: *"[^"]*"' $d/project.json | head -1 | sed 's/.*"\([^"]*\)"$/\1/')
  cut -f1 $d/entries.txt | grep -qxF "$vf" && echo "$vf" | grep -qiE '\.(mp4|webm|mov|mkv)$' || vf=$(cut -f1 $d/entries.txt | grep -iE '\.(mp4|webm|mov|mkv)$' | head -1)
  if [ ! -s $V/$id.mp4 ]; then
    echo "busy 正在从壁纸包里取出视频…" > $APP/status.txt
    take $f "$vf" $d/entries.txt > $V/$id.tmp && mv $V/$id.tmp $V/$id.mp4
  fi
  chmod 666 $V/$id.mp4
  trim; fixperm
  echo "$V/$id.mp4" > $APP/current.t && mv $APP/current.t $APP/current.txt; chmod 666 $APP/current.txt; fixperm
  echo "ok 已换上：$(grep -o '"title" *: *"[^"]*"' $d/project.json | head -1 | sed 's/.*"\([^"]*\)"$/\1/')" > $APP/status.txt
}
# 用 system 身份换系统壁纸（不弹确认页）：$1 组件  $2 which（1 桌面 / 2 锁屏 / 3 都换）
wpset() {
  A=$(pm path com.starry.wallpaper | head -1 | cut -d: -f2)
  printf 'CLASSPATH=%s exec app_process / com.starry.wallpaper.Root set "$1" "$2" android\n' "$A" > /data/local/tmp/starry_wpset.sh; chmod 755 /data/local/tmp/starry_wpset.sh
  su 1000 -c "sh /data/local/tmp/starry_wpset.sh $1 $2" 2>&1 | grep -q '^ok'
}
# 场景（实时渲染）壁纸：不再在平板上录屏，交给电脑上的群星渲染成视频推回来（写 pcreq.txt，电脑通过 adb 来取）
record() {
  echo "$1 $(date +%s)000" > $APP/pcreq.txt; chmod 666 $APP/pcreq.txt
  echo "busy 已交给电脑渲染（平板可以锁屏）…" > $APP/status.txt
}
# 只留最近 8 个视频（横屏版 .land.mp4 跟着竖屏版一起删）
trim() { ls -t $V/*.mp4 2>/dev/null | grep -v '\.land\.mp4$' | tail -n +9 | while read x; do rm -f "$x" "${x%.mp4}.land.mp4"; done; }
use_file() {
  chmod 666 "$1"
  trim; fixperm
  echo "$1" > $APP/current.t && mv $APP/current.t $APP/current.txt; chmod 666 $APP/current.txt
  echo "ok 已换上：$2" > $APP/status.txt
}
last=""
while true; do
  m=$(stat -c %Y $WE 2>/dev/null)
  if [ "$m" != "$last" ] || [ ! -f $OUT/.catalog ]; then catalog; last=$m; fi
  if [ -s $APP/req.txt ]; then r=$(cat $APP/req.txt | tr -dc '0-9'); rm -f $APP/req.txt; [ -n "$r" ] && use $r; chmod 666 $APP/status.txt 2>/dev/null; fi
  sleep 2
done
