const test = require("node:test")
const assert = require("node:assert/strict")
const workspace = require("../miniprogram/frame/workspace")
const { FrameSession } = require("../miniprogram/frame/session")

function page(name) {
  let instance
  global.Page = (definition) => {
    instance = { ...definition, data: { ...definition.data } }
    instance.setData = (patch) => Object.assign(instance.data, patch)
  }
  const modulePath = require.resolve("../miniprogram/pages/" + name + "/index.js")
  delete require.cache[modulePath]
  require(modulePath)
  delete global.Page
  return instance
}

const store = new Map()
global.wx = {
  getStorageSync: (key) => store.get(key),
  setStorageSync: (key, value) => store.set(key, value),
  removeStorageSync: (key) => store.delete(key),
  switchTab() {},
}

test("地址失败后可重试，离开页面后旧请求不能接管新会话", async (t) => {
  const connect = page("connect")
  connect.onShow()
  connect.editAddress({ detail: { value: "127.0.0.1:1" } })
  const create = t.mock.method(FrameSession, "wifi", () => ({
    async status() { throw new Error("request:fail") },
    async close() {},
  }))
  await connect.connectWifi()
  assert.equal(connect.data.busy, false)
  assert.ok(connect.data.error)
  let complete
  create.mock.mockImplementation(() => ({
    status: () => new Promise(resolve => { complete = resolve }),
    async close() {},
  }))
  const pending = connect.connectWifi()
  connect.onHide()
  complete()
  await pending
  assert.equal(workspace.current(), null)
  assert.equal(connect.data.busy, false)
  connect.onUnload()
})

test("未配网时允许先设置网络，断开后清理后台组件和首页的旧网络", async (t) => {
  const connect = page("connect")
  const widgets = page("widgets")
  const session = {
    link: { kind: "bluetooth", deviceId: "test" },
    identity: "device",
    label: () => "Test",
    async status() {},
    async wifiStatus() { return { configured: false, connected: false } },
    async syncClock() {},
    async pictures() { return { pictures: [], next: "" } },
    prewarmWifi() {},
    close() {},
  }
  t.mock.method(FrameSession, "bluetooth", () => session)
  connect.onShow()
  await connect.connectBluetooth({ name: "Test" })
  assert.equal(connect.data.step, "")
  await connect.openDeviceWifi()
  assert.equal(connect.data.step, "deviceWifi")
  widgets.onShow()
  widgets.setData({ items: [{ id: "old" }], editing: "old", body: "private", kind: "memo" })
  widgets.onHide()
  connect.setData({ homeWifiMessage: "old", wifiPassword: "test" })
  workspace.close()
  assert.deepEqual(widgets.data.items, [])
  assert.equal(widgets.data.body, "")
  assert.equal(widgets.data.editing, "")
  assert.equal(connect.data.homeWifiMessage, "")
  assert.equal(connect.data.wifiPassword, "")
  connect.onUnload()
  widgets.onUnload()
})

test("首次打开显示按键图，重新进入和普通连接面板不再展示", () => {
  store.clear()
  const home = page("connect")
  home.onShow()
  assert.equal(home.data.step, "guide")
  home.openConnect()
  assert.equal(home.data.step, "connect")
  home.onUnload()
  const next = page("connect")
  next.onShow()
  assert.equal(next.data.step, "")
  next.onUnload()
})

test("恢复出厂后打开一次配对指引，关闭后仍可手动查看", () => {
  store.clear()
  store.set("lf-guide-seen", true)
  store.set("lf-repair-guide", true)
  const home = page("connect")
  home.onShow()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.afterReset, true)
  home.closeSheet()
  home.onHide()
  home.onShow()
  assert.equal(home.data.step, "")
  home.openGuide()
  assert.equal(home.data.step, "guide")
  home.onUnload()
})

test("重命名区分保留名称和可用中文名", () => {
  const gallery = page("gallery")
  for (const [value, valid] of [["  ", false], ["weather.bin", false], ["晚霞", true]]) {
    gallery.editRename({ detail: { value } })
    assert.equal(gallery.data.canRename, valid)
  }
})

test("首页纹理仅应用后保存，切换设备不串色，兼容旧纯色", () => {
  store.clear()
  store.set("lf-cover-tone-A", "tone-coral")
  const home = page("connect")
  home.onFrameStatus({ identity: "A" }, null)
  assert.equal(home.data.coverTone, "tone-coral")
  home.chooseCoverTone()
  home.previewTone({ currentTarget: { dataset: { tone: "print-dots" } } })
  home.closeSheet()
  assert.equal(store.get("lf-cover-tone-A"), "tone-coral")
  home.chooseCoverTone()
  home.previewTone({ currentTarget: { dataset: { tone: "print-ridge" } } })
  home.applyTone()
  assert.equal(store.get("lf-cover-tone-A"), "print-ridge")
  home.chooseCoverTone()
  home.onFrameStatus({ identity: "B" }, null)
  home.applyTone()
  assert.equal(home.data.coverTone, "tone-mint")
  assert.equal(store.has("lf-cover-tone-B"), false)
  home.onFrameStatus({ identity: "A" }, null)
  assert.equal(home.data.patterned, true)
  assert.equal(home.data.coverTone, "print-ridge")
})
