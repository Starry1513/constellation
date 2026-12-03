// 适配器基类。每个工具（Tailscale / adb / KDE Connect / scrcpy …）实现一个，把自己包成统一接口。
// 中台只认这个契约，不认具体工具 —— 换工具 = 换适配器，界面和用法不变。
class Adapter {
  constructor(id, capabilities) {
    this.id = id;
    this.capabilities = capabilities || []; // 这个适配器提供哪些能力
    this.hub = null;
  }
  async init(hub) { this.hub = hub; }
  // 返回 { [deviceId]: {...该设备在本能力下的状态} }；以 _ 开头的键当作适配器自己的备注
  async probe() { return {}; }
  // 返回 { 动作名: async (args) => 结果 }
  actions() { return {}; }
}
module.exports = Adapter;
