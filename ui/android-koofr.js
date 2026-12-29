// 群星 · 安卓 / Windows / Mac（全端）进入后台自动拉取 WebDAV 云端数据
// 适用于 StarryHubAndroid / com.starry.link WebView、Windows WebView2 托盘小窗、Mac 群星.app 面板以及手机/桌面浏览器
(function () {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.__STARRY_ANDROID_KOOFR_INIT) return;
  window.__STARRY_ANDROID_KOOFR_INIT = true;

  var ua = (navigator && navigator.userAgent) || '';
  var isAndroid = !!(window.StarryNative || /StarryHubAndroid|Android/i.test(ua));
  var isMac = /Macintosh|Mac OS X/i.test(ua);
  var isWin = /Windows/i.test(ua);
  var isWebView = !!(window.StarryNative || /StarryHubAndroid|; wv\)/i.test(ua)
    || (window.chrome && window.chrome.webview)
    || (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.starry));
  var platformTag = isAndroid ? 'android_bg' : (isMac ? 'mac_bg' : (isWin ? 'win_bg' : 'bg'));
  var THROTTLE_MS = 15000;
  var lastAt = 0;

  function pullKoofrBg(reason, force) {
    var now = Date.now();
    if (!force && now - lastAt < THROTTLE_MS) return false;
    lastAt = now;
    var payload = JSON.stringify({
      trigger: platformTag + ':' + (reason || 'hidden'),
      page: (location && location.pathname) || '/'
    });
    try {
      fetch('/api/koofr/pull', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Starry': '1' },
        body: payload,
        keepalive: true,
        credentials: 'same-origin'
      }).catch(function () {});
      return true;
    } catch (e) {
      return false;
    }
  }

  window.__starryPullKoofrBg = pullKoofrBg;

  document.addEventListener('visibilitychange', function () {
    if (document.hidden || document.visibilityState === 'hidden') {
      pullKoofrBg('visibilitychange');
    }
  });
  window.addEventListener('pagehide', function () {
    pullKoofrBg('pagehide');
  });
  if (isWebView || isMac) {
    window.addEventListener('blur', function () {
      pullKoofrBg('blur');
    });
  }
})();
