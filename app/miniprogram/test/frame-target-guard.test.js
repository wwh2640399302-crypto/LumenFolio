const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")
const { FrameSession } = require("../miniprogram/frame/session")
const { frameVolumeGuard, frameTargetGuard } = require("../miniprogram/frame/widget-target")

function installRuntime() {
  const storage = {}
  global.wx = {
    getSystemInfoSync: () => ({ platform: "devtools" }),
    getStorageSync: (key) => storage[key] || "",
    setStorageSync: (key, value) => { storage[key] = value },
    removeStorageSync: (key) => { delete storage[key] },
    switchTab() {},
    vibrateShort() {},
    showToast() {},
  }
  return storage
}

function bufferOf(text) {
  const buf = Buffer.from(String(text), "utf8")
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
}

function loadGalleryPage(session) {
  const modulePath = path.resolve(__dirname, "../miniprogram/pages/gallery/index.js")
  const workspacePath = require.resolve("../miniprogram/frame/workspace")
  const original = require.cache[workspacePath]
  require.cache[workspacePath] = {
    id: workspacePath,
    filename: workspacePath,
    loaded: true,
    exports: { current: () => session, subscribe: () => () => {} },
  }
  let definition = null
  const originalPage = global.Page
  global.Page = (def) => { definition = def }
  try {
    delete require.cache[modulePath]
    require(modulePath)
  } finally {
    global.Page = originalPage
    if (original) require.cache[workspacePath] = original
    else delete require.cache[workspacePath]
  }
  return definition
}

test("frameVolumeGuard 与 frameTargetGuard 生成卡代次与文件修订号校验头", () => {
  assert.equal(frameVolumeGuard(null), "")
  assert.equal(frameVolumeGuard({ card: 10, usb: 2 }), "")
  assert.equal(frameVolumeGuard({ card: 10, usb: 2, generation: 5 }), "10/2/5")
  assert.equal(frameTargetGuard({ card: 10, usb: 2, generation: 5 }, { id: "a.bin" }), "")
  assert.equal(
    frameTargetGuard({ card: 10, usb: 2, generation: 5 }, { id: "a.bin", revision: "1:a:100:200:deadbeef" }),
    "10/2/5/1:a:100:200:deadbeef"
  )
})

test("session 删除、重命名与排序请求透传 X-Lumen-Frame-Target 请求头", async () => {
  const seen = []
  const link = {
    kind: "wifi",
    host: "192.168.1.104",
    connected: true,
    closed: false,
    async request(method, reqPath, options = {}) {
      seen.push({ method, reqPath, headers: options.headers || {} })
      if (method === "DELETE") return { status: 204, headers: {}, body: new ArrayBuffer(0) }
      if (reqPath.startsWith("/frames/rename")) {
        return {
          status: 200,
          headers: {},
          body: bufferOf(JSON.stringify({ ok: true, id: "b.bin", name: "b.bin", renamed: true, references: [] })),
        }
      }
      return { status: 200, headers: {}, body: bufferOf("{}") }
    },
    async close() {},
  }
  const session = new FrameSession(link)
  session.lastStatus = { mounted: true, card_id: 10, usb_revision: 2, storage_generation: 5 }
  await session.remove("sd", "a.bin", "10/2/5/1:a:100:200:deadbeef")
  await session.renameFrame("sd", "a.bin", "b.bin", "10/2/5/1:a:100:200:deadbeef")
  await session.playlist({ order: ["b.bin", "c.bin"] }, "10/2/5")

  assert.equal(seen[0].headers["X-Lumen-Frame-Target"], "10/2/5/1:a:100:200:deadbeef")
  assert.equal(seen[1].headers["X-Lumen-Frame-Target"], "10/2/5/1:a:100:200:deadbeef")
  assert.equal(seen[2].headers["X-Lumen-Frame-Target"], "10/2/5")
})

test("图库换卡时清理拖动状态且丢弃旧卡排序失败回滚", async () => {
  installRuntime()
  let rejectOrder = null
  const orderHeaders = []
  const session = {
    identity: "38:44:be:cf:25:88",
    link: { kind: "bluetooth" },
    lastStatus: {
      identity: "38:44:be:cf:25:88",
      mounted: true,
      card_id: 100,
      usb_revision: 1,
      storage_generation: 1,
      gallery_version: 1,
      factory_reset_epoch: 0,
    },
    playlist(_rule, guard) {
      orderHeaders.push(guard)
      return new Promise((_resolve, reject) => { rejectOrder = reject })
    },
  }
  const def = loadGalleryPage(session)
  const initialData = {
    pictures: [{ id: "old1.bin", name: "old1" }, { id: "old2.bin", name: "old2" }],
    dragPressedIndex: 0,
    draggingIndex: 0,
    busy: false,
    orderBusy: false,
    snapshot: false,
    diskBusy: false,
    renameOpen: false,
    sd: "1/2",
    next: "",
    selected: "",
    preview: "",
    error: "",
  }
  const page = {
    setData(patch) { Object.assign(this.data, patch) },
  }
  Object.assign(page, def)
  page.cancelPrefetch = () => {}
  page.cancelThumb = () => {}
  page.holdPreview = () => {}
  page.queueRefresh = () => {}
  page.data = initialData
  page.cachedSession = session
  page.pageHidden = false
  page.picturesVolume = { identity: session.identity, card: 100, usb: 1, generation: 1, resetEpoch: 0 }
  page.loadedStorage = { ...page.picturesVolume, version: 1 }
  page.dragActive = true
  page.dragFrom = 0
  page.dragTo = 1
  page.previewRequest = 0

  const pending = page.onDragTouchEnd()
  assert.equal(orderHeaders[0], "100/1/1")
  assert.equal(page.data.orderBusy, true)

  // 拖动或排序未返回期间换入 B 卡（并模拟换卡前正处于拖动状态）。
  page.dragActive = true
  session.lastStatus = {
    ...session.lastStatus,
    card_id: 200,
    storage_generation: 2,
    gallery_version: 2,
  }
  page.onFrameStatus(session, session.lastStatus)
  assert.equal(page.dragActive, false)
  assert.equal(page.data.orderBusy, false)
  assert.deepEqual(page.data.pictures, [])

  rejectOrder(new Error("storage changed"))
  await pending
  assert.deepEqual(page.data.pictures, [])
  assert.equal(page.data.orderBusy, false)
})

test("图库跨板切换会话时取消拖动并阻止按新板列表提交排序", async () => {
  installRuntime()
  const orderCalls = []
  const sessionA = {
    identity: "aa:bb:cc:dd:ee:01",
    link: { kind: "bluetooth" },
    lastStatus: { identity: "aa:bb:cc:dd:ee:01", mounted: true, card_id: 1, usb_revision: 0, storage_generation: 1, gallery_version: 1 },
    playlist(rule, guard) { orderCalls.push({ rule, guard }); return Promise.resolve({}) },
  }
  const sessionB = {
    identity: "aa:bb:cc:dd:ee:02",
    link: { kind: "bluetooth" },
    lastStatus: { identity: "aa:bb:cc:dd:ee:02", mounted: true, card_id: 2, usb_revision: 0, storage_generation: 1, gallery_version: 1 },
    playlist(rule, guard) { orderCalls.push({ rule, guard }); return Promise.resolve({}) },
  }
  let currentSession = sessionA
  const modulePath = path.resolve(__dirname, "../miniprogram/pages/gallery/index.js")
  const workspacePath = require.resolve("../miniprogram/frame/workspace")
  const original = require.cache[workspacePath]
  require.cache[workspacePath] = {
    id: workspacePath,
    filename: workspacePath,
    loaded: true,
    exports: { current: () => currentSession, subscribe: () => () => {} },
  }
  let def = null
  const originalPage = global.Page
  global.Page = (d) => { def = d }
  try {
    delete require.cache[modulePath]
    require(modulePath)
  } finally {
    global.Page = originalPage
    if (original) require.cache[workspacePath] = original
    else delete require.cache[workspacePath]
  }
  const page = { setData(patch) { Object.assign(this.data, patch) } }
  Object.assign(page, def)
  page.cancelPrefetch = () => {}
  page.cancelThumb = () => {}
  page.holdPreview = () => {}
  page.focusCurrent = () => {}
  page.refresh = () => {}
  page.data = {
    pictures: [{ id: "a1.bin", name: "a1" }, { id: "a2.bin", name: "a2" }],
    dragPressedIndex: 0,
    draggingIndex: 0,
    busy: false,
    orderBusy: true,
    snapshot: false,
    diskBusy: false,
    renameOpen: false,
    sd: "1/2",
    next: "",
    selected: "",
    preview: "",
    error: "",
  }
  page.cachedSession = sessionA
  page.dragActive = true
  page.dragFrom = 0
  page.dragTo = 1
  page.previewRequest = 0

  currentSession = sessionB
  page.showSession(sessionB, true)
  assert.equal(page.dragActive, false)
  assert.equal(page.data.orderBusy, false)
  assert.equal(page.data.dragPressedIndex, -1)
  assert.equal(page.data.draggingIndex, -1)

  page.data.pictures = [{ id: "b1.bin", name: "b1" }, { id: "b2.bin", name: "b2" }]
  await page.onDragTouchEnd()
  assert.equal(orderCalls.length, 0)
})

test("系统取消、切页、拔卡和 USB 接管均撤销拖动，迟到的松手不提交排序", async () => {
  installRuntime()
  let writes = 0
  const session = { identity: "A", playlist() { writes++ } }
  for (const reason of ["cancel", "hide", "remove", "usb"]) {
    const page = loadGalleryPage(session)
    page.cachedSession = session
    page.setData = patch => Object.assign(page.data, patch)
    page.data.pictures = [
      { id: "a.bin", dragStyle: "transform: translateY(80px);" },
      { id: "b.bin", dragStyle: "transform: translateY(-80px);" },
    ]
    page.dragActive = true
    page.dragFrom = page.data.draggingIndex = 0
    page.dragTo = 1
    if (reason === "cancel") page.cancelDrag()
    else if (reason === "hide") page.onHide()
    else {
      page.data.diskBusy = reason === "usb"
      page.onFrameStatus(session, { mounted: reason !== "remove" })
    }
    await page.onDragTouchEnd()
    assert.equal(writes, 0, reason)
    assert.equal(page.data.draggingIndex, -1)
    assert.deepEqual(page.data.pictures.map(item => item.id), ["a.bin", "b.bin"])
    assert.ok(page.data.pictures.every(item => !item.dragStyle))
  }
})

test("切页清理长按计时器并忽略迟到的长按事件", () => {
  installRuntime()
  const page = loadGalleryPage({})
  page.setData = patch => Object.assign(page.data, patch)
  page.data.pictures = [{ id: "a.bin" }, { id: "b.bin" }]
  const event = { currentTarget: { dataset: { index: 0 } }, touches: [{ clientX: 15, clientY: 12 }] }
  page.onDragTouchStart(event)
  assert.ok(page.dragHoldTimer)
  page.onHide()
  assert.equal(page.dragHoldTimer, null)
  page.startDrag(event)
  assert.equal(page.data.dragPressedIndex, -1)
  assert.equal(page.dragActive, false)
})
