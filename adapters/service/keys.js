// 能力：keys（统一的 API 密钥）。群星里所有要用 AI / 第三方接口的地方都从这里拿，不用每个 App 各填一遍：
//   · 群星笔记本（电脑）：直接读
//   · 群星取词（平板、X9…装了 com.starry.lookup 的设备）：保存后自动推过去（root 写它的设置，再原地重装一次让它重新读，
//     无障碍服务会被系统自动重新拉起；它正在用的话会闪一下）
// 数据：data/keys.json（只在你自己电脑上）。接口和页面只显示打码后的 key，不回传明文。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const fs = require('fs');
const path = require('path');
const https = require('https');

const PROVIDERS = {
  deepseek: { name: 'DeepSeek', models: ['deepseek-chat', 'deepseek-reasoner'], url: 'https://api.deepseek.com/chat/completions',
    uses: ['群星笔记本：一键总结、第一性讲解', '群星取词：欧路 AI 没反应时的备用语境意', 'LSP Store 群星版：模块的通俗解释、是否适合本机、社区反馈总结'] }
};
// 把 DeepSeek key 写进 LSP Store 群星版的 starry_ai.xml（ds_key / ds_model / ds_base）
const LSPSTORE = 'io.github.tophtab.lspstore.starry';
function lspStoreScript(keyB64, model) {
  return [
    'pm path ' + LSPSTORE + ' >/dev/null 2>&1 || { echo NOAPP; exit 0; }',
    'D=/data/data/' + LSPSTORE + '/shared_prefs; F=$D/starry_ai.xml; mkdir -p $D',
    'K=$(echo ' + keyB64 + ' | base64 -d)',
    '[ -f $F ] && grep -q "name=\\"ds_key\\">$K<" $F && grep -q "name=\\"ds_model\\">' + model + '<" $F && { echo SAME; exit 0; }',
    'am force-stop ' + LSPSTORE,
    'printf "<?xml version=\'1.0\' encoding=\'utf-8\' standalone=\'yes\' ?>\\n<map>\\n    <string name=\\"ds_key\\">%s</string>\\n    <string name=\\"ds_model\\">%s</string>\\n    <string name=\\"ds_base\\">https://api.deepseek.com</string>\\n</map>\\n" "$K" "' + model + '" > $F',
    'U=$(stat -c %u /data/data/' + LSPSTORE + '); chown $U:$U $D $F; chmod 660 $F; restorecon -R $D 2>/dev/null',
    'echo DONE'
  ].join('\n');
}
const mask = k => !k ? '' : k.length <= 10 ? '••••' : k.slice(0, 5) + '••••' + k.slice(-4);

class KeysAdapter extends Adapter {
  constructor() { super('keys', ['keys']); this.push = {}; }
  async init(hub) {
    this.hub = hub; this.exe = hub.tool('adb');
    this.file = path.join(hub.root, 'data', 'keys.json');
    try { this.db = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) { this.db = {}; }
    // 旧位置（config.json 的 notebook.deepseekKey）搬过来
    const old = (hub.cfg.notebook || {}).deepseekKey;
    if (old && !(this.db.deepseek || {}).key) { this.db.deepseek = { key: old, model: (hub.cfg.notebook || {}).deepseekModel || 'deepseek-chat', at: Date.now() }; this.save(); }
  }
  save() { try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.db, null, 2)); fs.renameSync(t, this.file); } catch (e) {} }
  get(id) { return this.db[id] || {}; }

  view() {
    const out = {};
    for (const [id, p] of Object.entries(PROVIDERS)) {
      const v = this.db[id] || {};
      out[id] = { name: p.name, models: p.models, uses: p.uses, has: !!v.key, masked: mask(v.key), model: v.model || p.models[0], at: v.at || null, test: v.test || null, push: this.push[id] || {} };
    }
    return { providers: out };
  }

  async set(id, o) {
    const p = PROVIDERS[id]; if (!p) throw new Error('不认识的接口：' + id);
    const v = this.db[id] = this.db[id] || {};
    if (typeof o.key === 'string' && o.key.trim()) {
      const k = o.key.trim();
      if (!/^[\w\-.]{8,200}$/.test(k)) throw new Error('key 里有奇怪的字符');
      v.key = k; v.at = Date.now(); v.test = null;
    }
    if (o.clear) { delete v.key; v.at = Date.now(); v.test = null; }
    if (typeof o.model === 'string' && p.models.includes(o.model)) v.model = o.model;
    this.save();
    const test = v.key ? await this.test(id).catch(e => ({ ok: false, msg: e.message })) : null;
    this.pushAll(id).catch(() => {});   // 后台推给各设备
    return Object.assign(this.view(), { test });
  }

  // 发一句最短的请求，确认 key 能用
  test(id) {
    const v = this.get(id), p = PROVIDERS[id];
    if (!v.key) return Promise.reject(new Error('还没填'));
    const body = Buffer.from(JSON.stringify({ model: v.model || p.models[0], messages: [{ role: 'user', content: 'Reply with OK' }], max_tokens: 5 }));
    return new Promise((resolve) => {
      const t0 = Date.now();
      const req = https.request(p.url, { method: 'POST', timeout: 30000, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + v.key, 'Content-Length': body.length } }, res => {
        const ch = []; res.on('data', d => ch.push(d));
        res.on('end', () => {
          let msg = 'HTTP ' + res.statusCode;
          try { const j = JSON.parse(Buffer.concat(ch).toString('utf8')); if (j.error) msg = j.error.message || msg; } catch (e) {}
          v.test = res.statusCode === 200 ? { ok: true, msg: '能用（' + (Date.now() - t0) + ' ms）', at: Date.now() } : { ok: false, msg, at: Date.now() };
          this.save(); resolve(v.test);
        });
      });
      req.on('error', e => { v.test = { ok: false, msg: e.message, at: Date.now() }; resolve(v.test); });
      req.on('timeout', () => req.destroy(new Error('超时')));
      req.end(body);
    });
  }

  // ---------- 推给设备上的群星取词 ----------
  async sh(serial, cmd, ms) {
    const sq = "'" + String(cmd).replace(/'/g, "'\\''") + "'";
    return (await run(this.exe, ['-s', serial, 'shell', 'su -c ' + sq], { timeoutMs: ms || 60000 })).out;
  }
  async pushAll(id) {
    if (id !== 'deepseek') return;
    const v = this.get(id), adb = this.hub.adapter('adb');
    const st = this.push[id] = {};
    for (const d of this.hub.devices) {
      const serial = adb && adb.serialFor && adb.serialFor(d.id);
      if (!serial || d.self) continue;
      st[d.id] = { name: d.name, msg: '推送中…' };
      try {
        const key = Buffer.from(v.key || '').toString('base64'), model = v.model || 'deepseek-chat';
        const script = [
          'pm path com.starry.lookup >/dev/null 2>&1 || { echo NOAPP; exit 0; }',
          'D=/data/data/com.starry.lookup/shared_prefs; F=$D/look.xml; mkdir -p $D',
          '[ -f $F ] || printf "<?xml version=\'1.0\' encoding=\'utf-8\' standalone=\'yes\' ?>\\n<map>\\n</map>\\n" > $F',
          'K=$(echo ' + key + ' | base64 -d)',
          'grep -q "name=\\"ds_key\\">$K<" $F && grep -q "name=\\"ds_model\\">' + model + '<" $F && { echo SAME; exit 0; }',
          'sed -i \'/name="ds_key"/d;/name="ds_model"/d\' $F',
          '[ -n "$K" ] && sed -i "s#</map>#    <string name=\\"ds_key\\">$K</string>\\n</map>#" $F',
          'sed -i "s#</map>#    <string name=\\"ds_model\\">' + model + '</string>\\n</map>#" $F',
          'U=$(stat -c %u /data/data/com.starry.lookup); chown $U:$U $F; chmod 660 $F; restorecon $F 2>/dev/null',
          // 原地重装一次：进程重启后重新读设置；装完系统会自动把它的无障碍服务拉起来
          'P=$(pm path com.starry.lookup | head -1 | cut -d: -f2); cp $P /data/local/tmp/lk_reload.apk; pm install -r -i com.android.vending /data/local/tmp/lk_reload.apk >/dev/null 2>&1; rm -f /data/local/tmp/lk_reload.apk',
          'echo DONE'
        ].join('\n');
        const out = await this.sh(serial, script, 90000);
        st[d.id].msg = /NOAPP/.test(out) ? '没装群星取词' : /SAME/.test(out) ? '已是最新' : /DONE/.test(out) ? '已推送 ✓' : '失败：' + out.trim().slice(-120);
        // LSP Store 群星版（模块页的 AI 解释 / 分析）：同样写它的 SharedPreferences，再停一下让它重新读
        const ls = await this.sh(serial, lspStoreScript(key, model), 60000);
        if (/DONE|SAME/.test(ls)) st[d.id].msg += ' · LSP Store ' + (/SAME/.test(ls) ? '已是最新' : '✓');
      } catch (e) { st[d.id].msg = '失败：' + e.message; }
      st[d.id].at = Date.now();
    }
  }

  async api(u, body) {
    const p = u.pathname;
    if (p === '/api/keys') return this.view();
    if (p === '/api/keys/set') return this.set(body.id, body);
    if (p === '/api/keys/test') return Object.assign(this.view(), { test: await this.test(body.id) });
    if (p === '/api/keys/push') { await this.pushAll(body.id); return this.view(); }
    throw new Error('没有这个接口');
  }
  async probe() { return { _note: Object.fromEntries(Object.entries(this.view().providers).map(([k, v]) => [k, { has: v.has, test: v.test }])) }; }
}

module.exports = KeysAdapter;
module.exports.PROVIDERS = PROVIDERS;
