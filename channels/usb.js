// 有线 ADB 通道（USB 数据线直连）：不依赖 Wi-Fi 或内网穿透
module.exports = {
  label: '有线 ADB',
  async probe(ch, dev, ctx) {
    const adb = ctx.hub && ctx.hub.adapter('adb');
    const usb = adb && adb.usbFor ? adb.usbFor(dev.id) : null;
    if (!usb) return { ok: false, err: '未插数据线' };
    return { ok: true, serial: usb, ms: 1, label: '有线 ADB' };
  }
};
