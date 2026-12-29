const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const win = require('../lib/win');
const CtlAdapter = require('../adapters/link/ctl');

test('lib/win URL 归一化、时间戳提取与浏览器输出解析正确', () => {
  assert.equal(win.normalizeBrowserUrl('https://www.bilibili.com/video/BV1V5yJz6E5C/?t=45'), 'https://www.bilibili.com/video/BV1V5yJz6E5C/?t=45');
  assert.equal(win.normalizeBrowserUrl('www.bilibili.com/video/BV1V5yJz6E5C'), 'https://www.bilibili.com/video/BV1V5yJz6E5C');
  assert.equal(win.normalizeBrowserUrl('127.0.0.1:8787/#overview'), 'http://127.0.0.1:8787/#overview');
  assert.equal(win.normalizeBrowserUrl('chrome://settings'), null);
  assert.equal(win.normalizeBrowserUrl('edge://newtab'), null);
  assert.equal(win.normalizeBrowserUrl('not a url with spaces'), null);

  assert.equal(win.extractUrlTimestamp('https://www.youtube.com/watch?v=abc&t=83s'), 83);
  assert.equal(win.extractUrlTimestamp('https://www.bilibili.com/video/BV1xx/?t=125'), 125);
  assert.equal(win.extractUrlTimestamp('https://youtu.be/abc?t=1m20s'), 80);

  const payload = Buffer.from(JSON.stringify({ url: 'www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', title: 'Rick', proc: 'chrome' }), 'utf8').toString('base64');
  assert.deepEqual(win.parseBrowserTabOutput('TAB ' + payload + '\n'), {
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s',
    title: 'Rick',
    proc: 'chrome',
    positionSec: 42,
  });
});

test('lib/win 导出窗口置顶、安全打开、托盘通知队列与 Windows 权限体检', async () => {
  assert.equal(typeof win.bringPidToFront, 'function');
  assert.equal(typeof win.openFront, 'function');
  assert.equal(typeof win.frontBrowserTab, 'function');
  assert.equal(typeof win.checkPerms, 'function');
  assert.equal(typeof win.openPermSettings, 'function');
  assert.equal(win.bringPidToFront(0), false);
  assert.equal(win.bringPidToFront(-1), false);
  assert.equal(win.openFront(''), false);

  assert.ok(win.PERM_SETTINGS.notifications);
  assert.ok(win.PERM_SETTINGS.bluetooth);
  assert.ok(win.PERM_SETTINGS.network);
  assert.throws(() => win.openPermSettings('evil_key'), /未知的系统设置项|仅 Windows/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'starry-win-toast-'));
  try {
    const ok = win.queueToast('群星测试', '正文内容', 'http://127.0.0.1:8787/#starlink', {
      category: 'starry.pair',
      actions: { accept: { adapter: 'starlink', action: 'accept', args: { id: 'd1' } } }
    }, tmpDir);
    assert.equal(ok, true);
    const lines = fs.readFileSync(path.join(tmpDir, 'toast.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.title, '群星测试');
    assert.equal(rec.category, 'starry.pair');
    assert.equal(rec.actions.accept.action, 'accept');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (process.platform === 'win32') {
    const ctl = new CtlAdapter();
    ctl.hub = { tool: () => null, adapter: () => null, state: {} };
    const rep = await ctl.actions().macPerms();
    assert.equal(rep.platform, 'win32');
    assert.equal(rep.items.length, 6);
    assert.ok(rep.items.some(i => i.id === 'tray'));
    assert.ok(rep.items.some(i => i.id === 'handoff' && i.status === 'ok'));
  }
});

test('Windows 适配接入：handoff / adb / media / mcp-oauth / android-koofr / starry.ps1', () => {
  const hoSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'plugin', 'handoff.js'), 'utf8');
  assert.match(hoSrc, /win\.frontBrowserTab/);
  assert.match(hoSrc, /win\.openFront\(targetUrl\)/);
  assert.doesNotMatch(hoSrc, /'cmd',\s*\['\/c',\s*'start'/);

  const adbSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'link', 'adb.js'), 'utf8');
  const winFrontCalls = adbSrc.match(/win\.bringPidToFront\(pid\)/g) || [];
  assert.equal(winFrontCalls.length, 2, 'mirror 与 mirrorApp 在 Windows 上均需调用 win.bringPidToFront(pid)');

  const mediaSrc = fs.readFileSync(path.join(ROOT, 'adapters', 'plugin', 'media.js'), 'utf8');
  assert.match(mediaSrc, /process\.platform === 'win32'/);
  assert.match(mediaSrc, /Scripts', 'python\.exe'/);

  const oauthSrc = fs.readFileSync(path.join(ROOT, 'lib', 'mcp-oauth.js'), 'utf8');
  assert.match(oauthSrc, /win\.approvePopup/);

  const psSrc = fs.readFileSync(path.join(ROOT, 'app', 'starry.ps1'), 'utf8');
  assert.match(psSrc, /MakeNoActivateTool/);
  assert.match(psSrc, /Init-IslandWindow/);
  assert.match(psSrc, /Show-StarryToast/);
  assert.match(psSrc, /Pull-WebdavInBackground/);
  assert.match(psSrc, /STARRY_PARENT_PID/);
  assert.match(psSrc, /\$s\.size -eq 'mini'/);

  // 原生 C# Windows 桌面壳（app/win/Main.cs + build.ps1 + 多尺寸 starry.ico）
  const csSrc = fs.readFileSync(path.join(ROOT, 'app', 'win', 'Main.cs'), 'utf8');
  assert.match(csSrc, /class IslandHud/);
  assert.match(csSrc, /class ToastHost/);
  assert.match(csSrc, /MakeNoActivateTool/);
  assert.match(csSrc, /STARRY_PARENT_PID/);
  assert.match(csSrc, /AssemblyResolve/);
  assert.match(csSrc, /SetRoundedIcon/);
  assert.match(csSrc, /ToastPillBtn/);
  assert.match(csSrc, /--restarting/);
  const hubSrc = fs.readFileSync(path.join(ROOT, 'hub.js'), 'utf8');
  assert.match(hubSrc, /watchSig\.get\(full\) === cur/, 'hub.js fs.watch 应比对 mtimeMs:size 过滤 Windows 假变更事件');
  const icoBuf = fs.readFileSync(path.join(ROOT, 'ui', 'icons', 'starry.ico'));
  assert.equal(icoBuf.readUInt16LE(0), 0, 'starry.ico header reserved=0');
  assert.equal(icoBuf.readUInt16LE(2), 1, 'starry.ico type=1 (ICO)');
  assert.ok(icoBuf.readUInt16LE(4) >= 5, 'starry.ico 应包含多个分辨率图层');

  // android-koofr.js 在 Windows WebView2 失焦时自动触发 win_bg:blur 拉取
  const koofrCode = fs.readFileSync(path.join(ROOT, 'ui', 'android-koofr.js'), 'utf8');
  const docListeners = {}, winListeners = {}, calls = [];
  const winObj = {
    chrome: { webview: {} },
    addEventListener(ev, fn) { (winListeners[ev] = winListeners[ev] || []).push(fn); }
  };
  vm.runInNewContext(koofrCode, {
    window: winObj,
    document: { hidden: false, visibilityState: 'visible', addEventListener(ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); } },
    navigator: { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    location: { pathname: '/' },
    Date,
    fetch(url, opts) { calls.push({ url, opts }); return Promise.resolve({ ok: true }); }
  });
  for (const fn of winListeners.blur || []) fn();
  assert.equal(calls.length, 1);
  assert.match(calls[0].opts.body, /"win_bg:blur"/);
});
