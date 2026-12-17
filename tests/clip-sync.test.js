const test = require('node:test');
const assert = require('node:assert/strict');
const ClipAdapter = require('../adapters/service/clip');
const StarlinkAdapter = require('../adapters/link/starlink');
const phoneClipd = require('../lib/phone-clipd');

function makeEnv({
  online = true,
  pair = 'paired',
  supportsClip = true,
  tcpPort = 1716,
  writeMode = 'allow',
  readMode = 'allow',
  dupLines = 0,
  logcatReply = '12-14 12:43:04.456 17574 18475 D ClipboardService: clipboardAccessAllowed: op=30 result=true callingPackage=com.starry.link',
  hooked = true,
} = {}) {
  const clip = new ClipAdapter();
  clip.pc = { stop() {}, mark() {} };
  const slAdapter = new StarlinkAdapter();
  const sentPackets = [];

  const x9Sl = { id: 'sl-x9', name: '群星·OPPO Find X9 Ultra', pair, via: online ? 'lan' : null };
  const devicesMap = new Map([[x9Sl.id, x9Sl]]);

  slAdapter.sl = {
    tcpPort,
    devices: devicesMap,
    connected: (d) => !!(d && online),
    supports: (_d, cap) => cap === 'kdeconnect.clipboard' && supportsClip,
    send: (d, pkt) => { sentPackets.push({ to: d.id, pkt }); return online; },
  };
  slAdapter.hubMap = { x9: x9Sl.id };
  slAdapter.toast = () => {};
  slAdapter.push = () => {};

  const fakeAdb = {
    serialFor: (id) => (id === 'x9' ? '192.168.110.24:38411' : null),
    adb: async (args) => {
      const cmd = args.join(' ');
      if (cmd.includes('appops get com.starry.link WRITE_CLIPBOARD')) {
        return {
          code: 0,
          out: `WRITE_CLIPBOARD: ${writeMode}\n---\nREAD_CLIPBOARD: ${readMode}\n---\n${dupLines}\n`,
        };
      }
      if (cmd.includes('logcat -c')) return { code: 0, out: '' };
      if (cmd.includes('logcat -d')) return { code: 0, out: logcatReply + '\n' };
      if (cmd.includes('starry_clipd.pid')) {
        return {
          code: 0,
          out: `RUNNING:3100:${phoneClipd.SCRIPT_VER}\npackage:/data/app/com.starry.link/base.apk\n`,
        };
      }
      return { code: 0, out: '' };
    },
  };

  const hubDevices = [
    { id: 'mac', name: '我的 Mac', type: 'pc', self: true },
    { id: 'x9', name: 'OPPO Find X9 Ultra', type: 'phone', adb: { serial: '3B164B00A7C00000' } },
  ];

  const hub = {
    devices: hubDevices,
    device: (id) => hubDevices.find((d) => d.id === id),
    adapter: (name) => (name === 'clip' ? clip : name === 'starlink' ? slAdapter : name === 'adb' ? fakeAdb : null),
    poll: async () => {},
  };
  clip.hub = hub;
  slAdapter.hub = hub;
  if (hooked) slAdapter.hookClip();

  return { clip, slAdapter, fakeAdb, x9Sl, sentPackets };
}

test('剪贴板共享状态：链路正常且权限/守护就绪时显示双向正常', () => {
  const { clip } = makeEnv();
  clip.phoneClip.x9 = { ok: true, status: 'running', pid: 3100 };
  clip.phonePerms.x9 = { writeMode: 'allow', readMode: 'allow', writeAllowed: true, readAllowed: true, legacyDupCount: 0 };

  const st = clip.syncStatus({ id: 'x9', name: 'OPPO Find X9 Ultra' });
  assert.equal(st.state, 'ok');
  assert.equal(st.pcToPhone.ok, true);
  assert.equal(st.phoneToPc.ok, true);
  assert.equal(st.issues.length, 0);
  assert.match(st.summary, /双向正常/);
});

test('剪贴板共享状态：准确识别星链离线、WRITE_CLIPBOARD 拒绝、1716 端口冲突和旧守护重复', () => {
  const off = makeEnv({ online: false });
  const stOff = off.clip.syncStatus({ id: 'x9' });
  assert.equal(stOff.state, 'bad');
  assert.equal(stOff.pcToPhone.ok, false);
  assert.match(stOff.summary, /星链不在线/);

  const denied = makeEnv();
  denied.clip.phonePerms.x9 = { writeMode: 'ignore', readMode: 'allow', writeAllowed: false, readAllowed: true, legacyDupCount: 0 };
  const stDenied = denied.clip.syncStatus({ id: 'x9' });
  assert.equal(stDenied.state, 'bad');
  assert.equal(stDenied.pcToPhone.ok, false);
  assert.match(stDenied.pcToPhone.reason, /WRITE_CLIPBOARD=ignore/);

  const warnEnv = makeEnv({ tcpPort: 1717 });
  warnEnv.clip.phoneClip.x9 = { ok: true, status: 'running', pid: 3100 };
  warnEnv.clip.phonePerms.x9 = { writeMode: 'allow', readMode: 'allow', writeAllowed: true, readAllowed: true, legacyDupCount: 2 };
  const stWarn = warnEnv.clip.syncStatus({ id: 'x9' });
  assert.equal(stWarn.state, 'warn');
  assert.equal(stWarn.portConflict, true);
  assert.equal(stWarn.legacyDupCount, 2);
  assert.ok(stWarn.issues.some((x) => x.includes('1716')));
  assert.ok(stWarn.issues.some((x) => x.includes('旧版剪贴板守护')));
});

test('clip.probe() 自动补挂星链剪贴板转发（防止热重载或加载顺序反转导致静默脱钩）', async () => {
  const { clip, sentPackets } = makeEnv({ hooked: false });
  assert.equal(clip._starlinkHooked, undefined);

  const probed = await clip.probe();
  assert.equal(clip._starlinkHooked, true);
  assert.equal(probed.mac.hooked, true);
  assert.equal(probed.x9.sync.pcToPhone.ok, true);

  clip.set('after-auto-hook', 'pc');
  assert.equal(sentPackets.length, 1);
  assert.equal(sentPackets[0].pkt.body.content, 'after-auto-hook');
});

test('clip.testSync 端到端实测电脑 → 手机：校验 ClipboardService op=30 写入回执并记录耗时', async () => {
  const { clip, sentPackets } = makeEnv();
  const report = await clip.actions().testSync({ device: 'x9' });

  assert.match(report, /^✓ OPPO Find X9 Ultra：电脑 → 手机实测通过/);
  assert.equal(sentPackets.length, 1);
  assert.equal(sentPackets[0].pkt.type, 'kdeconnect.clipboard');
  assert.ok(clip.lastTest.x9.ok);
  assert.equal(clip.lastTest.x9.verified, true);
  assert.equal(typeof clip.lastTest.x9.ms, 'number');
});

test('clip.testSync 端到端实测失败时准确报告手机侧拒绝写剪贴板', async () => {
  const { clip } = makeEnv({ writeMode: 'default' });
  const report = await clip.actions().testSync({ device: 'x9' });

  assert.match(report, /^✗ OPPO Find X9 Ultra：手机拒绝后台写剪贴板/);
  assert.equal(clip.lastTest.x9.ok, false);
});

test('phoneClipd.checkClipPerms 正确解析 WRITE/READ 权限与旧守护数量', async () => {
  const fakeAdb = {
    adb: async () => ({
      code: 0,
      out: 'WRITE_CLIPBOARD: allow; time=+1m ago\n---\nREAD_CLIPBOARD: allow; time=+1m ago\n---\n4\n',
    }),
  };
  const perms = await phoneClipd.checkClipPerms(fakeAdb, '192.168.110.24:38411');
  assert.equal(perms.writeAllowed, true);
  assert.equal(perms.readAllowed, true);
  assert.equal(perms.legacyDupCount, 2);
});
