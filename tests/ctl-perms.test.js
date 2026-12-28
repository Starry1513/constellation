const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const CtlAdapter = require('../adapters/link/ctl');
const mac = require('../lib/mac');

describe('星枢权限检测与无线 ADB 合并', () => {
  it('parsePhonePerms 正确解析全部已授权的安卓权限', () => {
    const raw = [
      'A11Y_EN=1',
      'A11Y_SVCS=com.starry.link/com.starry.link.android.Ctl:com.other/.Svc',
      'NOTIF=com.starry.link/com.starry.link.android.NotifListener',
      'WSS=      android.permission.WRITE_SECURE_SETTINGS: granted=true',
      'WCLIP=WRITE_CLIPBOARD: allow; time=+5m ago',
      'RCLIP=READ_CLIPBOARD: allow; time=+2m ago',
      'SENS=RECEIVE_SENSITIVE_NOTIFICATIONS: allow',
      'CLIPD=11503',
      'IDLE=user,com.starry.link,10579',
      'WADB_EN=1',
      'WADB_TIME=0',
      'ROOT=uid=0(root) gid=0(root) context=u:r:ksu:s0',
      'SHIZUKU=package:/data/app/moe.shizuku.privileged.api/base.apk',
      'KEEPER=/data/adb/modules/adb_wifi_keeper'
    ].join('\n');

    const res = CtlAdapter.parsePhonePerms(raw, { svcLive: true });
    assert.equal(res.summary.total, 6);
    assert.equal(res.summary.ok, 6);
    assert.equal(res.summary.warn, 0);
    assert.equal(res.summary.fail, 0);
    assert.equal(res.root, true);
    assert.equal(res.shizuku, true);
    assert.equal(res.keeper, true);
    assert.ok(res.items.every(x => x.status === 'ok'));
  });

  it('parsePhonePerms 正确识别缺失与待优化权限', () => {
    const raw = [
      'A11Y_EN=0',
      'A11Y_SVCS=null',
      'NOTIF=com.starry.link/com.starry.link.android.NotifListener',
      'WSS=android.permission.WRITE_SECURE_SETTINGS: granted=false',
      'WCLIP=WRITE_CLIPBOARD: allow',
      'RCLIP=READ_CLIPBOARD: allow',
      'SENS=RECEIVE_SENSITIVE_NOTIFICATIONS: ignore',
      'CLIPD=',
      'IDLE=',
      'WADB_EN=1',
      'WADB_TIME=604800000',
      'ROOT=',
      'SHIZUKU=',
      'KEEPER='
    ].join('\n');

    const res = CtlAdapter.parsePhonePerms(raw, { svcLive: false });
    const byId = Object.fromEntries(res.items.map(x => [x.id, x]));
    assert.equal(byId.a11y.status, 'fail');
    assert.equal(byId.wss.status, 'fail');
    assert.equal(byId.clip.status, 'warn');      // 读写已开但 clipd 未运行
    assert.equal(byId.notif.status, 'warn');     // 通知监听已开但敏感通知被拒
    assert.equal(byId.battery.status, 'warn');   // 未加白名单
    assert.equal(byId.wadb.status, 'warn');      // 无线调试开但未设永不过期
    assert.equal(res.root, false);
  });

  it('inspectPhonePerms 在 ADB 离线时优雅降级不报错', async () => {
    const ctl = new CtlAdapter();
    ctl.hub = {
      devices: [{ id: 'neo8', name: '真我 Neo8', type: 'phone' }],
      device: id => (id === 'neo8' ? { id: 'neo8', name: '真我 Neo8', type: 'phone' } : null),
      adapter: name => (name === 'starlink' ? { ctl: true, linkOnline: () => true } : null),
      tool: () => 'adb'
    };
    ctl.st = { neo8: { svc: true, sl: true } };

    const rep = await ctl.inspectPhonePerms('neo8');
    assert.equal(rep.device, 'neo8');
    assert.equal(rep.adbOnline, false);
    assert.equal(rep.slOnline, true);
    assert.equal(rep.items.length, 6);
    assert.equal(rep.items.find(x => x.id === 'a11y').status, 'ok');
    assert.equal(rep.items.find(x => x.id === 'wadb').status, 'fail');
  });

  it('mac.openPermSettings 拒绝未知系统设置键', () => {
    assert.ok(mac.PERM_SETTINGS.accessibility);
    assert.ok(mac.PERM_SETTINGS.automation);
    assert.ok(mac.PERM_SETTINGS.notifications);
    assert.ok(mac.PERM_SETTINGS.bluetooth);
    assert.throws(() => mac.openPermSettings('evil_key'), /未知的系统设置项|仅 macOS/);
  });

  it('ui/index.html 已将无线 ADB 并入星枢并区分手机端与 Mac 端权限检测', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
    assert.equal(html.includes('data-tab="wadb"'), false, '导航栏不应再有独立的无线 ADB 标签');
    assert.equal(html.includes('<section id="wadb">'), false, '不应再有独立的 #wadb section');
    assert.equal(html.includes("['wadb','无线 ADB']"), false, 'GROUPS.manage.tabs 不应再包含 wadb');

    const ctlSec = html.slice(html.indexOf('<section id="control">'), html.indexOf('<section id="feat">'));
    assert.ok(ctlSec.includes('id="ctl-perms-card"'), '星枢顶部应包含本机权限检测卡片');
    assert.ok(ctlSec.includes('id="ctl-wadb-anchor"'), '无线 ADB 区域应已并入星枢');
    assert.ok(ctlSec.includes('id="wdlink"'), '无线 ADB × 群星 Link 卡片应在星枢内');
    assert.ok(ctlSec.includes('id="wdauto"'), '无线 ADB 保活卡片应在星枢内');
    assert.ok(html.includes("if(jumpWadb) t='control'"), 'goTab("wadb") 应兼容跳转到星枢');
    assert.ok(html.includes("ctlCall(devId,'phonePerms',{})"), '手机端应调用 phonePerms');
    assert.ok(html.includes("ctlCall(undefined,'macPerms',{})"), 'Mac 端应调用 macPerms');
  });
});
