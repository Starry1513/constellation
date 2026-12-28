const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { classifyNotification, extractOtp } = require('../lib/notif-classify');

describe('notif-classify: 验证码提取与私信/普通通知分辨', () => {
  it('提取中文与英文短信验证码', () => {
    assert.equal(extractOtp('10698800', '【群星验证】您的登录验证码为 849206，5分钟内有效。'), '849206');
    assert.equal(extractOtp('支付宝', '校验码：392814（请勿告知他人）'), '392814');
    assert.equal(extractOtp('Google', 'Your verification code is 718293.'), '718293');
    assert.equal(extractOtp('Apple', '194028 是你的 Apple ID 验证码'), '194028');
    assert.equal(extractOtp('顺丰速运', '您的快递已放入丰巢，取件码 482910'), '482910');
    assert.equal(extractOtp('GitHub', 'Your authentication code is 620419.'), '620419');
    assert.equal(extractOtp('美团', '【美团】482910（登录验证，请勿泄露）'), '482910');
  });

  it('不把金额、日期、手机号误判成验证码', () => {
    assert.equal(extractOtp('招商银行', '您尾号 8812 消费人民币 1299.00 元'), null);
    assert.equal(extractOtp('日历', '2026-12-18 下午 14:30 开会'), null);
    assert.equal(extractOtp('微信', '我的手机号是 13800138000'), null);
  });

  it('正确识别微信/QQ/飞书私信并过滤微信登录提示', () => {
    const wx = classifyNotification({ pkg: 'com.tencent.mm', app: '微信', title: '林深', text: '接口联调好了吗？', rid: 'rid-1' });
    assert.equal(wx.kind, 'dm');

    const wxLogin = classifyNotification({ pkg: 'com.tencent.mm', app: '微信', title: '微信', text: 'Windows 微信已登录' });
    assert.equal(wxLogin.kind, 'other');
  });

  it('正确区分小红书私信 vs 点赞/推荐推送', () => {
    const xhsDm = classifyNotification({ pkg: 'com.xingin.xhs', app: '小红书', title: '小星', text: '给你发了一条私信：这个教程太棒了' });
    assert.equal(xhsDm.kind, 'dm');

    const xhsLike = classifyNotification({ pkg: 'com.xingin.xhs', app: '小红书', title: '小红书', text: 'momo 赞了你的笔记' });
    assert.equal(xhsLike.kind, 'other');

    const xhsPush = classifyNotification({ pkg: 'com.xingin.xhs', app: '小红书', title: '为你推荐', text: '限时优惠活动开始啦' });
    assert.equal(xhsPush.kind, 'other');
  });

  it('正确区分抖音私信 vs 直播/推荐推送', () => {
    const dyDm = classifyNotification({ pkg: 'com.ss.android.ugc.aweme', app: '抖音', title: '阿哲', text: '发来一条私信：[视频]' });
    assert.equal(dyDm.kind, 'dm');

    const dyLive = classifyNotification({ pkg: 'com.ss.android.ugc.aweme', app: '抖音', title: '抖音', text: '你关注的主播正在直播，快来看看' });
    assert.equal(dyLive.kind, 'other');
  });

  it('短信验证码优先归类为 otp 并返回 code', () => {
    const sms = classifyNotification({ pkg: 'com.oplus.mms', app: '信息', title: '10690000', text: '【GitHub】动态验证码 552901，切勿泄露', rid: 'rid-sms' });
    assert.equal(sms.kind, 'otp');
    assert.equal(sms.otp, '552901');
  });
});
