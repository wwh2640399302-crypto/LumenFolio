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

for (const first of ["A", "B"]) {
  test(`手动输入 B 地址时旧蓝牙重连不能接管会话（${first} 先回包）`, async (t) => {
    const connector = require("../miniprogram/frame/connector")
    const home = page("connect")
    const a = new FrameSession({ kind: "bluetooth", deviceId: "ble-A", async close() {} })
    const b = new FrameSession({ kind: "wifi", host: "192.0.2.20", async close() {} })
    a.identity = "aa:bb:cc:dd:ee:00"
    b.identity = "aa:bb:cc:dd:ee:10"
    let answerA, answerB
    a.status = () => new Promise(resolve => { answerA = () => resolve({ identity: a.identity }) })
    b.status = () => new Promise(resolve => { answerB = () => resolve({ identity: b.identity }) })
    a.syncClock = b.syncClock = async () => {}
    t.mock.method(FrameSession, "bluetooth", () => a)
    t.mock.method(FrameSession, "wifi", () => b)
    store.set("lastFrame", { identity: a.identity, deviceId: a.link.deviceId })
    home.setData({ address: b.link.host, hasHistory: true })
    connector.start()
    t.after(() => {
      connector.stop()
      workspace.attachConnector(null)
      workspace.close()
      store.clear()
    })

    const reconnecting = connector.reconnect("backoff")
    const manual = home.connectWifi()
    if (first === "A") {
      answerA()
      await reconnecting
      answerB()
    } else {
      answerB()
      await manual
      answerA()
    }
    await Promise.all([reconnecting, manual])
    assert.equal(workspace.current()?.identity, b.identity)
    assert.equal(store.get("lastFrame").identity, b.identity)
    assert.equal(store.get("lastFrame").deviceId, "")
    assert.equal(a.closed, true)
    assert.equal(b.closed, false)
    assert.equal(connector.getState().connecting, false)
    assert.equal(home.data.error, "")
  })
}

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
  store.delete("lastFrame")
  // 隐藏页已退订 workspace 避免后台无效刷新，重新进入时立即清空旧会话敏感状态。
  widgets.onShow()
  connect.onShow()
  assert.deepEqual(widgets.data.items, [])
  assert.equal(widgets.data.body, "")
  assert.equal(widgets.data.editing, "")
  assert.equal(connect.data.homeWifiMessage, "")
  assert.equal(connect.data.wifiPassword, "")
  connect.onUnload()
  widgets.onUnload()
})

test("首次打开及从未连接过冷启动时显示快速开始，同次启动切回或已连接过不再弹出", () => {
  store.clear()
  const home = page("connect")
  home.onShow()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.firstGuide, true)
  home.openConnect()
  assert.equal(home.data.step, "connect")
  home.closeSheet()
  home.onHide()
  home.onShow()
  assert.equal(home.data.step, "")
  home.onUnload()
  // 从未连接过（无 lastFrame）时，下次冷启动仍应弹出快速开始。
  const next = page("connect")
  next.onShow()
  assert.equal(next.data.step, "guide")
  assert.equal(next.data.firstGuide, true)
  next.onUnload()
  // 有连接记录后，冷启动不再自动弹出快速开始。
  store.set("lastFrame", { identity: "aa:bb:cc:dd:ee:00", deviceId: "dev-1", name: "Frame" })
  const returning = page("connect")
  returning.onShow()
  assert.equal(returning.data.step, "")
  returning.onUnload()
  // 异常空对象 lastFrame 不应压制从未连接过的首次引导。
  store.set("lastFrame", {})
  const emptyHistory = page("connect")
  emptyHistory.onShow()
  assert.equal(emptyHistory.data.step, "guide")
  assert.equal(emptyHistory.data.firstGuide, true)
  emptyHistory.onUnload()
})

test("恢复出厂后打开一次配对指引，关闭后仍可手动查看且不残留重置提示", () => {
  store.clear()
  store.set("lf-guide-seen", true)
  store.set("lf-repair-guide", true)
  const home = page("connect")
  home.onShow()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.afterReset, true)
  home.openGuide()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.afterReset, false)
  home.closeSheet()
  home.onHide()
  home.onShow()
  assert.equal(home.data.step, "")
  home.openGuide()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.afterReset, false)
  home.onUnload()
})

test("忘记设备后回到连接页自动弹出一次快速开始，且不带恢复出厂提示", async (t) => {
  store.clear()
  store.set("lf-guide-seen", true)
  store.set("lastFrame", { identity: "aa:bb:cc:dd:ee:00", deviceId: "dev-1", name: "Frame" })
  const prevShowModal = global.wx.showModal
  const prevShowToast = global.wx.showToast
  global.wx.showModal = ({ success }) => success && success({ confirm: true })
  global.wx.showToast = () => {}
  try {
    const settings = page("firmware")
    settings.forgetDevice()
    assert.equal(store.get("lastFrame"), undefined)
    assert.equal(store.get("lf-forget-guide"), true)
    settings.onUnload && settings.onUnload()
  } finally {
    global.wx.showModal = prevShowModal
    global.wx.showToast = prevShowToast
  }
  const home = page("connect")
  home.onShow()
  assert.equal(home.data.step, "guide")
  assert.equal(home.data.afterReset, false)
  assert.equal(home.data.firstGuide, true)
  assert.equal(store.get("lf-forget-guide"), undefined)
  home.closeSheet()
  home.onHide()
  home.onShow()
  assert.equal(home.data.step, "")
  home.openGuide()
  assert.equal(home.data.step, "guide")
  // 成功直连后清除残留的引导标记，避免后续普通断连误弹。
  store.set("lf-repair-guide", true)
  store.set("lf-forget-guide", true)
  home.editAddress({ detail: { value: "127.0.0.1:8080" } })
  t.mock.method(FrameSession, "wifi", () => ({
    identity: "aa:bb:cc:dd:ee:00",
    link: { kind: "wifi" },
    label: () => "Frame",
    async status() { return { identity: "aa:bb:cc:dd:ee:00" } },
    async close() {},
  }))
  await home.connectWifi()
  assert.equal(store.get("lf-repair-guide"), undefined)
  assert.equal(store.get("lf-forget-guide"), undefined)
  workspace.close()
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
