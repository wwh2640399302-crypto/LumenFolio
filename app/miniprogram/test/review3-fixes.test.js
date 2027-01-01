const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")

const { readStorage, writeStorage, removeStorage } = require("../miniprogram/frame/storage")
const { withTimeout } = require("../miniprogram/frame/async")
const { subscribeSession, subscribeConnector, unsubscribePage } = require("../miniprogram/frame/page-session")
const { submitWifiForm } = require("../miniprogram/frame/wifi-form")
const { fetchThumbnailWithRetry } = require("../miniprogram/frame/thumb-loader")
const { FrameSession } = require("../miniprogram/frame/session")

function loadPage(relativePath, mocks = {}) {
  const pagePath = require.resolve(path.resolve(__dirname, "..", relativePath))
  const saved = new Map()
  for (const [modPath, exportsObj] of Object.entries(mocks)) {
    const resolved = require.resolve(path.resolve(__dirname, "..", modPath))
    saved.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }
  }
  const prevPage = global.Page
  const prevPageCache = require.cache[pagePath]
  let definition = null
  global.Page = (def) => { definition = def }
  delete require.cache[pagePath]
  try {
    require(pagePath)
  } finally {
    global.Page = prevPage
    if (prevPageCache) require.cache[pagePath] = prevPageCache
    else delete require.cache[pagePath]
    for (const [resolved, entry] of saved.entries()) {
      if (entry) require.cache[resolved] = entry
      else delete require.cache[resolved]
    }
  }
  return {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data || {})),
    setData(patch, cb) {
      Object.assign(this.data, patch)
      if (typeof cb === "function") cb()
    },
  }
}

test("storage.js 安全读写并容忍底层抛错", () => {
  const store = {}
  global.wx = {
    getStorageSync: (k) => store[k],
    setStorageSync: (k, v) => { store[k] = v },
    removeStorageSync: (k) => { delete store[k] },
  }
  assert.equal(readStorage("missing", "fb"), "fb")
  assert.equal(writeStorage("k1", { ok: true }), true)
  assert.deepEqual(readStorage("k1", null), { ok: true })
  assert.equal(removeStorage("k1"), true)
  assert.equal(readStorage("k1", "gone"), "gone")

  global.wx = {
    getStorageSync: () => { throw new Error("boom") },
    setStorageSync: () => { throw new Error("boom") },
    removeStorageSync: () => { throw new Error("boom") },
  }
  assert.equal(readStorage("k1", "safe"), "safe")
  assert.equal(writeStorage("k1", 1), false)
  assert.equal(removeStorage("k1"), false)
})

test("async.js withTimeout 正常返回与超时拒绝", async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 100, "timeout"), 42)
  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 20, "超时了"),
    /超时了/,
  )
})

test("page-session.js 统一订阅、隐藏守卫与退订", () => {
  let wsCb = null
  let connCb = null
  let unsubWs = 0
  let unsubConn = 0
  const ws = { subscribe: (fn) => { wsCb = fn; return () => { unsubWs += 1 } } }
  const conn = { subscribe: (fn) => { connCb = fn; return () => { unsubConn += 1 } } }
  const seen = []
  const page = { pageHidden: false }
  subscribeSession(page, ws, (s) => seen.push(`ws:${s}`), { guardHidden: true })
  subscribeConnector(page, conn, (s) => seen.push(`conn:${s}`), { guardHidden: true })
  wsCb("A")
  connCb("B")
  page.pageHidden = true
  wsCb("C")
  connCb("D")
  assert.deepEqual(seen, ["ws:A", "conn:B"])
  unsubscribePage(page)
  assert.equal(unsubWs, 1)
  assert.equal(unsubConn, 1)
  assert.equal(page.unsubscribe, null)
  assert.equal(page.unsubscribeConn, null)
})

test("wifi-form.js 在 token 失效后阻断 pollWifi onStatus 回调写入", async () => {
  let statusCalls = 0
  const session = {
    link: { kind: "bluetooth" },
    configureWifi: async () => {},
    wifiStatus: async () => {
      statusCalls += 1
      // 模拟用户在轮询间隙关闭了弹窗/切换页面
      page.wifiToken += 1
      return { configured: true, connected: true, ssid: "Home", ip: "192.168.1.9" }
    },
  }
  const page = {
    wifiToken: 0,
    data: { wifiBusy: false },
    setData(patch) { Object.assign(this.data, patch) },
  }
  let onStatusCalled = 0
  let onConnectedCalled = 0
  const ok = await submitWifiForm(page, {
    workspace: { current: () => session },
    ssid: "Home",
    password: "password123",
    onStatus: () => { onStatusCalled += 1 },
    onConnected: () => { onConnectedCalled += 1 },
  })
  assert.equal(ok, false)
  assert.equal(statusCalls, 1)
  assert.equal(onStatusCalled, 0)
  assert.equal(onConnectedCalled, 0)
})

test("thumb-loader.js 仅对瞬态 503 与 429 重试，跳过 SD 卡未挂载 503", async () => {
  let n1 = 0
  const okRes = await fetchThumbnailWithRetry({
    async thumbnail() {
      n1 += 1
      if (n1 < 3) throw Object.assign(new Error("缩略图工作区不足"), { status: 503 })
      return { ok: true }
    },
  }, { source: "sd", id: "a.bin", waits503: [1, 1] })
  assert.deepEqual(okRes, { ok: true })
  assert.equal(n1, 3)

  let n2 = 0
  await assert.rejects(() => fetchThumbnailWithRetry({
    async thumbnail() {
      n2 += 1
      throw Object.assign(new Error("SD 卡未挂载"), { status: 503 })
    },
  }, { source: "sd", id: "a.bin", waits503: [1, 1] }), /SD 卡未挂载/)
  assert.equal(n2, 1)
})

test("compose changeConnection 调用 setManualOffline(true) 避免旧相框自动重连", () => {
  let manualOfflineCalled = false
  let switchedTo = ""
  global.wx = { switchTab: ({ url }) => { switchedTo = url } }
  const page = loadPage("miniprogram/pages/compose/index.js", {
    "miniprogram/frame/workspace.js": { current: () => null, subscribe: () => () => {}, close() { throw new Error("should not call workspace.close directly") } },
    "miniprogram/frame/connector.js": { setManualOffline(v) { manualOfflineCalled = v } },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
  })
  page.changeConnection()
  assert.equal(manualOfflineCalled, true)
  assert.equal(switchedTo, "/pages/connect/index")
})

test("widgets onHide 退订、closeWidget 容忍空标题、updateWeather 判空、cancel 复位 loading", async () => {
  let unsubCalls = 0
  let modalShown = null
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    getStorageSync: () => "",
    showModal: (opts) => { modalShown = opts },
    showToast() {},
    getFileSystemManager: () => ({ unlink: () => {}, unlinkSync: () => {} }),
  }
  const activeSession = { identity: "dev", link: { kind: "wifi" } }
  const page = loadPage("miniprogram/pages/widgets/index.js", {
    "miniprogram/frame/workspace.js": {
      current: () => activeSession,
      subscribe: () => () => { unsubCalls += 1 },
    },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
  })
  page.onShow()
  assert.equal(typeof page.unsubscribe, "function")
  page.data.weatherPreviewLoading = true
  page.onHide()
  assert.equal(unsubCalls, 1)
  assert.equal(page.unsubscribe, null)
  assert.equal(page.data.weatherPreviewLoading, false)

  // 清空标题时点击移除组件不应抛错
  page.data.kind = "countdown"
  page.data.editing = "LF-countdown-1.bin"
  page.data.title = ""
  page.data.heading = "纪念日"
  page.closeWidget()
  assert.ok(modalShown)
  assert.match(modalShown.content, /纪念日/)

  // playlist.weather 缺失时 updateWeather 安全返回
  page.pageSession = { identity: "dev", link: { kind: "wifi" } }
  page.data.playlist = {}
  await page.updateWeather({ enabled: true })

  // save 在 model() 校验失败时不应抛错（如天气位置未确认）
  page.pageSession = activeSession
  page.pageHidden = false
  page.data.kind = "weather"
  page.data.weatherReady = false
  page.data.playlist = {}
  page.data.previewReady = true
  page.data.busy = false
  page.data.diskBusy = false
  page.data.cardMissing = false
  page.data.liveBusy = false
  page.data.playlistBusy = false
  await page.save()
  assert.equal(page.data.previewReady, false)

  // enlarge 在 model() 校验失败时不应抛错（非天气组件通过 createSelectorQuery 后进入 catch）
  page.data.kind = "memo"
  page.data.memoStyle = { id: "grid" }
  page.data.body = "hi"
  page.data.previewReady = true
  page.createSelectorQuery = () => ({ select: () => ({ fields: () => ({ exec: () => {} }) }) })
  page.enlarge()
})

test("session.js preparing stale finally 不覆写新任务，写接口报告请求结果", async () => {
  const s = new FrameSession({
    kind: "bluetooth",
    closed: false,
    async request() { throw new Error("request:fail timeout") },
  })
  s.identity = "aa:bb:cc:dd:ee:00"
  let resolveOld
  let resolveNew
  let calls = 0
  s.probeOrWake = () => {
    calls += 1
    return new Promise((r) => {
      if (calls === 1) resolveOld = r
      else resolveNew = r
    })
  }
  const t1 = s.transport(true)
  s.preparing = null
  const t2 = s.transport(true)
  resolveOld({ link: { kind: "wifi" } })
  await t1
  // 旧任务结束后，新任务的 preparing 引用不能被误清空
  assert.ok(s.preparing !== null)
  resolveNew({ link: { kind: "wifi" } })
  await t2
  assert.equal(s.preparing, null)

  const outcomes = []
  s.onRequestOutcome = (ok, err) => outcomes.push({ ok, msg: err?.message || "" })
  await assert.rejects(() => s.playlist(), /timeout/)
  await assert.rejects(() => s.widgets(), /timeout/)
  assert.equal(outcomes.length, 2)
  assert.equal(outcomes[0].ok, false)
  assert.equal(outcomes[1].ok, false)
})

test("gallery present() 对无规则的组件帧不落入「SD 卡照片」，且不显示虚假开关", () => {
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    getStorageSync: () => "",
    setStorageSync: () => {},
    showToast() {},
    getFileSystemManager: () => ({ readdirSync: () => [], accessSync: () => {} }),
  }
  const fakeSession = { identity: "dev", link: { kind: "wifi" } }
  const page = loadPage("miniprogram/pages/gallery/index.js", {
    "miniprogram/frame/workspace.js": { current: () => fakeSession, subscribe: () => () => {} },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
    "miniprogram/frame/connector.js": {
      getState: () => ({ phase: "ble_wifi", connecting: false, hasHistory: true }),
      subscribe: () => () => {},
    },
    "miniprogram/frame/gallery-cache.js": {
      readGallery: () => ({
        identity: "dev",
        updated: Date.now(),
        pictures: [{ id: "weather.bin", revision: "r1" }],
      }),
      saveGallery: () => {},
      sessionScope: () => "dev",
      thumbCacheKey: (s, p) => `${s?.identity || ""}::${p.id}::${p.revision || ""}`,
    },
  })
  page.showSession(fakeSession, true)
  const item = page.data.pictures[0]
  assert.equal(item.isWeather, true)
  assert.ok(item.rule && item.rule.label === "组件" && item.rule.synthetic === true)
  page.openPicture({ currentTarget: { dataset: { id: "weather.bin" } } })
  assert.equal(page.data.rule, null)
})

test("display() 双击防重入与 202 后立即置 busy 锁", async () => {
  let reqCount = 0
  let releaseReq = null
  const link = {
    kind: "wifi",
    host: "127.0.0.1",
    request: () => {
      reqCount += 1
      return new Promise((resolve) => {
        releaseReq = () => resolve({ status: 202, headers: {}, body: Buffer.alloc(0) })
      })
    },
    close: () => {},
  }
  const s = new FrameSession(link)
  s.identity = "dev"
  s.lastStatus = { mounted: true, display_state: "idle" }
  let notified = 0
  s.onTransferState = () => { notified += 1 }

  const first = s.display("sd", "a.bin")
  await assert.rejects(() => s.display("sd", "a.bin"), /正在刷新/)
  assert.equal(reqCount, 1)

  releaseReq()
  await first
  assert.equal(s.lastStatus.display_state, "busy")
  assert.equal(s.lastStatus.pending_frame, "a.bin")
  assert.ok(notified >= 1)

  await assert.rejects(() => s.display("sd", "a.bin"), /正在刷新/)
  assert.equal(reqCount, 1)

  s.lastStatus.display_state = "idle"
  const second = s.display("sd", "b.bin")
  releaseReq()
  await second
  assert.equal(reqCount, 2)

  let pageDisplayCalls = 0
  let releasePageDisplay = null
  const fakeSession = {
    identity: "dev",
    link: { kind: "wifi" },
    display: () => {
      pageDisplayCalls += 1
      return new Promise((resolve) => {
        releasePageDisplay = () => {
          page.data.liveBusy = true
          resolve()
        }
      })
    },
  }
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    getStorageSync: () => "",
    setStorageSync: () => {},
    showToast() {},
    getFileSystemManager: () => ({ readdirSync: () => [], accessSync: () => {} }),
  }
  const page = loadPage("miniprogram/pages/gallery/index.js", {
    "miniprogram/frame/workspace.js": { current: () => fakeSession, subscribe: () => () => {} },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
    "miniprogram/frame/connector.js": {
      getState: () => ({ phase: "ble_wifi", connecting: false, hasHistory: true }),
      subscribe: () => () => {},
    },
  })
  page.prefetchThumbs = () => {}
  page.setData({ snapshot: false, busy: false, orderBusy: false, diskBusy: false, liveBusy: false, source: "sd", selected: "a.bin" })

  page.picturesVolume = { card: 1, usb: 0, generation: 2 }
  page.data.pictures = [{ id: "a.bin", revision: "v1" }]
  const d1 = page.display()
  const d2 = page.display()
  assert.equal(pageDisplayCalls, 1)
  releasePageDisplay()
  await Promise.all([d1, d2])

  await page.display()
  assert.equal(pageDisplayCalls, 1)
})
