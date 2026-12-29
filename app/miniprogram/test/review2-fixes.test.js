const test = require("node:test")
const assert = require("node:assert/strict")
const path = require("node:path")

const connectorMod = require("../miniprogram/frame/connector")
const { FrameLink } = require("../miniprogram/frame/link")
const { FrameSession } = require("../miniprogram/frame/session")
const localCache = require("../miniprogram/frame/local-cache")
const thumb = require("../miniprogram/frame/thumb")

function makeMemoryStorage(initial = {}) {
  const store = { ...initial }
  return {
    store,
    getStorageSync: (key) => (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : ""),
    setStorageSync: (key, value) => { store[key] = value },
    removeStorageSync: (key) => { delete store[key] },
    getStorageInfoSync: () => ({ keys: Object.keys(store) }),
  }
}

function makeFakeWorkspace() {
  let current = null
  let hook = null
  const listeners = new Set()
  return {
    attachConnector(h) { hook = h },
    current: () => current,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    notify() { for (const fn of [...listeners]) fn(current) },
    open(session) {
      if (current && current !== session) current.close?.()
      current = session
      this.notify()
      hook?.onSessionChanged?.(session)
    },
    close() {
      if (current) current.close?.()
      current = null
      this.notify()
      hook?.onSessionChanged?.(null)
    },
  }
}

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
  const instance = {
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data || {})),
    setData(patch, cb) {
      Object.assign(this.data, patch)
      if (typeof cb === "function") cb()
    },
  }
  return instance
}

function buf(text) {
  const b = Buffer.from(text, "ascii")
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
}

test("#1/#5 connector 保留 wifi_degraded 提示、修正断链重试条件并保护蓝牙开关边沿", async () => {
  const ws = makeFakeWorkspace()
  const scheduled = []
  let fakeNow = 1000
  const saved = { deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00", name: "Frame" }
  const sessionApi = {
    rememberedAddress: () => "192.168.1.20",
    FrameSession: {
      bluetooth: () => ({
        link: { kind: "bluetooth", connected: true },
        async status() { throw new Error("request:fail timeout") },
        async close() {},
      }),
      wifi: () => ({
        link: { kind: "wifi", host: "192.168.1.20", connected: true },
        async status() { return { identity: "aa:bb:cc:dd:ee:00" } },
        async close() {},
      }),
    },
  }
  const conn = connectorMod.createConnector({
    workspace: ws,
    sessionApi: () => sessionApi,
    getSavedFrame: () => saved,
    isDevtools: () => true,
    now: () => fakeNow,
    setTimeout: (fn, ms) => {
      const item = { fn, ms, cancelled: false }
      scheduled.push(item)
      return item
    },
    clearTimeout: (item) => { if (item) item.cancelled = true },
  })
  conn.start()

  const ok = await conn.reconnect("manual")
  assert.equal(ok, true)
  assert.equal(conn.getState().phase, "wifi_degraded")
  assert.equal(conn.getState().errorCode, "wifi_degraded")
  assert.match(conn.getState().errorMessage, /局域网/)

  // 残留 wifi_sleep 错误码下发生意外断链，仍应调度自动重连。
  conn.noteRequestFailure(ws.current(), new Error("request:fail timeout"))
  assert.equal(conn.getState().errorCode, "wifi_sleep")
  ws.close()
  assert.equal(scheduled.some((item) => !item.cancelled && item.ms === 1500), true)

  // 蓝牙已经开启时重复收到 available:true，不应重置计数或新增定时器。
  const beforeTrue = scheduled.length
  conn.handleAdapterState(true)
  assert.equal(scheduled.length, beforeTrue)

  // 蓝牙关闭后重复收到 available:false，不应作废进行中的手动重连。
  conn.handleAdapterState(false)
  assert.equal(conn.getState().phase, "bt_off")
  let resolveWifiProbe
  const manualWifiApi = {
    rememberedAddress: () => "192.168.1.20",
    FrameSession: {
      wifi: () => ({
        link: { kind: "wifi", host: "192.168.1.20", connected: true },
        status: () => new Promise((resolve) => { resolveWifiProbe = resolve }),
        async close() {},
      }),
    },
  }
  const conn2 = connectorMod.createConnector({
    workspace: makeFakeWorkspace(),
    sessionApi: () => manualWifiApi,
    getSavedFrame: () => saved,
    isDevtools: () => true,
    setTimeout: (fn, ms) => ({ fn, ms }),
    clearTimeout: () => {},
  })
  conn2.handleAdapterState(false)
  const pendingManual = conn2.reconnect("manual")
  conn2.handleAdapterState(false)
  resolveWifiProbe({ identity: "aa:bb:cc:dd:ee:00" })
  assert.equal(await pendingManual, true)
  assert.equal(conn2.getState().connected, true)

  // 不可重试错误码（bt_auth）下断链不应自动重连。
  const ws3 = makeFakeWorkspace()
  const scheduled3 = []
  const conn3 = connectorMod.createConnector({
    workspace: ws3,
    sessionApi: () => ({
      rememberedAddress: () => "",
      FrameSession: {
        bluetooth: () => ({
          link: { kind: "bluetooth", connected: true },
          async status() { throw new Error("authorize fail") },
          async close() {},
        }),
      },
    }),
    getSavedFrame: () => saved,
    isDevtools: () => true,
    setTimeout: (fn, ms) => { const t = { fn, ms }; scheduled3.push(t); return t },
    clearTimeout: () => {},
  })
  conn3.start()
  await conn3.reconnect("manual")
  assert.equal(conn3.getState().errorCode, "bt_auth")
  scheduled3.length = 0
  conn3.onSessionChanged(null)
  assert.equal(scheduled3.length, 0)
})

test("#2 link BURST_COMMIT 超时中止不重复写入，校验失败可回退，且支持窗口内 MTU 收缩", async () => {
  const payload = new Uint8Array(2000).map((_, i) => i & 255).buffer

  // 场景 A：BURST_COMMIT 超时 -> 立即断连抛错，不执行回退重传。
  const linkTimeout = new FrameLink("bluetooth", { deviceId: "dev" })
  linkTimeout.connected = true
  linkTimeout.canBurst = true
  linkTimeout.maxWrite = 512
  const writesA = []
  linkTimeout.writeRaw = async (bytes, writeType) => {
    const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
    writesA.push({ op: arr[0], writeType, len: arr.length })
    if (arr[0] === 5) throw new Error("蓝牙写入超时，请靠近相框后重试")
  }
  await assert.rejects(() => linkTimeout.writePayload(payload), /超时/)
  assert.equal(linkTimeout.connected, false)
  assert.equal(writesA.some((w) => w.op === 2), false)

  // 场景 B：BURST_COMMIT 明确返回 INVALID_ATTR_VALUE_LEN -> 复位并回退可靠写。
  const linkLenErr = new FrameLink("bluetooth", { deviceId: "dev" })
  linkLenErr.connected = true
  linkLenErr.canBurst = true
  linkLenErr.maxWrite = 512
  let commitAttempts = 0
  const writesB = []
  linkLenErr.writeRaw = async (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
    writesB.push({ op: arr[0], count: arr[1], len: arr.length })
    if (arr[0] === 5 && commitAttempts === 0) {
      commitAttempts += 1
      throw Object.assign(new Error("BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN"), { errCode: 13 })
    }
  }
  await linkLenErr.writePayload(payload)
  assert.equal(writesB.some((w) => w.op === 5 && w.count === 0), true)
  assert.equal(writesB.some((w) => w.op === 2), true)

  // 场景 C：窗口内 MTU 收缩 -> 提前提交已发子窗，后续按新 MTU 切分，字节零丢失零重复。
  const linkMtu = new FrameLink("bluetooth", { deviceId: "dev" })
  linkMtu.connected = true
  linkMtu.canBurst = true
  linkMtu.maxWrite = 512
  const reassembled = []
  let staging = []
  let shrunk = false
  linkMtu.writeRaw = async (bytes) => {
    const arr = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)
    if (arr[0] === 4) {
      staging.push(...arr.slice(2))
      if (!shrunk) {
        shrunk = true
        linkMtu.maxWrite = 244
      }
    } else if (arr[0] === 5) {
      const expected = arr[2] | (arr[3] << 8)
      assert.equal(staging.length, expected)
      reassembled.push(...staging)
      staging = []
    }
  }
  await linkMtu.writePayload(payload)
  assert.deepEqual(Uint8Array.from(reassembled), new Uint8Array(payload))
})

test("#3 link markDisconnected 立即唤醒挂起读取，ensureConnected 失败回收监听", async () => {
  let offCalls = 0
  global.wx = {
    getSystemInfoSync: () => ({ platform: "android" }),
    onBLECharacteristicValueChange: () => {},
    offBLECharacteristicValueChange: () => { offCalls += 1 },
    onBLEConnectionStateChange: () => {},
    offBLEConnectionStateChange: () => {},
    onBLEMTUChange: () => {},
    offBLEMTUChange: () => {},
    readBLECharacteristicValue: () => {},
    closeBLEConnection: ({ success }) => success?.({}),
    openBluetoothAdapter: ({ success }) => success?.({}),
    createBLEConnection: ({ success }) => success?.({}),
    getBLEDeviceServices: ({ success }) => success?.({
      services: [{ uuid: "9FA16700-7E6B-4D75-89C4-5C79B25EAC01" }],
    }),
    getBLEDeviceCharacteristics: ({ success }) => success?.({
      characteristics: [
        { uuid: "9FA16701-7E6B-4D75-89C4-5C79B25EAC01", properties: { write: true } },
        { uuid: "9FA16702-7E6B-4D75-89C4-5C79B25EAC01", properties: { read: true } },
        { uuid: "9FA16703-7E6B-4D75-89C4-5C79B25EAC01", properties: { notify: true } },
      ],
    }),
    notifyBLECharacteristicValueChange: ({ fail }) => fail?.({ errMsg: "notify fail" }),
    getBLEMTU: ({ success }) => success?.({ mtu: 247 }),
  }

  const link = new FrameLink("bluetooth", { deviceId: "AA:BB" })
  link.connected = true
  link.serviceId = "9FA16700-7E6B-4D75-89C4-5C79B25EAC01"
  link.readId = "9FA16702-7E6B-4D75-89C4-5C79B25EAC01"
  const pendingRead = link.readPacket(15000)
  link.markDisconnected()
  await assert.rejects(() => pendingRead, (err) => err.disconnected === true && /断开/.test(err.message))
  assert.ok(offCalls >= 1)

  const link2 = new FrameLink("bluetooth", { deviceId: "AA:CC" })
  const offBefore = offCalls
  link2.startReader()
  link2.closed = true
  await assert.rejects(() => link2.ensureConnected(), /已关闭/)
  assert.equal(offCalls, offBefore) // closed 提前返回
  link2.closed = false
  // 模拟 notify 阶段中断时触发 stopReader
  link2.startReader()
  global.wx.createBLEConnection = ({ fail }) => fail?.({ errMsg: "connect fail" })
  await assert.rejects(() => link2.ensureConnected(), /connect fail/)
  assert.ok(offCalls > offBefore)
})

test("#14 link readResponse 增量解析跨分片 chunked 响应", async () => {
  const link = new FrameLink("bluetooth", { deviceId: "dev" })
  const raw = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
  const packets = []
  for (let i = 0; i < raw.length; i += 3) {
    const chunk = Buffer.from(raw.slice(i, i + 3), "ascii")
    packets.push(Uint8Array.from([1, ...chunk]))
  }
  let idx = 0
  link.readPacket = async () => packets[idx++]
  const res = await link.readResponse(5000)
  assert.equal(res.status, 200)
  assert.equal(Buffer.from(res.body).toString("utf8"), "hello world")
})

test("#4 local-cache 保留 resetEpoch、guide-seen 及其他设备色样", () => {
  const mem = makeMemoryStorage({
    lastFrame: { identity: "aa:bb:cc:dd:ee:00" },
    "lf-guide-seen": true,
    "lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00": 3,
    "lf-cover-tone-aa:bb:cc:dd:ee:00": "tone-coral",
    "lf-cover-tone-11:22:33:44:55:66": "tone-blue",
    "lf-gallery-v1:aa:bb:cc:dd:ee:00": { pictures: [] },
  })
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    ...mem,
    getFileSystemManager: () => ({ readdirSync: () => [], unlink: () => {} }),
  }
  localCache.clearMiniProgramCaches({ preserveResetEpochs: true, targetIdentity: "aa:bb:cc:dd:ee:00" })
  assert.equal(mem.store["lastFrame"], undefined)
  assert.equal(mem.store["lf-gallery-v1:aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(mem.store["lf-cover-tone-aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(mem.store["lf-cover-tone-11:22:33:44:55:66"], "tone-blue")
  assert.equal(mem.store["lf-guide-seen"], true)
  assert.equal(mem.store["lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00"], 3)
})

test("#7/#8/#13 session forgetWifi 世代隔离、Film 自动命名防撞号及上传文件名唯一", async () => {
  const mem = makeMemoryStorage()
  const uploadedPaths = []
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    ...mem,
    getFileSystemManager: () => ({
      writeFile: ({ filePath, success }) => { uploadedPaths.push(filePath); success?.() },
      unlinkSync: () => {},
      readdirSync: () => [],
      unlink: ({ success }) => success?.(),
    }),
  }

  // #7 forgetWifi 后迟到的 acceptLan 被拒绝
  const s = new FrameSession({ kind: "bluetooth", closed: false, request: async () => ({ status: 200, body: buf("{}") }) })
  s.identity = "aa:bb:cc:dd:ee:00"
  const oldGen = s.lanGeneration
  await s.forgetWifi()
  assert.ok(s.lanGeneration > oldGen)
  assert.throws(() => s.acceptLan({ link: { host: "1.2.3.4" } }, { identity: s.identity }, oldGen), /已关闭/)

  // #8 allFrameIds 默认走 refreshPictures；拉取失败时不硬写 Film 1.bin
  let refreshCalled = 0
  let sentName = ""
  let sentExact = null
  const channel = {
    link: { kind: "bluetooth", closed: false },
    syncClock: async () => {},
    pictures: async () => ({ pictures: [{ id: "Film 1.bin" }], next: "" }),
    refreshPictures: async () => {
      refreshCalled += 1
      return { pictures: [{ id: "Film 1.bin" }, { id: "Film 2.bin" }], next: "" }
    },
    allFrameIds: FrameSession.prototype.allFrameIds,
    sendFrame: async (_frame, _src, name, _p, _w, opts) => {
      sentName = name
      sentExact = Boolean(opts.exactName)
      return "ok"
    },
  }
  const s2 = new FrameSession(channel.link)
  s2.withTransferChannel = async (fn) => fn(channel)
  await s2.uploadFrame(new ArrayBuffer(16), "sd", "Film 1.bin", null, { film: true, exactName: true })
  assert.equal(refreshCalled, 1)
  assert.equal(sentName, "Film 3.bin")
  assert.equal(sentExact, true)

  channel.refreshPictures = async () => { throw new Error("timeout") }
  await s2.uploadFrame(new ArrayBuffer(16), "sd", "Film 1.bin", null, { film: true, exactName: true })
  assert.equal(sentName, "Film")
  assert.equal(sentExact, false)

  // #13 Wi-Fi 上传临时文件名不碰撞
  const wifiLink = {
    kind: "wifi",
    closed: false,
    upload: async () => ({ status: 202, body: buf(JSON.stringify({ id: 1 })) }),
    request: async () => ({ status: 200, body: buf(JSON.stringify({ stage: "done" })) }),
  }
  const s3 = new FrameSession(wifiLink)
  await s3.submitFrame(new ArrayBuffer(16), "sd", "a.bin", null, false, {})
  await s3.submitFrame(new ArrayBuffer(16), "sd", "b.bin", null, false, {})
  assert.equal(uploadedPaths.length, 2)
  assert.notEqual(uploadedPaths[0], uploadedPaths[1])
})

test("#10/#11 thumb reclaimThumbSpace 二级回收与 removeCachedThumbs 合并写入", async () => {
  const mem = makeMemoryStorage({
    "lumenfolio-thumb-cache-v1": [
      { key: "dev::a.bin::r1", path: "/usr/frame-thumb-0-0.bmp" },
      { key: "dev::b.bin::r1", path: "/usr/frame-thumb-0-1.bmp" },
    ],
    "lf-covers-v1": [
      { identity: "dev", key: "cover1", path: "/usr/frame-thumb-1-0.bmp" },
    ],
  })
  const fsFiles = ["frame-thumb-0-0.bmp", "frame-thumb-0-1.bmp", "frame-thumb-1-0.bmp", "lumen-upload-999-1.bin"]
  const deleted = []
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    ...mem,
    getFileSystemManager: () => ({
      readdirSync: () => fsFiles.slice(),
      accessSync: (p) => { if (!fsFiles.includes(p.split("/").pop())) throw new Error("ENOENT") },
      unlinkSync: (p) => {
        deleted.push(p)
        const idx = fsFiles.indexOf(p.split("/").pop())
        if (idx >= 0) fsFiles.splice(idx, 1)
      },
      unlink: ({ filePath }) => {
        deleted.push(filePath)
        const idx = fsFiles.indexOf(filePath.split("/").pop())
        if (idx >= 0) fsFiles.splice(idx, 1)
      },
    }),
  }

  // removeCachedThumbs 重读磁盘索引，不会抹掉其他页面刚写入的 b.bin。
  const staleMap = new Map([["dev::a.bin::r1", "/usr/frame-thumb-0-0.bmp"]])
  thumb.removeCachedThumbs((key) => key.startsWith("dev::a.bin::"), staleMap)
  assert.equal(staleMap.has("dev::b.bin::r1"), true)
  assert.equal(mem.store["lumenfolio-thumb-cache-v1"].length, 1)

  // maxEvict >= 999 即使同时回收了孤立文件，也应继续清理封面缓存。
  await thumb.reclaimThumbSpace(new Set(), 999)
  assert.equal(deleted.includes("/usr/lumen-upload-999-1.bin"), true)
  assert.equal(deleted.includes("/usr/frame-thumb-1-0.bmp"), true)
})

test("#6 connect 页设备变更无条件退出配色弹窗、清洗冒号并退订 workspace", () => {
  const mem = makeMemoryStorage({
    lastFrame: { identity: "aa:bb:cc:dd:ee:11" },
    "lf-cover-tone-aa:bb:cc:dd:ee:11": "tone-coral",
  })
  let unsubCalls = 0
  global.wx = {
    ...mem,
    getSystemInfoSync: () => ({ platform: "devtools" }),
    switchTab() {},
    showToast() {},
  }
  const page = loadPage("miniprogram/pages/connect/index.js", {
    "miniprogram/frame/workspace.js": { current: () => null, subscribe: () => () => { unsubCalls += 1 }, attachConnector: () => {} },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
    "miniprogram/frame/connector.js": {
      getState: () => ({ phase: "offline", connecting: false, hasHistory: true }),
      classifyConnectionError: () => ({ code: "unknown", message: "err" }),
    },
  })
  page.coverIdentity = "aa:bb:cc:dd:ee:00"
  page.data.step = "appearance"
  page.data.busy = true
  page.onFrameStatus({ identity: "aa:bb:cc:dd:ee:11" }, {})
  assert.equal(page.data.step, "")
  assert.equal(page.data.coverTone, "tone-coral")
  assert.equal(page.data.deviceSuffix, "EE11")
  assert.equal(page.data.deviceSuffix.includes(":"), false)

  page.unsubscribe = () => { unsubCalls += 1 }
  page.onHide()
  assert.equal(unsubCalls, 1)
  assert.equal(page.unsubscribe, null)
})

test("#9/#11 gallery 对 503 退避重试、允许重试按钮，重命名后同步快照且校验路径匹配", async () => {
  const savedGalleries = []
  const deletedFiles = []
  const mem = makeMemoryStorage({
    "lumenfolio-thumb-cache-v1": [{ key: "aa::a.bin::r1", path: "/usr/frame-thumb-0-0.bmp" }],
  })
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    ...mem,
    showToast() {},
    getFileSystemManager: () => ({
      readdirSync: () => ["frame-thumb-0-0.bmp"],
      accessSync: () => {},
      unlinkSync: (p) => deletedFiles.push(p),
      unlink: ({ filePath }) => deletedFiles.push(filePath),
    }),
  }
  const fakeSession = {
    identity: "aa",
    link: { kind: "wifi" },
    async thumbnail() {
      const err = new Error("缩略图任务暂不可用")
      err.status = 503
      throw err
    },
    async renameFrame() {
      return { ok: true, id: "new.bin", name: "new" }
    },
  }
  const page = loadPage("miniprogram/pages/gallery/index.js", {
    "miniprogram/frame/workspace.js": { current: () => fakeSession, subscribe: () => () => {} },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
    "miniprogram/frame/gallery-cache.js": {
      readGallery: () => null,
      saveGallery: (s, data) => savedGalleries.push(data.pictures.map((p) => p.id)),
      sessionScope: (s) => s?.identity || "",
      thumbCacheKey: (s, p) => `${s?.identity || ""}::${p.id}::${p.revision || ""}`,
    },
    "miniprogram/frame/connector.js": {
      getState: () => ({ phase: "ble_wifi", connecting: false, hasHistory: true }),
      isNetworkOrTimeoutError: () => false,
      noteRequestFailure: () => {},
      classifyConnectionError: () => ({ code: "unknown", message: "err" }),
    },
  })
  page.previewRequest = 0
  page.data.pictures = [{ id: "a.bin", name: "a", revision: "r1", isWidget: false, rule: null }]
  page.data.selected = "a.bin"
  page.data.source = "sd"
  page.thumbCache = new Map([["aa::a.bin::r1", "/usr/frame-thumb-0-1.bmp"]])

  // #11 onPreviewError 路径不匹配时不应误删缓存中较新的文件
  page.data.preview = "/usr/frame-thumb-0-0.bmp"
  await page.onPreviewError({ currentTarget: { dataset: { path: "/usr/frame-thumb-0-0.bmp" } } })
  assert.equal(deletedFiles.length, 0)

  // #11 saveRename 成功后同步离线快照
  await page.saveRename("new.bin")
  assert.equal(savedGalleries.length, 1)
  assert.deepEqual(savedGalleries[0], ["new.bin"])

  // #9 瞬态 503 重试 2 次（共 3 次调用）并允许 openPicture 重试
  let calls = 0
  fakeSession.thumbnail = async () => {
    calls += 1
    const err = new Error("缩略图任务暂不可用")
    err.status = 503
    throw err
  }
  await assert.rejects(() => page.loadThumb(fakeSession, page.data.pictures[0], { aborted: false }), (e) => e.status === 503)
  assert.equal(calls, 3)

  page.data.selected = ""
  page.data.preview = ""
  await page.openPicture({ currentTarget: { dataset: { id: "new.bin" } } })
  assert.equal(page.data.previewCanRetry, true)
})

test("#4/#12 firmware 恢复出厂推进 resetEpoch、保护其他设备色样且跨页保持 resetBusy", async () => {
  const mem = makeMemoryStorage({
    lastFrame: { identity: "aa:bb:cc:dd:ee:00" },
    "lf-guide-seen": true,
    "lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00": 2,
    "lf-cover-tone-aa:bb:cc:dd:ee:00": "tone-coral",
    "lf-cover-tone-11:22:33:44:55:66": "tone-blue",
  })
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    ...mem,
    showToast() {},
    getFileSystemManager: () => ({ readdirSync: () => [], unlink: () => {} }),
  }
  let resolveReset
  const fakeSession = {
    identity: "aa:bb:cc:dd:ee:00",
    link: { kind: "bluetooth" },
    lastStatus: { factory_reset_epoch: 2 },
    resetting: false,
    factoryReset: () => new Promise((resolve) => { resolveReset = resolve }),
    label: () => "Frame",
  }
  let activeSession = fakeSession
  const page = loadPage("miniprogram/pages/firmware/index.js", {
    "miniprogram/frame/workspace.js": {
      current: () => activeSession,
      close: () => { activeSession = null },
      subscribe: () => () => {},
    },
    "miniprogram/frame/live.js": { observe() {}, detach() {}, diskBusy: () => false },
    "miniprogram/frame/connector.js": { setManualOffline() {} },
  })
  page.owner = fakeSession
  page.pageSession = fakeSession

  const task = page.factoryReset(fakeSession)
  assert.equal(fakeSession.resetting, true)
  assert.equal(page.data.resetBusy, true)

  // 切页不应清掉在途 resetBusy
  page.onHide()
  assert.equal(page.data.resetBusy, true)

  fakeSession.lastStatus = { factory_reset_epoch: 3 }
  resolveReset({ factory_reset_epoch: 3 })
  await task
  assert.equal(fakeSession.resetting, false)
  assert.equal(mem.store["lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00"], 3)
  assert.equal(mem.store["lf-cover-tone-aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(mem.store["lf-cover-tone-11:22:33:44:55:66"], "tone-blue")
  assert.equal(mem.store["lf-guide-seen"], true)
  assert.equal(mem.store["lf-repair-guide"], true)
})
