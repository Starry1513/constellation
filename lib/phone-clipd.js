// 安卓端自动剪贴板守护（免 root + root 通用）：
// Android 10+ 禁止后台 App 读剪贴板，用户复制时 ClipboardService 会打日志：
//   · E ClipboardService: ... Denying clipboard access to com.starry.link
//   · D ClipboardService: ... op=30 result=true callingPackage=<别的App>
// ADB shell（UID 2000）天生有 READ_LOGS 权限，无需 root 即可常驻后台监听这两类日志，
// 发现用户复制后立刻拉起 com.starry.link/.android.ClipReadActivity（无动画透明读取窗），
// 读完自动发给所有已配对设备（电脑 + 手机/平板 P2P 直连；拔掉数据线后仍继续在手机本机后台运行直到重启）。

const SCRIPT_VER = 'v1.8';
const REMOTE_SCRIPT = '/data/local/tmp/starry_clipd.sh';
const REMOTE_PID = '/data/local/tmp/starry_clipd.pid';
const REMOTE_LOG = '/data/local/tmp/starry_clipd.log';
const MODULE_SCRIPT = '/data/adb/modules/starry_clip/clipd.sh';

// 手机端运行的 POSIX sh 脚本（兼容 toybox / busybox，无 bash 语法依赖）
const CLIPD_SCRIPT = `#!/system/bin/sh
# starry_clipd ${SCRIPT_VER} - 群星剪贴板自动同步守护（免 root / root 通用）
P=org.kde.kdeconnect_tp
A=$P/org.kde.kdeconnect.plugins.clipboard.ClipboardFloatingActivity
L=com.starry.link
LA=$L/.android.ClipReadActivity
FLAGS=0x18810000
PIDFILE=${REMOTE_PID}

# 单实例：先停掉旧的同类守护及其 logcat 子进程
old=$(cat "$PIDFILE" 2>/dev/null)
if [ -n "$old" ] && [ "$old" != "$$" ] && kill -0 "$old" 2>/dev/null; then
  pkill -P "$old" 2>/dev/null
  kill "$old" 2>/dev/null
  sleep 0.3
fi
echo $$ > "$PIDFILE"
trap 'pkill -P $$ 2>/dev/null; exit 0' TERM INT HUP

while true; do
  appops set "$L" WRITE_CLIPBOARD allow 2>/dev/null
  appops set "$L" READ_CLIPBOARD allow 2>/dev/null
  appops set "$L" RECEIVE_SENSITIVE_NOTIFICATIONS allow 2>/dev/null
  appops set "$P" WRITE_CLIPBOARD allow 2>/dev/null
  lastw=0
  lastl=0
  lastk=0
  logcat -T 1 -s ClipboardService:D 2>/dev/null | while IFS= read -r l; do
    case "$l" in
      *"op=30 result=true callingPackage=$L"*|*"op=30 result=true callingPackage=$P"*)
        lastw=$(date +%s)
        ;;
      *"op=30 result=true callingPackage="*|*"Denying clipboard access to $L"*)
        now=$(date +%s)
        [ $((now - lastw)) -lt 3 ] && continue
        [ $((now - lastl)) -lt 1 ] && continue
        lastl=$now
        ( sleep 0.25; am start -n "$LA" -f "$FLAGS" >/dev/null 2>&1 ) &
        ;;
      *"Denying clipboard access to $P"*)
        now=$(date +%s)
        [ $((now - lastw)) -lt 3 ] && continue
        [ $((now - lastk)) -lt 2 ] && continue
        lastk=$now
        am start -n "$A" -f "$FLAGS" >/dev/null 2>&1 &
        ;;
    esac
  done
  sleep 3
done
`;

const shQuote = s => "'" + String(s).replace(/'/g, "'\\''") + "'";

/** 检查设备上 starry_clipd 是否已在运行且版本最新 */
async function checkDevice(adb, serial) {
  const cmd = [
    `p=$(cat ${REMOTE_PID} 2>/dev/null)`,
    `ver=$(head -n 2 ${REMOTE_SCRIPT} 2>/dev/null | grep -o '${SCRIPT_VER}')`,
    `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null && grep -q starry_clipd "/proc/$p/cmdline" 2>/dev/null; then echo "RUNNING:$p:$ver"; else echo "STOPPED::$ver"; fi`,
    `pm path com.starry.link 2>/dev/null | head -n 1`
  ].join('; ');
  const r = await adb.adb(['-s', serial, 'shell', cmd], { timeoutMs: 8000 });
  const out = String(r.out || '');
  const m = out.match(/^(RUNNING|STOPPED):(\d*):([^\r\n]*)/m);
  const installed = /package:/.test(out);
  return {
    installed,
    running: !!(m && m[1] === 'RUNNING'),
    pid: m && m[2] ? +m[2] : null,
    upToDate: !!(m && m[3].trim() === SCRIPT_VER)
  };
}

/** 在设备上部署并启动免 root 后台剪贴板守护；若设备有 root 且装了 starry_clip 模块则一并升级 */
async function ensureDevice(adb, serial, { force = false } = {}) {
  const st = await checkDevice(adb, serial);
  if (!st.installed) return { ok: false, status: 'not_installed', msg: '未安装群星链接（com.starry.link）' };
  if (!force && st.running && st.upToDate) {
    return { ok: true, status: 'running', pid: st.pid, msg: `自动剪贴板守护运行中（pid ${st.pid}，${SCRIPT_VER}）` };
  }
  const b64 = Buffer.from(CLIPD_SCRIPT, 'utf8').toString('base64');
  // 写入脚本并后台拉起（用 nohup + 重定向确保 adb shell 返回不卡住、拔线继续跑）
  const installCmd = [
    `echo ${shQuote(b64)} | base64 -d > ${REMOTE_SCRIPT}`,
    `chmod 755 ${REMOTE_SCRIPT}`,
    `appops set com.starry.link WRITE_CLIPBOARD allow 2>/dev/null || true`,
    `appops set com.starry.link READ_CLIPBOARD allow 2>/dev/null || true`,
    `appops set com.starry.link RECEIVE_SENSITIVE_NOTIFICATIONS allow 2>/dev/null || true`,
    // 若有 root 且装了 starry_clip 模块，顺便把开机自启脚本升级为新版并清理残留旧版守护，避免多实例互殴误弹小窗
    `if su -c '[ -f ${MODULE_SCRIPT} ]' 2>/dev/null; then su -c 'cp ${REMOTE_SCRIPT} ${MODULE_SCRIPT} && chmod 755 ${MODULE_SCRIPT} && p=$(cat /data/adb/starry_clip.pid 2>/dev/null); [ -n "$p" ] && kill "$p" 2>/dev/null || true; for q in $(pgrep -f "starry_clip/clipd.sh" 2>/dev/null); do pkill -P "$q" 2>/dev/null || true; kill "$q" 2>/dev/null || true; done' 2>/dev/null; fi`,
    `old=$(cat ${REMOTE_PID} 2>/dev/null); if [ -n "$old" ]; then pkill -P "$old" 2>/dev/null || true; kill "$old" 2>/dev/null || true; fi`,
    `nohup sh ${REMOTE_SCRIPT} </dev/null >${REMOTE_LOG} 2>&1 &`,
    `sleep 0.6`,
    `p=$(cat ${REMOTE_PID} 2>/dev/null)`,
    `if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "STARTED:$p"; else echo "FAILED"; fi`
  ].join('\n');
  const r = await adb.adb(['-s', serial, 'shell', installCmd], { timeoutMs: 15000 });
  const m = String(r.out || '').match(/STARTED:(\d+)/);
  if (!m) return { ok: false, status: 'failed', msg: '启动失败：' + String(r.out || '').trim().slice(0, 120) };
  return { ok: true, status: 'started', pid: +m[1], msg: `已启动自动剪贴板守护（pid ${m[1]}，${SCRIPT_VER}，拔线也有效）` };
}

/** 检查手机端 com.starry.link 剪贴板权限（WRITE/READ_CLIPBOARD）与是否存在旧版重复守护进程 */
async function checkClipPerms(adb, serial) {
  const cmd = [
    'appops get com.starry.link WRITE_CLIPBOARD 2>/dev/null | head -n 2',
    'echo "---"',
    'appops get com.starry.link READ_CLIPBOARD 2>/dev/null | head -n 2',
    'echo "---"',
    'ps -ef 2>/dev/null | grep "[s]tarry_clip/clipd.sh" | wc -l || true'
  ].join('; ');
  const r = await adb.adb(['-s', serial, 'shell', cmd], { timeoutMs: 8000 });
  const parts = String(r.out || '').split('---');
  const wTxt = String(parts[0] || '');
  const rTxt = String(parts[1] || '');
  const dupRaw = parseInt(String(parts[2] || '').trim().split(/\s+/)[0], 10) || 0;
  const writeMode = (wTxt.match(/WRITE_CLIPBOARD:\s*(\w+)/) || [])[1] || 'unknown';
  const readMode = (rTxt.match(/READ_CLIPBOARD:\s*(\w+)/) || [])[1] || 'unknown';
  return {
    writeMode,
    readMode,
    writeAllowed: writeMode === 'allow',
    readAllowed: readMode === 'allow',
    legacyDupCount: dupRaw > 0 ? Math.ceil(dupRaw / 2) : 0
  };
}

/** 实测电脑 → 手机剪贴板写入：触发发送后读取 ClipboardService 日志，确认 com.starry.link 收到包并成功写入系统剪贴板 */
async function probeWriteLog(adb, serial, triggerFn, timeoutMs = 3500) {
  const t0 = Date.now();
  await adb.adb(['-s', serial, 'shell', 'logcat -c'], { timeoutMs: 5000 }).catch(() => {});
  const sendRes = await triggerFn();
  if (!sendRes || !sendRes.ok) {
    return { ok: false, written: false, ms: Date.now() - t0, error: (sendRes && sendRes.error) || '发送失败' };
  }
  const deadline = Date.now() + timeoutMs;
  let lastOut = '';
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 350));
    const r = await adb.adb(['-s', serial, 'shell', 'logcat -d -s ClipboardService:D 2>/dev/null | grep "com.starry.link" | tail -n 10'], { timeoutMs: 5000 }).catch(() => ({ out: '' }));
    lastOut = String(r.out || '');
    const okLine = lastOut.split('\n').find(l => /op=30\s+result=true\s+callingPackage=com\.starry\.link/.test(l));
    if (okLine) {
      return { ok: true, written: true, ms: Date.now() - t0, line: okLine.trim() };
    }
    const denyLine = lastOut.split('\n').find(l => /op\s*=\s*30.*Denying.*com\.starry\.link|op=30\s+result=false\s+callingPackage=com\.starry\.link/.test(l));
    if (denyLine) {
      return { ok: false, written: false, denied: true, ms: Date.now() - t0, line: denyLine.trim(), error: 'Android 拒绝了 com.starry.link 后台写剪贴板（WRITE_CLIPBOARD 未放行）' };
    }
  }
  return { ok: false, written: false, ms: Date.now() - t0, line: lastOut.trim().slice(-200), error: '已通过星链发出，但手机端超时未收到剪贴板写入事件（可能是半开假在线、App 被冻结或旧端口冲突）' };
}

module.exports = { SCRIPT_VER, REMOTE_SCRIPT, REMOTE_PID, CLIPD_SCRIPT, checkDevice, ensureDevice, checkClipPerms, probeWriteLog };
