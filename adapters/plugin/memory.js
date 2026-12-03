// 能力：memory（内存管家）。平板上跑 KernelSU 模块 starry_mem（modules/starry_mem/memd.sh），按 App 执行规则：
//   keep 常驻 / normal 正常 / limit 限制后台 / leave N 离开 N 分钟就关 / cap X 超过 X MB 就关 / off 彻底关（挂起）
// 群星这边只做：每分钟读一次设备上的 status.json 给面板看；改规则时把 policy.conf 写回去（守护进程 15 秒内生效）。
const Adapter = require('../../lib/adapter');
const { run } = require('../../lib/run');
const path = require('path');

const DIR = '/data/adb/starry_mem';
const NAMES = {
  'tv.danmaku.bili': '哔哩哔哩', 'com.tencent.mm': '微信', 'm.c.g.a.i_iwara': 'Love Iwara', 'com.eusoft.eudic': '欧路词典',
  'io.wallpaperengine.weclient': 'Wallpaper Engine', 'com.starry.wallpaper': '群星视频壁纸', 'com.starry.playtrigger': 'Play Trigger',
  'com.starry.caption': '群星字幕', 'org.kde.kdeconnect_tp': 'KDE Connect', 'com.android.launcher': '桌面', 'com.android.systemui': '系统界面',
  'com.google.android.gms': 'Google 服务', 'com.android.vending': 'Play 商店', 'com.microsoft.office.outlook': 'Outlook', 'org.mozilla.firefox': 'Firefox',
  'com.sohu.inputmethod.sogouoem': '搜狗输入法', 'com.omarea.vtools': 'Scene', 'com.catchingnow.icebox': '冰箱', 'org.telegram.messenger': 'Telegram',
  'org.thunderdog.challegram': 'Telegram X', 'com.discord': 'Discord', 'com.xingin.xhs': '小红书', 'com.ss.android.ugc.aweme': '抖音',
  'com.openai.chatgpt': 'ChatGPT', 'com.google.android.apps.bard': 'Gemini', 'mark.via': 'Via', 'com.dragon.read': '番茄小说',
  'com.qidian.QDReader': '起点读书', 'com.coloros.assistantscreen': '负一屏', 'com.oplus.games': '游戏助手', 'com.tencent.mobileqq': 'QQ'
};
const POLICIES = ['keep', 'normal', 'limit', 'leave', 'cap', 'off'];

class MemoryAdapter extends Adapter {
  constructor() { super('memory', ['memory']); this.cache = {}; this.at = {}; }
  async init(hub) { this.hub = hub; this.exe = hub.tool('adb'); this.devices = ((hub.cfg.memory || {}).devices) || ['pad']; }

  serial(id) { const a = this.hub.adapter('adb'); const s = a && a.serialFor(id); if (!s) throw new Error('设备现在连不上 adb'); return s; }
  async sh(id, cmd, ms) {
    const sq = "'" + String(cmd).replace(/'/g, "'\\''") + "'";   // 单引号包起来，免得 $ 在 su 之前就被展开
    const r = await run(this.exe, ['-s', this.serial(id), 'shell', 'su -c ' + sq], { timeoutMs: ms || 20000 });
    return r.out;
  }

  async probe() {
    const res = {};
    for (const id of this.devices) {
      if (this.cache[id] && Date.now() - this.at[id] < 60000) { res[id] = this.cache[id]; continue; }
      try {
        const out = await this.sh(id, 'cat ' + DIR + '/status.json; echo; echo ===; cat ' + DIR + '/policy.conf; echo ===; cat ' + DIR + '/pid 2>/dev/null; kill -0 $(cat ' + DIR + '/pid) 2>/dev/null && echo alive');
        const [js, pol, pid] = out.split('===');
        const s = JSON.parse(js.slice(js.indexOf('{'), js.lastIndexOf('}') + 1));
        for (const a of s.apps) a.name = NAMES[a.pkg] || '';
        s.alive = /alive/.test(pid || '');
        s.rules = (pol || '').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).map(l => { const [pkg, policy, arg] = l.split(/\s+/); return { pkg, policy, arg: arg || '', name: NAMES[pkg] || '' }; });
        this.cache[id] = s; this.at[id] = Date.now();
        res[id] = s;
      } catch (e) {
        res[id] = Object.assign({ error: /status\.json|No such file/.test(e.message) ? '平板上还没装内存管家模块' : String(e.message).slice(0, 120) }, this.cache[id] ? { stale: true, last: this.cache[id] } : {});
      }
    }
    return res;
  }

  async setPolicy({ device, pkg, policy, arg }) {
    device = device || this.devices[0];
    if (!/^[\w.]+$/.test(pkg || '')) throw new Error('包名不对');
    if (!POLICIES.includes(policy)) throw new Error('没有这个策略：' + policy);
    arg = String(arg || '').replace(/\D/g, '');
    if (policy === 'leave' && !arg) arg = '10';
    if (policy === 'cap' && !arg) arg = '500';
    const cur = await this.sh(device, 'cat ' + DIR + '/policy.conf');
    const lines = cur.split('\n').map(l => l.replace(/\r$/, '')).filter(l => l.trim() && !l.trim().startsWith(pkg + ' ') && l.trim() !== pkg);
    if (policy !== 'normal') lines.push([pkg, policy, (policy === 'leave' || policy === 'cap') ? arg : ''].join(' ').trim());
    else lines.push(pkg + ' normal');            // 写一次 normal，让守护进程撤掉之前的限制
    const b64 = Buffer.from(lines.join('\n') + '\n').toString('base64');
    await this.sh(device, 'echo ' + b64 + ' | base64 -d > ' + DIR + '/policy.conf');
    this.at[device] = 0;
    const label = { keep: '常驻', normal: '正常', limit: '限制后台', leave: '离开 ' + arg + ' 分钟就关', cap: '超过 ' + arg + 'MB 就关', off: '彻底关' }[policy];
    return (NAMES[pkg] || pkg) + ' → ' + label + '（15 秒内生效）';
  }
  async killNow({ device, pkg }) {
    device = device || this.devices[0];
    if (!/^[\w.]+$/.test(pkg || '')) throw new Error('包名不对');
    const out = await this.sh(device, `n=0; for p in $(ps -A -o PID,NAME | awk -v p=${pkg} '$2==p || index($2, p":")==1 {print $1}'); do kill -9 $p && n=$((n+1)); done; echo $n`);
    this.at[device] = 0;
    return '已关掉 ' + (NAMES[pkg] || pkg) + '（' + (parseInt(out) || 0) + ' 个进程）';
  }
  // 把电脑上的 memd.sh 更新到平板并重启守护进程（改了脚本后用）
  async deploy({ device }) {
    device = device || this.devices[0];
    const local = path.join(this.hub.root, 'modules', 'starry_mem', 'memd.sh');
    await run(this.exe, ['-s', this.serial(device), 'push', local, '/data/local/tmp/memd.sh'], { timeoutMs: 20000 });
    await this.sh(device, `M=/data/adb/modules/starry_mem; [ -d /data/adb/modules_update/starry_mem ] && M=/data/adb/modules_update/starry_mem; cp /data/local/tmp/memd.sh $M/memd.sh; chmod 755 $M/memd.sh; kill $(cat ${DIR}/pid) 2>/dev/null; (nohup sh $M/memd.sh >/dev/null 2>&1 &); echo ok`);
    this.at[device] = 0;
    return '内存管家已更新并重启';
  }

  actions() {
    return { setPolicy: a => this.setPolicy(a || {}), killNow: a => this.killNow(a || {}), deploy: a => this.deploy(a || {}) };
  }
}
module.exports = MemoryAdapter;
