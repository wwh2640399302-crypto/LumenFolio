const test = require("node:test")
const assert = require("node:assert/strict")
const { clearMiniProgramCaches } = require("../miniprogram/frame/local-cache")
const { FrameSession } = require("../miniprogram/frame/session")

function installWx(storage, files) {
  const removedFiles = []
  global.wx = {
    env: { USER_DATA_PATH: "/user" },
    getStorageSync: (key) => (key in storage ? storage[key] : ""),
    setStorageSync: (key, value) => { storage[key] = value },
    removeStorageSync: (key) => { delete storage[key] },
    getStorageInfoSync: () => ({ keys: Object.keys(storage) }),
    getFileSystemManager: () => ({
      readdirSync: () => files.slice(),
      unlink: ({ filePath, success }) => {
        removedFiles.push(filePath)
        const name = filePath.split("/").pop()
        const index = files.indexOf(name)
        if (index >= 0) files.splice(index, 1)
        success?.()
      },
    }),
  }
  return removedFiles
}

test("恢复出厂清空小程序全部本地缓存和预览文件", () => {
  const storage = {
    lastFrame: { identity: "aa:bb:cc:dd:ee:00" },
    "lumenfolio-frame": "192.168.1.10",
    "lumenfolio-frame-addresses": { "aa:bb:cc:dd:ee:00": "192.168.1.10" },
    "lf-gallery-v1:aa:bb:cc:dd:ee:00": { pictures: [] },
    "lf-current-v1:aa:bb:cc:dd:ee:00": { current: "old.bin" },
    "lf-uploaded-v1:aa:bb:cc:dd:ee:00": { id: "old.bin" },
    "lf-covers-v1": [{ identity: "aa:bb:cc:dd:ee:00", key: "old", path: "/user/frame-thumb-1-2.bmp" }],
    "lumenfolio-thumb-cache-v1": [{ key: "old", path: "/user/frame-thumb-1-2.bmp" }],
    "lumenfolio-sim-url": "http://127.0.0.1:8080",
  }
  const files = ["frame-thumb-1-2.bmp", "lumen-upload-3-4.bin", "keep.txt"]
  const removedFiles = installWx(storage, files)

  clearMiniProgramCaches()

  assert.deepEqual(Object.keys(storage), [])
  assert.deepEqual(removedFiles.sort(), ["/user/frame-thumb-1-2.bmp", "/user/lumen-upload-3-4.bin"])
  assert.deepEqual(files, ["keep.txt"])
})

test("连接后读到恢复出厂完成状态时也会清空旧缓存", () => {
  const storage = {
    lastFrame: { identity: "aa:bb:cc:dd:ee:00", name: "旧名称" },
    "lf-gallery-v1:aa:bb:cc:dd:ee:00": { pictures: [{ id: "old.bin" }] },
    "lf-current-v1:aa:bb:cc:dd:ee:00": { current: "old.bin" },
    "lf-cover-tone-aa:bb:cc:dd:ee:00": "tone-coral",
    "lf-cover-tone-11:22:33:44:55:66": "tone-blue",
  }
  installWx(storage, ["frame-thumb-1-2.bmp"])
  const link = {
    kind: "bluetooth",
    deviceId: "AA:BB:CC:DD:EE:02",
    connected: true,
    onStatusHint: null,
    onConnectionChange: null,
  }
  const session = new FrameSession(link)
  session.identity = "aa:bb:cc:dd:ee:00"

  session.recordStatus({
    display_result: "factory-reset-ok",
    factory_reset_epoch: 1,
    current_frame: "old.bin",
    mounted: true,
    gallery_version: 1,
    card_id: 1,
    usb_revision: 1,
    device_name: "LumenFolio",
  })

  assert.equal(storage.lastFrame, undefined)
  assert.equal(storage["lf-gallery-v1:aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(storage["lf-current-v1:aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(storage["lf-cover-tone-aa:bb:cc:dd:ee:00"], undefined)
  assert.equal(storage["lf-cover-tone-11:22:33:44:55:66"], "tone-blue")
  assert.equal(storage["lf-repair-guide"], true)
})

test("同一恢复出厂次数重连或重新编译不会重复清空缓存", () => {
  const storage = {
    "lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00": 1,
    "lf-gallery-v1:aa:bb:cc:dd:ee:00": { pictures: [{ id: "new.bin" }] },
  }
  installWx(storage, [])
  const link = {
    kind: "bluetooth",
    deviceId: "AA:BB:CC:DD:EE:02",
    connected: true,
    onStatusHint: null,
    onConnectionChange: null,
  }
  const session = new FrameSession(link)
  session.identity = "aa:bb:cc:dd:ee:00"

  session.recordStatus({
    display_result: "factory-reset-ok",
    factory_reset_epoch: 1,
    current_frame: "new.bin",
    mounted: true,
    gallery_version: 1,
    card_id: 1,
    usb_revision: 1,
  })

  assert.deepEqual(storage["lf-gallery-v1:aa:bb:cc:dd:ee:00"], { pictures: [{ id: "new.bin" }] })
  assert.equal(storage["lumenfolio-reset-epoch-aa:bb:cc:dd:ee:00"], 1)
})

test("Wi-Fi 上传遇到本地文件配额时清理预览缓存并重试", async () => {
  const files = ["frame-thumb-1-2.bmp", "keep.txt"]
  const removed = []
  let writes = 0
  global.wx = {
    env: { USER_DATA_PATH: "/user" },
    getFileSystemManager: () => ({
      readdirSync: () => files.slice(),
      unlinkSync: (path) => {
        removed.push(path)
        const name = path.split("/").pop()
        const index = files.indexOf(name)
        if (index >= 0) files.splice(index, 1)
      },
      unlink() {},
      writeFile({ success, fail }) {
        writes++
        if (writes === 1) {
          fail({ errMsg: "writeFile:fail the maximum size of the file storage limit is exceeded" })
          return
        }
        success()
      },
    }),
  }
  const session = new FrameSession({
    kind: "wifi",
    async upload() {
      return { status: 202, body: Buffer.from(JSON.stringify({ id: 7 })) }
    },
  })
  session.waitTransfer = async () => "ok"

  await session.submitFrame(new ArrayBuffer(8), "sd", "test.bin", null, false, {})

  assert.equal(writes, 2)
  assert.equal(removed[0], "/user/frame-thumb-1-2.bmp")
  assert.match(removed[1], /^\/user\/lumen-upload-\d+-\d+\.bin$/)
  assert.equal(removed.length, 2)
  assert.deepEqual(files, ["keep.txt"])
})

test("只重置目标设备，保留其他相框的历史、地址和缓存", () => {
  const storage = {
    lastFrame: { identity: "B" },
    "lumenfolio-frame-addresses": { A: "a", B: "b" },
    "lf-gallery-v1:A": { pictures: [] },
    "lf-gallery-v1:B": { pictures: [] },
    "lf-covers-v1": [{ identity: "B", key: "item", path: "/user/frame-thumb-1-1.bmp" }],
  }
  installWx(storage, ["frame-thumb-1-1.bmp"])
  clearMiniProgramCaches({ targetIdentity: "A" })
  assert.deepEqual(storage.lastFrame, { identity: "B" })
  assert.deepEqual(storage["lumenfolio-frame-addresses"], { B: "b" })
  assert.equal(storage["lf-gallery-v1:A"], undefined)
  assert.ok(storage["lf-gallery-v1:B"])
  assert.equal(storage["lf-covers-v1"].length, 1)
})

test("旧地址指向另一相框时，在处理恢复出厂标记前终止", async () => {
  const storage = { lastFrame: { identity: "bb:bb:bb:bb:bb:bb" } }
  installWx(storage, [])
  const session = new FrameSession({ kind: "wifi", request: async () => ({
    status: 200, body: Buffer.from(JSON.stringify({ id: storage.lastFrame.identity,
      display_result: "factory-reset-ok", factory_reset_epoch: 1 })),
  }) })
  session.expectedIdentity = "aa:aa:aa:aa:aa:aa"
  await assert.rejects(session.status(), /身份/)
  assert.ok(storage.lastFrame)
  assert.equal(session.lastStatus, null)
})

test("错过重置画面也按代次清除该机清单，后到旧状态不能覆盖新代次", () => {
  const { saveGallery, saveWidgets, thumbCacheKey } = require("../miniprogram/frame/gallery-cache")
  const { storageSnapshot, sameVolume, isFreshStorage } = require("../miniprogram/frame/widget-target")
  const { applyResetEpoch } = require("../miniprogram/frame/local-cache")
  const storage = { "lf-widgets-v1:B": { items: ["keep"] }, "lumenfolio-reset-epoch-A": 1 }
  installWx(storage, [])
  const session = new FrameSession({ kind: "bluetooth" })
  session.identity = "A"
  const status = { identity: "A", factory_reset_epoch: 1, mounted: true, card_id: 10,
    usb_revision: 0, gallery_version: 17, storage_generation: 0, display_result: "ok" }
  const item = { id: "LF-memo-1798560000000.bin", revision: "r" }
  const previous = storageSnapshot(status)
  session.recordStatus(status)
  saveGallery(session, { pictures: [item] }, previous)
  saveWidgets(session, [item])
  session.cacheRead("pictures:sd:", { pictures: [item] })
  const key = thumbCacheKey(session, item)
  session.recordStatus({ ...status, factory_reset_epoch: 2 })
  assert.equal(storage["lf-gallery-v1:A"], undefined)
  assert.equal(storage["lf-widgets-v1:A"], undefined)
  assert.ok(storage["lf-widgets-v1:B"])
  assert.equal(storage["lumenfolio-reset-epoch-A"], 2)
  assert.equal(session.cachedRead("pictures:sd:"), null)
  assert.equal(sameVolume(previous, session), false)
  assert.equal(isFreshStorage(previous, session.lastStatus), false)
  assert.notEqual(key, thumbCacheKey(session, item))
  saveGallery(session, { pictures: [item] }, previous)
  assert.equal(storage["lf-gallery-v1:A"], undefined)
  saveWidgets(session, [item])
  for (const epoch of [1, 2, 0, -1, 2.5, 0x100000000, "3", NaN]) {
    assert.equal(applyResetEpoch("A", epoch), false)
  }
  assert.throws(() => session.recordStatus(status), /过期/)
  assert.equal(session.lastStatus.factory_reset_epoch, 2)
  assert.equal(storage["lf-widgets-v1:A"].items.length, 1)
})

test("关闭后迟到的局域网回包和列表不能清掉新连接的照片或重新写回旧组件", async () => {
  const { saveGallery, saveWidgets } = require("../miniprogram/frame/gallery-cache")
  const identity = "aa:aa:aa:aa:aa:aa"
  const storage = { lastFrame: { identity } }
  installWx(storage, [])
  let finish
  const lan = new FrameSession({ kind: "wifi", request: () => new Promise(r => { finish = r }), close() {} })
  const session = new FrameSession({ kind: "bluetooth", close() {} })
  session.identity = lan.identity = identity
  session.lanSession = lan
  const pending = lan.status()
  await session.close()
  finish({ status: 200, body: Buffer.from(JSON.stringify({ id: identity, factory_reset_epoch: 5 })) })
  await assert.rejects(pending, /关闭/)
  saveGallery(session, { pictures: [{ id: "lost.bin" }] })
  saveWidgets(session, [{ id: "lost.bin" }])
  assert.deepEqual(storage, { lastFrame: { identity } })
})
