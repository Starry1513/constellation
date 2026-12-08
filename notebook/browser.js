// 群星自己的浏览器：用电脑上装的 Chrome / Edge，单独一个用户目录（data/notebook/browser，只在这里登录一次），
// 调试口只开在本机 127.0.0.1。取小红书 / 抖音视频时，在这个浏览器里正常打开页面，签名由平台自己的脚本算，
// 群星只从页面里读数据 —— 一次只开你要的那一条，不批量、不翻页。
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const SITES = {
  xhs: { name: '小红书', home: 'https://www.xiaohongshu.com/explore', login: 'https://www.xiaohongshu.com/explore', cookie: 'web_session', domain: 'xiaohongshu.com' },
  douyin: { name: '抖音', home: 'https://www.douyin.com/', login: 'https://www.douyin.com/', cookie: 'sessionid', domain: 'douyin.com' }
};

function getJson(port, p, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: method || 'GET', timeout: 4000 }, res => {
      let b = ''; res.on('data', d => b += d); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(new Error('调试口返回的不是 JSON')); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('超时'))); req.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Tab {
  constructor(ws, id) { this.ws = ws; this.id = id; this.n = 0; this.wait = {}; this.on = {}; }
  static open(wsUrl, id) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') return reject(new Error('Node 版本太老（要 22 以上才有 WebSocket）'));
      const ws = new WebSocket(wsUrl), t = new Tab(ws, id);
      ws.onopen = () => resolve(t);
      ws.onerror = () => reject(new Error('连不上浏览器标签页'));
      ws.onmessage = ev => {
        let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString()); } catch (e) { return; }
        if (m.id && t.wait[m.id]) { const w = t.wait[m.id]; delete t.wait[m.id]; m.error ? w.reject(new Error(m.error.message)) : w.resolve(m.result); }
        else if (m.method && t.on[m.method]) for (const f of t.on[m.method]) try { f(m.params); } catch (e) {}
      };
      ws.onclose = () => { for (const w of Object.values(t.wait)) w.reject(new Error('标签页关了')); t.wait = {}; };
    });
  }
  send(method, params) { const id = ++this.n; this.ws.send(JSON.stringify({ id, method, params: params || {} })); return new Promise((resolve, reject) => { this.wait[id] = { resolve, reject }; setTimeout(() => { if (this.wait[id]) { delete this.wait[id]; reject(new Error(method + ' 超时')); } }, 30000); }); }
  listen(ev, f) { (this.on[ev] = this.on[ev] || []).push(f); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error('页面脚本出错'); return r.result.value; }
  close() { try { this.ws.close(); } catch (e) {} }
}

class Browser {
  constructor(root, cfg) { this.root = root; this.cfg = cfg || {}; this.port = +this.cfg.browserPort || 9333; this.dir = path.join(root, 'data', 'notebook', 'browser'); this.last = 0; this.lock = Promise.resolve(); }
  exe() {
    const c = [this.cfg.browserPath,
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['LOCALAPPDATA'] || '', 'Google\\Chrome\\Application\\chrome.exe'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
      path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
      // Mac
      ...(process.platform === 'darwin' ? ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].flatMap(n =>
        ['/Applications', path.join(require('os').homedir(), 'Applications')].map(d => path.join(d, n + '.app', 'Contents', 'MacOS', n))) : [])].filter(Boolean);
    const f = c.find(x => { try { return fs.existsSync(x); } catch (e) { return false; } });
    if (!f) throw new Error('电脑上没找到 Chrome 或 Edge（可以在 config.json 的 notebook.browserPath 里填路径）');
    return f;
  }
  async alive() { try { await getJson(this.port, '/json/version'); return true; } catch (e) { return false; } }
  async ensure() {
    if (await this.alive()) return;
    fs.mkdirSync(this.dir, { recursive: true });
    const p = spawn(this.exe(), ['--remote-debugging-port=' + this.port, '--remote-debugging-address=127.0.0.1', '--user-data-dir=' + this.dir,
      '--no-first-run', '--no-default-browser-check', '--window-position=-2400,40', '--window-size=1280,900', 'about:blank'], { detached: true, stdio: 'ignore', windowsHide: false });
    p.unref();
    for (let i = 0; i < 40; i++) { await sleep(300); if (await this.alive()) return; }
    throw new Error('浏览器没起来');
  }
  async newTab(url) {
    await this.ensure();
    let t; try { t = await getJson(this.port, '/json/new?' + encodeURI(url), 'PUT'); } catch (e) { t = await getJson(this.port, '/json/new?' + encodeURI(url)); }
    const tab = await Tab.open(t.webSocketDebuggerUrl, t.id);
    tab.closeTab = async () => { tab.close(); try { await getJson(this.port, '/json/close/' + t.id); } catch (e) {} };
    return tab;
  }
  // 窗口挪到屏幕里（登录 / 过验证码用），或者挪回屏幕外
  async show(tab, on) {
    try { const w = await tab.send('Browser.getWindowForTarget'); await tab.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: on ? { left: 120, top: 60, width: 1280, height: 900, windowState: 'normal' } : { left: -2400, top: 40 } }); } catch (e) {}
  }
  async cookies(tab, domain) { const r = await tab.send('Network.getCookies', { urls: ['https://www.' + domain + '/'] }); return r.cookies || []; }
  async status() {
    if (!(await this.alive())) return Object.fromEntries(Object.keys(SITES).map(k => [k, { name: SITES[k].name, login: null }]));
    const tab = await this.newTab('about:blank');
    try {
      await tab.send('Network.enable'); const out = {};
      for (const [k, s] of Object.entries(SITES)) { const r = await tab.send('Network.getCookies', { urls: ['https://www.' + s.domain + '/'] }); out[k] = { name: s.name, login: (r.cookies || []).some(c => c.name === s.cookie && c.value) }; }
      return out;
    } finally { await tab.closeTab(); }
  }
  async login(site) {
    const s = SITES[site]; if (!s) throw new Error('不认识这个平台');
    const tab = await this.newTab(s.login); await this.show(tab, true); tab.close();   // 标签留着给你登录
    return { msg: '已在电脑上打开「' + s.name + '」，在那个窗口里扫码登录就行；登好了窗口可以不管，群星会自己挪开' };
  }
  // 一次只做一件事；两次打开之间至少隔 8 秒，像人一样
  run(fn) {
    const job = this.lock.then(async () => { const gap = 8000 - (Date.now() - this.last); if (gap > 0) await sleep(gap); try { return await fn(); } finally { this.last = Date.now(); } });
    this.lock = job.catch(() => {}); return job;
  }

  // ---- 小红书：打开笔记页，读页面里已经有的 __INITIAL_STATE__ ----
  xhs(url) {
    return this.run(async () => {
      const tab = await this.newTab(url);
      try {
        await tab.send('Network.enable');
        let note = null, landed = '';
        for (let i = 0; i < 30 && !note; i++) {
          await sleep(700);
          const r = await tab.eval(`(() => { try { const st = window.__INITIAL_STATE__; if (!st) return { u: location.href };
            const raw = x => x && x._rawValue !== undefined ? x._rawValue : (x && x.value !== undefined && x.__v_isRef ? x.value : x);
            const map = raw(raw(st.note || {}).noteDetailMap) || {}; let n = null;
            for (const k in map) { const v = raw(map[k]); if (v && v.note && v.note.noteId) { n = v.note; break; } }
            return { u: location.href, n: n ? JSON.parse(JSON.stringify(n)) : null }; } catch (e) { return { u: location.href, err: String(e) }; } })()`);
          landed = r.u; note = r.n;
          if (!note && /\/login|captcha|verify|website-login/.test(landed)) break;
        }
        if (!note) {
          if (/\/login|captcha|verify|website-login/.test(landed)) { await this.show(tab, true); throw new Error('小红书要登录或过验证：电脑上已弹出窗口，处理完再点「重新取字幕」'); }
          throw new Error('页面里没读到笔记数据');
        }
        const ck = (await this.cookies(tab, 'xiaohongshu.com')).map(c => c.name + '=' + c.value).join('; ');
        return { note, url: landed, cookie: ck };
      } finally { await tab.closeTab().catch(() => {}); }
    });
  }

  // ---- 抖音：打开视频页，等页面自己去要视频详情，从那个响应里读播放地址 ----
  douyin(url) {
    return this.run(async () => {
      const tab = await this.newTab('about:blank');
      try {
        await tab.send('Network.enable');
        let detail = null; const want = new Set();
        tab.listen('Network.responseReceived', p => { if (/\/aweme\/v1\/web\/aweme\/detail\//.test(p.response.url)) want.add(p.requestId); });
        tab.listen('Network.loadingFinished', async p => { if (!want.has(p.requestId) || detail) return; try { const b = await tab.send('Network.getResponseBody', { requestId: p.requestId }); const j = JSON.parse(b.base64Encoded ? Buffer.from(b.body, 'base64').toString() : b.body); if (j && j.aweme_detail) detail = j.aweme_detail; } catch (e) {} });
        await tab.send('Page.navigate', { url });
        let landed = '';
        for (let i = 0; i < 40 && !detail; i++) {
          await sleep(600);
          if (i % 5 === 4) { try { landed = await tab.eval('location.href'); } catch (e) {} }
          // 有的页面直接把数据放在 RENDER_DATA 里
          if (i === 10 && !detail) { try { const r = await tab.eval(`(() => { const s = document.getElementById('RENDER_DATA'); if (!s) return null; const j = JSON.parse(decodeURIComponent(s.textContent)); for (const k in j) { const v = j[k]; if (v && v.aweme && v.aweme.detail) return v.aweme.detail; } return null; })()`); if (r && (r.video || r.awemeId)) detail = { _render: r }; } catch (e) {} }
        }
        if (!detail) { await this.show(tab, true); throw new Error('抖音页面没给出视频数据（可能要登录或过验证：电脑上已弹出窗口，处理完再试）'); }
        const ck = (await this.cookies(tab, 'douyin.com')).map(c => c.name + '=' + c.value).join('; ');
        let o;
        if (detail._render) { const d = detail._render, v = d.video || {}; o = { title: d.desc, author: (d.authorInfo || {}).nickname, duration: v.duration ? Math.round(v.duration / 1000) : null, cover: (v.cover || v.originCover || ''), urls: [].concat((v.playAddr || []).map(x => x.src || x)).filter(Boolean).map(u => u.startsWith('//') ? 'https:' + u : u) }; }
        else { const v = detail.video || {}; o = { title: detail.desc, author: (detail.author || {}).nickname, duration: v.duration ? Math.round(v.duration / 1000) : null, cover: ((v.cover || {}).url_list || [])[0], urls: [].concat(((v.play_addr || {}).url_list) || [], ...((v.bit_rate || []).map(b => ((b.play_addr || {}).url_list) || []))) }; }
        o.cookie = ck; o.url = landed || url; return o;
      } finally { await tab.closeTab().catch(() => {}); }
    });
  }
}
module.exports = { Browser, SITES };
