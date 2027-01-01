const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")

const ROOT = path.resolve(__dirname, "../miniprogram")

function loadComponent(relPath, stubs = {}) {
  const saved = new Map()
  for (const [id, exportsObj] of Object.entries(stubs)) {
    const resolved = require.resolve(id)
    saved.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }
  }
  const prevComponent = global.Component
  let def = null
  global.Component = (definition) => { def = definition }
  const target = require.resolve(path.join(ROOT, relPath))
  delete require.cache[target]
  try {
    require(target)
  } finally {
    global.Component = prevComponent
    for (const [resolved, old] of saved.entries()) {
      if (old) require.cache[resolved] = old
      else delete require.cache[resolved]
    }
  }
  return def
}

function loadPage(relPath, stubs = {}) {
  const saved = new Map()
  for (const [id, exportsObj] of Object.entries(stubs)) {
    const resolved = require.resolve(id)
    saved.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }
  }
  const prevPage = global.Page
  let def = null
  global.Page = (definition) => { def = definition }
  const target = require.resolve(path.join(ROOT, relPath))
  delete require.cache[target]
  try {
    require(target)
  } finally {
    global.Page = prevPage
    for (const [resolved, old] of saved.entries()) {
      if (old) require.cache[resolved] = old
      else delete require.cache[resolved]
    }
  }
  return def
}

test("status-info: attached 阶段立即同步真实状态，且相同内容跳过冗余 setData", () => {
  let battery = 85
  const session = {
    activeKind: () => "bluetooth",
    link: { kind: "bluetooth", connected: true },
    statusError: false,
    lastStatus: { battery_percent: battery, charge: "charging", temperature_c: 24.5, humidity_pct: 50 },
  }
  const wsPath = path.join(ROOT, "frame/workspace.js")
  const connPath = path.join(ROOT, "frame/connector.js")
  const def = loadComponent("components/status/index.js", {
    [wsPath]: { current: () => session, subscribe: () => () => {} },
    [connPath]: { getState: () => ({ phase: "online", btAvailable: true, hasHistory: true }), subscribe: () => () => {} },
  })
  const calls = []
  const inst = {
    data: structuredClone(def.data),
    ...def.methods,
    setData(patch) {
      calls.push(patch)
      Object.assign(this.data, patch)
    },
  }
  def.lifetimes.attached.call(inst)
  assert.equal(calls.length, 1)
  assert.equal(inst.data.connected, true)
  assert.equal(inst.data.state, "online")
  assert.equal(inst.data.connectionText, "蓝牙已连接")
  assert.match(inst.data.batteryText, /85%/)
  assert.match(inst.data.environmentText, /24\.5°C/)

  // 重复同步且状态未变时，不再下发 setData
  inst.syncFromSession()
  assert.equal(calls.length, 1)

  // 仅电量变化时，只更新 batteryText
  session.lastStatus = { ...session.lastStatus, battery_percent: 86 }
  inst.syncFromSession()
  assert.equal(calls.length, 2)
  assert.deepEqual(Object.keys(calls[1]), ["batteryText"])
})

test("gallery: 退出 wx.previewImage 返回时保持在线展开态与预览文件，普通切页正常释放", () => {
  const released = []
  const retained = []
  let previewOpts = null
  const session = {
    identity: "38:44:be:cf:25:88",
    link: { kind: "wifi" },
    lastStatus: { mounted: true, usb_state: "disabled", card_id: "c1", usb_revision: 0, gallery_version: 1 },
  }
  global.wx = {
    previewImage(opts) { previewOpts = opts },
    getStorageSync: () => "",
    setStorageSync: () => {},
    removeStorageSync: () => {},
  }
  const wsPath = path.join(ROOT, "frame/workspace.js")
  const connPath = path.join(ROOT, "frame/connector.js")
  const thumbPath = path.join(ROOT, "frame/thumb.js")
  const livePath = path.join(ROOT, "frame/live.js")
  const memoPath = path.join(ROOT, "frame/memo-font.js")
  const realThumb = require(thumbPath)
  const def = loadPage("pages/gallery/index.js", {
    [wsPath]: { current: () => session, subscribe: () => () => {} },
    [connPath]: { getState: () => ({ connecting: false, hasHistory: true }), subscribe: () => () => {} },
    [livePath]: { observe() {}, detach() {} },
    [memoPath]: { subscribeMemoSong: () => () => {}, requestMemoSong() {} },
    [thumbPath]: {
      ...realThumb,
      retainFile: (p) => { if (p) retained.push(p) },
      releaseFile: (p) => { if (p) released.push(p) },
    },
  })
  const page = {
    ...def,
    data: {
      ...structuredClone(def.data),
      connected: true,
      snapshot: false,
      selected: "photo.bin",
      preview: "wxfile://usr/thumb-1.bmp",
      rule: { id: "photo.bin", enabled: true, minutes: 30, label: "30 分钟" },
      pictures: [{ id: "photo.bin", name: "photo", enabled: true }],
    },
    cachedSession: session,
    thumbPath: "wxfile://usr/thumb-1.bmp",
    setData(patch) { Object.assign(this.data, patch) },
    showSession() {
      this.showSessionCalls = (this.showSessionCalls || 0) + 1
      this.setData({ selected: "", preview: "", rule: null })
    },
  }

  // 在线预览放大 -> onHide -> onShow：应保留展开态与文件引用
  page.enlarge()
  assert.equal(previewOpts.current, "wxfile://usr/thumb-1.bmp")
  page.onHide()
  assert.deepEqual(released, [])
  page.onShow()
  assert.equal(page.showSessionCalls || 0, 0)
  assert.equal(page.data.selected, "photo.bin")
  assert.equal(page.data.preview, "wxfile://usr/thumb-1.bmp")
  assert.ok(page.data.rule)

  // previewImage 调用失败应清除标记，随后普通切页正常释放与重置
  global.wx.previewImage = (opts) => opts.fail()
  page.enlarge()
  page.onHide()
  assert.deepEqual(released, ["wxfile://usr/thumb-1.bmp"])
  page.onShow()
  assert.equal(page.showSessionCalls, 1)
  assert.equal(page.data.selected, "")
})

test("widget-target: isFreshStorage 要求五个存储标记齐全且一致", () => {
  const { storageSnapshot, isFreshStorage } = require(path.join(ROOT, "frame/widget-target.js"))
  const status = { identity: "A", card_id: 1, usb_revision: 2, storage_generation: 3, gallery_version: 4, mounted: true }
  const snap = storageSnapshot(status)
  assert.equal(isFreshStorage(snap, status), true)
  assert.equal(isFreshStorage(snap, { ...status, gallery_version: 5 }), false)
  assert.equal(isFreshStorage(snap, { ...status, mounted: false }), false)
  assert.equal(isFreshStorage(storageSnapshot({ identity: "A" }), status), false)
})

test("gallery/widgets/firmware: 代次未变时切回页面跳过重复刷新和进度条", async () => {
  const status = { identity: "A", card_id: 1, usb_revision: 2, storage_generation: 3, gallery_version: 4, mounted: true }
  const { storageSnapshot } = require(path.join(ROOT, "frame/widget-target.js"))
  const wsPath = path.join(ROOT, "frame/workspace.js")
  const connPath = path.join(ROOT, "frame/connector.js")
  const livePath = path.join(ROOT, "frame/live.js")
  const memoPath = path.join(ROOT, "frame/memo-font.js")

  // 1. gallery checkStorageGeneration
  const gallerySession = {
    ...status,
    link: { kind: "bluetooth" },
    lastStatus: status,
    checkStorageGeneration: async () => false,
  }
  const gDef = loadPage("pages/gallery/index.js", {
    [wsPath]: { current: () => gallerySession, subscribe: () => () => {} },
    [connPath]: { getState: () => ({ connecting: false, hasHistory: true }), subscribe: () => () => {} },
    [livePath]: { observe() {}, detach() {} },
    [memoPath]: { subscribeMemoSong: () => () => {}, requestMemoSong() {} },
  })
  let gRefreshCalls = 0
  const gPage = {
    ...gDef,
    data: { ...structuredClone(gDef.data), snapshot: false, busy: false, orderBusy: false },
    loadedSession: gallerySession,
    loadedStorage: storageSnapshot(status),
    pageHidden: false,
    setData(patch) { Object.assign(this.data, patch) },
    refresh: async () => { gRefreshCalls += 1 },
  }
  await gPage.checkStorageGeneration(gallerySession)
  assert.equal(gRefreshCalls, 0)
  // gallery_version 推进后必须重新刷新
  gallerySession.lastStatus = { ...status, gallery_version: 5 }
  await gPage.checkStorageGeneration(gallerySession)
  assert.equal(gRefreshCalls, 1)

  // 2. widgets bindSession + back()
  const wDef = loadPage("pages/widgets/index.js", {
    [wsPath]: { current: () => gallerySession, subscribe: () => () => {} },
    [livePath]: { observe() {}, detach() {} },
    [memoPath]: { ensureMemoSong: async () => true, isMemoSongReady: () => true, subscribeMemoSong: () => () => {}, requestMemoSong() {} },
  })
  let wLoadCalls = 0
  gallerySession.lastStatus = status
  const wPage = {
    ...wDef,
    data: { ...structuredClone(wDef.data), kind: "", itemsReady: true, items: [{ id: "LF-memo-1.bin" }] },
    owner: gallerySession,
    pageSession: gallerySession,
    listSession: gallerySession,
    listStorage: storageSnapshot(status),
    pageHidden: false,
    setData(patch) { Object.assign(this.data, patch) },
    loadItems: () => { wLoadCalls += 1 },
  }
  wPage.bindSession(gallerySession)
  assert.equal(wLoadCalls, 0)
  wPage.onHide()
  wPage.onShow()
  assert.equal(wLoadCalls, 0)
  wPage.back()
  assert.equal(wLoadCalls, 0)
  gallerySession.lastStatus = { ...status, gallery_version: 9 }
  wPage.bindSession(gallerySession)
  assert.equal(wLoadCalls, 1)

  // 3. firmware bindSession
  const fDef = loadPage("pages/firmware/index.js", {
    [wsPath]: { current: () => gallerySession, subscribe: () => () => {} },
    [livePath]: { observe() {}, detach() {}, diskBusy: () => false },
    [memoPath]: { subscribeMemoSong: () => () => {}, requestMemoSong() {} },
  })
  let fPlaylistCalls = 0
  let fWifiCalls = 0
  gallerySession.lastStatus = status
  gallerySession.label = () => "MyFrame"
  const fPage = {
    ...fDef,
    data: { ...structuredClone(fDef.data), playlist: { enabled: true, minutes: 30 }, wifi: { ssid: "lab" }, openSection: "" },
    owner: gallerySession,
    playlistSession: gallerySession,
    playlistStorage: storageSnapshot(status),
    wifiSession: gallerySession,
    setData(patch) { Object.assign(this.data, patch) },
    syncPlaylist: () => { fPlaylistCalls += 1 },
    loadWifi: () => { fWifiCalls += 1 },
    refreshUpgradeLock() {},
  }
  fPage.bindSession(gallerySession)
  assert.equal(fPlaylistCalls, 0)
  assert.equal(fWifiCalls, 0)
  gallerySession.lastStatus = { ...status, gallery_version: 10 }
  fPage.bindSession(gallerySession)
  assert.equal(fPlaylistCalls, 1)
  assert.equal(fWifiCalls, 0)
})

test("蓝牙订阅下延长电池轮询，后台不发请求", async () => {
  const session = {
    link: { statusNotify: true }, lastStatus: { charge: "idle" },
    activeKind: () => "bluetooth",
    liveStatus: () => assert.fail("background polling"),
  }
  const def = loadComponent("components/status/index.js", {
    [path.join(ROOT, "frame/workspace.js")]: { current: () => session },
  })
  const page = { ...def.methods, visible: true }
  assert.equal(page.pollIntervalMs(), 180000)
  session.lastStatus.display_state = "busy"
  assert.equal(page.pollIntervalMs(), 10000)
  session.lastStatus.charge = "charging"
  assert.equal(page.pollIntervalMs(), 3000)
  session.lastStatus = { charge: "charging" }
  assert.equal(page.pollIntervalMs(), 45000)
  session.link.statusNotify = false
  assert.equal(page.pollIntervalMs(), 10000)
  session.background = true
  await page.refresh()
})

test("设备信息按相框额定容量换算余量，复制诊断才读取历史，兼容旧固件", async t => {
  const previous = global.wx
  t.after(() => { global.wx = previous })
  let copied = ""
  global.wx = { setClipboardData: ({ data }) => { copied = data } }
  let calls = 0
  const session = {
    link: { kind: "bluetooth" },
    lastStatus: { battery_percent: 34, battery_mv: 3670, charge: "idle" },
    async batteryHistory() {
      calls++
      return {
        estimated_ma10: 165,
        filtered_mv: 3672, baseline_mv: 3990, ble_interval_us: 61250, ble_latency: 0,
        slp_state_s: [500, 60, 0], slp_state_cyc: [510, 960, 0],
        discharge_s: 172800,
        last_shutdown: [180, 3380, 4],
        charge_pins: 1,
        samples: [[120, 4164, null, 1], [0, 3670, 34, 0], ["private"]],
        charge_events: [[120, 4205, null, 2, "charging", 1, 1], [118, 4205, 100, 2, "full", 0, 0], ["private"]],
      }
    },
  }
  const page = loadPage("pages/firmware/index.js", {
    [path.join(ROOT, "frame/workspace.js")]: { current: () => session },
  })
  page.setData = patch => Object.assign(page.data, patch)
  await page.copyDiagnostics()
  assert.equal(calls, 0)
  for (const [capacity, expected] of [[1200, 408], [6000, 2040]]) {
    session.lastStatus.battery_capacity_mah = capacity
    page.renderDeviceInfo(session, session.lastStatus)
    assert.ok(page.data.deviceInfo.some(row => row[1] === "约 " + expected + " / " + capacity + " mAh"))
  }
  assert.equal(calls, 0)
  await page.copyDiagnostics()
  assert.equal(calls, 1)
  assert.match(copied, /charge_pins=1/)
  assert.match(copied, /estimated_avg_ma=16.5/)
  assert.match(copied, /filtered_mv=3672/)
  assert.match(copied, /baseline_mv=3990/)
  assert.match(copied, /ble_interval_us=61250/)
  assert.match(copied, /ble_latency=0/)
  assert.match(copied, /slp_state_s=500\/60\/0/)
  assert.match(copied, /slp_state_cyc=510\/960\/0/)
  assert.match(copied, /120,4164,,1/)
  assert.match(copied, /0,3670,34,0/)
  assert.match(copied, /last_shutdown_mv=3380/)
  assert.match(copied, /charge_age_s,mV,percent,pins,state,pending,edge/)
  assert.match(copied, /120,4205,,2,charging,1,1/)
  assert.match(copied, /118,4205,100,2,full,0,0/)
  page.renderDeviceInfo(session, { ...session.lastStatus, battery_percent: null, charge: "charging" })
  assert.equal(page.data.deviceInfo.some(row => row[0] === "电量估算"), false)
  assert.doesNotMatch(copied, /private/)
})
