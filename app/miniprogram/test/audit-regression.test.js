const test = require("node:test")
const assert = require("node:assert/strict")
const { isQuotaError, userMessage } = require("../miniprogram/frame/errors")
const thumb = require("../miniprogram/frame/thumb")
const { decodeHttp, decodeText, isComplete } = require("../miniprogram/frame/http")
const { validationError, pollWifi } = require("../miniprogram/frame/wifi")
const dither = require("../miniprogram/frame/dither")
const { deflateZlib, inflateZlib } = require("../miniprogram/frame/zlib")
const widget = require("../miniprogram/frame/widget")
const live = require("../miniprogram/frame/live")

function ascii(text) {
  return Buffer.from(text, "ascii")
}

test("isQuotaError 识别微信配额错误并排除 SD 卡空间不足", () => {
  assert.equal(isQuotaError({ errCode: 1300202, errMsg: "writeFile:fail" }), true)
  assert.equal(isQuotaError({ errMsg: "writeFile:fail the maximum size of the file storage limit is exceeded" }), true)
  assert.equal(isQuotaError("存储空间不足"), true)
  assert.equal(isQuotaError("SD 卡空间不足"), false)
  assert.equal(isQuotaError("SD卡空间不足"), false)
  assert.equal(userMessage("401ms timeout?"), "网络请求超时，请检查网络后重试。")
  assert.equal(userMessage("device 500 bytes left"), "操作失败，请稍后重试。")
  assert.equal(userMessage("HTTP 503"), "服务暂时不可用，请稍后重试。")
  assert.equal(userMessage("statusCode: 429"), "请求过于频繁，请稍后再试。")
})

test("reclaimThumbSpace 清理孤立缩略图与残留上传包但保护在途文件", async () => {
  const files = [
    "frame-thumb-1-1.bmp",
    "lumen-upload-2-2.bin",
    "lumen-upload-3-3.bin",
    "keep.txt",
  ]
  const removed = []
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    getStorageSync: () => [],
    setStorageSync: () => {},
    removeStorageSync: () => {},
    getFileSystemManager: () => ({
      readdirSync: () => files.slice(),
      unlinkSync: (path) => {
        removed.push(path)
        const idx = files.indexOf(path.split("/").pop())
        if (idx >= 0) files.splice(idx, 1)
      },
      unlink: ({ filePath }) => {
        removed.push(filePath)
        const idx = files.indexOf(filePath.split("/").pop())
        if (idx >= 0) files.splice(idx, 1)
      },
    }),
  }
  thumb.retainFile("/usr/lumen-upload-3-3.bin")
  try {
    await thumb.reclaimThumbSpace(new Set())
    assert.deepEqual(removed.sort(), ["/usr/frame-thumb-1-1.bmp", "/usr/lumen-upload-2-2.bin"])
    assert.deepEqual(files.sort(), ["keep.txt", "lumen-upload-3-3.bin"])
  } finally {
    thumb.releaseFile("/usr/lumen-upload-3-3.bin")
  }
})

test("http 严格校验 UTF-8、状态行、空 content-length 和 chunked 结束标记", () => {
  assert.equal(decodeText(Uint8Array.from([0x41, 0x80, 0x42])), "A\ufffdB")
  assert.equal(decodeText(Uint8Array.from([0xe0, 0x80, 0xaf])), "\ufffd\ufffd\ufffd")
  assert.equal(decodeText(Uint8Array.from([0xed, 0xa0, 0x80])), "\ufffd\ufffd\ufffd")
  assert.equal(decodeText(Buffer.from("中文", "utf8")), "中文")

  const statusOnly = decodeHttp(ascii("HTTP/1.1 200\r\nContent-Length: 2\r\n\r\nok"))
  assert.equal(statusOnly.status, 200)
  assert.equal(decodeText(statusOnly.body), "ok")

  assert.equal(isComplete(ascii("HTTP/1.1 200 OK\r\nContent-Length: \r\n\r\n")), false)
  assert.equal(isComplete(ascii("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n")), false)
  assert.equal(isComplete(ascii("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\nabc\r\n0\r\n\r\n")), true)
})

test("wifi 按 UTF-8 字节校验且 pollWifi 等待 IP 就绪", async () => {
  assert.equal(validationError("中".repeat(10), ""), "")
  assert.match(validationError("中".repeat(11), ""), /32 字节/)
  assert.equal(validationError("a".repeat(32), ""), "")
  assert.equal(validationError("a".repeat(33), ""), "Wi-Fi 名称不能超过 32 字节")
  assert.equal(validationError("ok", "1234567"), "Wi-Fi 密码必须为空或 8–63 位")
  assert.equal(validationError("ok", "12345678"), "")

  let calls = 0
  const session = {
    async wifiStatus() {
      calls += 1
      if (calls === 1) return { configured: true, connected: true, ssid: "home", ip: "" }
      return { configured: true, connected: true, ssid: "home", ip: "192.168.1.9" }
    },
  }
  const result = await pollWifi(session, null, { timeoutMs: 5000 })
  assert.equal(calls, 2)
  assert.equal(result.ip, "192.168.1.9")
})

test("renderPureSync 对抗锯齿边缘不再产生蓝/绿伪彩", () => {
  // PURE_INKS 索引: 0=INK, 1=PAPER, 2=GOLD, 3=RED, 4=BLUE, 5=GREEN
  const blends = [
    { a: [0x2d, 0x2b, 0x55], b: [0xf5, 0xf5, 0xf0], forbid: [4], name: "INK/PAPER" },
    { a: [0xde, 0x52, 0x40], b: [0xf5, 0xf5, 0xf0], forbid: [5], name: "RED/PAPER" },
    { a: [0xff, 0xc9, 0x06], b: [0x2d, 0x2b, 0x55], forbid: [5], name: "GOLD/INK" },
  ]
  for (const { a, b, forbid, name } of blends) {
    const pixels = new Uint8ClampedArray(101 * 4)
    for (let i = 0; i <= 100; i += 1) {
      const t = i / 100
      pixels[i * 4] = Math.round(a[0] + (b[0] - a[0]) * t)
      pixels[i * 4 + 1] = Math.round(a[1] + (b[1] - a[1]) * t)
      pixels[i * 4 + 2] = Math.round(a[2] + (b[2] - a[2]) * t)
      pixels[i * 4 + 3] = 255
    }
    const indices = dither.renderPureSync(pixels, 101, 1)
    for (let i = 0; i <= 100; i += 1) {
      assert.equal(forbid.includes(indices[i]), false, `${name} t=${i}% got ink ${indices[i]}`)
    }
  }
})

test("zlib 解压复用共享表不会串扰", () => {
  const a = Uint8Array.from({ length: 512 }, (_, i) => (i * 3) & 0xff)
  const b = Uint8Array.from({ length: 512 }, (_, i) => (i < 256 ? 0 : 1))
  assert.deepEqual(inflateZlib(deflateZlib(a), a.length), a)
  assert.deepEqual(inflateZlib(deflateZlib(b), b.length), b)
  assert.deepEqual(inflateZlib(deflateZlib(a), a.length), a)
})

test("widget 防御非字符串 body、支持 rgba 颜色并忽略 CRLF", () => {
  assert.throws(() => widget.restoreMemo({ kind: "memo", layout: "grid", flow: true, body: 123 }), /损坏/)
  assert.equal(widget.restoreMemo({ kind: "memo", layout: "grid", body: 123 }).body, 123)

  const fallback = { size: 52, color: 0, bold: false, italic: false, underline: false }
  const style = widget.editorStyle({ color: "rgba(96, 126, 203, 0.8)", bold: true }, fallback)
  assert.equal(style.color, 1)
  assert.equal(style.bold, true)

  const delta = widget.readDelta({ ops: [{ insert: "a\r\nb\n" }] }, fallback)
  assert.equal(delta.body, "a\nb")
  assert.equal(delta.marks.length, 4)
})

test("live.observe 封面读取只走已有会话不主动唤醒 Wi-Fi", async () => {
  let seenOptions = null
  const session = {
    identity: "aa:bb:cc:dd:ee:00",
    lastStatus: { current_frame: "a.bin", gallery_version: 1, card_id: 1, usb_revision: 1, mounted: true },
    async transport(preview, options) {
      seenOptions = { preview, options }
      return this
    },
    link: {
      kind: "bluetooth",
      async request() {
        return { status: 200, body: new ArrayBuffer(0) }
      },
    },
  }
  const page = { data: {}, setData(patch) { Object.assign(this.data, patch) } }
  const origWx = global.wx
  global.wx = { getStorageSync: () => "", env: { USER_DATA_PATH: "/usr" } }
  try {
    live.observe(page, { current: () => session }, true)
    await new Promise((resolve) => setTimeout(resolve, 420))
    assert.deepEqual(seenOptions, { preview: true, options: { wake: false } })
  } finally {
    live.detach(page)
    global.wx = origWx
  }
})

test("gallery-cache 支持组件列表持久缓存并随 forgetGallery 清理", () => {
  const store = {}
  const origWx = global.wx
  global.wx = {
    getStorageSync: (key) => (key in store ? store[key] : ""),
    setStorageSync: (key, val) => { store[key] = val },
    removeStorageSync: (key) => { delete store[key] },
  }
  try {
    const { readWidgets, saveWidgets, forgetGallery } = require("../miniprogram/frame/gallery-cache")
    const session = { identity: "aa:bb:cc:dd:ee:00", lastStatus: { gallery_version: 3, card_id: 9, usb_revision: 2 } }
    saveWidgets(session, [{ id: "LF-memo-1.bin", kind: "memo", title: "清单", label: "备忘录", icon: "icon-note", body: "hi" }])
    const cached = readWidgets("aa:bb:cc:dd:ee:00")
    assert.equal(cached.items.length, 1)
    assert.equal(cached.items[0].title, "清单")
    assert.equal(cached.version, 3)
    forgetGallery("aa:bb:cc:dd:ee:00")
    assert.equal(readWidgets("aa:bb:cc:dd:ee:00"), null)
  } finally {
    global.wx = origWx
  }
})

test("环形缓存槽位严格封顶且配额不足时自动回收旧文件重试", async () => {
  const store = {}
  const files = new Map([["frame-thumb-999-888.bmp", new ArrayBuffer(10)]])
  let failOnce = true
  const origWx = global.wx
  global.wx = {
    env: { USER_DATA_PATH: "/usr" },
    getStorageSync: (key) => (key in store ? store[key] : ""),
    setStorageSync: (key, val) => { store[key] = val },
    removeStorageSync: (key) => { delete store[key] },
    getFileSystemManager: () => ({
      readdirSync: () => [...files.keys()],
      unlinkSync: (path) => { files.delete(path.split("/").pop()) },
      unlink: ({ filePath, success }) => { files.delete(filePath.split("/").pop()); success?.() },
      writeFile: ({ filePath, data, success, fail }) => {
        if (failOnce) {
          failOnce = false
          fail({ errCode: 1300202, errMsg: "writeFile:fail the maximum size of the file storage limit is exceeded" })
          return
        }
        files.set(filePath.split("/").pop(), data)
        success()
      },
    }),
  }
  try {
    for (let i = 0; i < 20; i += 1) {
      await thumb.writeThumbnail(new ArrayBuffer(4), { kind: "thumb", autoReclaim: true })
    }
    const thumbFiles = [...files.keys()].filter((name) => name.startsWith("frame-thumb-0-"))
    assert.equal(thumbFiles.length, thumb.MAX_THUMB_CACHE)
    assert.equal(files.has("frame-thumb-999-888.bmp"), false)

    for (let i = 0; i < 24; i += 1) {
      await thumb.writeThumbnail(new ArrayBuffer(4), { kind: "cover", autoReclaim: true })
    }
    const coverFiles = [...files.keys()].filter((name) => name.startsWith("frame-thumb-1-"))
    assert.equal(coverFiles.length, thumb.MAX_COVERS)

    const w0 = await thumb.writeThumbnail(new ArrayBuffer(4), { kind: "weather", autoReclaim: true })
    const w1 = await thumb.writeThumbnail(new ArrayBuffer(4), { kind: "weather", autoReclaim: true })
    assert.notEqual(w0, w1)
    assert.equal([...files.keys()].filter((name) => name.startsWith("frame-thumb-2-")).length, 2)

    // 旧版时间戳缩略图即使仍在历史索引中，也应被视为失效并在回收时清理。
    store["lf-covers-v1"] = [
      { identity: "a", key: "legacy", path: "/usr/frame-thumb-1797780657802-6531.bmp" },
      { identity: "a", key: "ring", path: "/usr/frame-thumb-1-0.bmp" },
    ]
    files.set("frame-thumb-1797780657802-6531.bmp", new ArrayBuffer(10))
    assert.deepEqual(thumb.coverEntries().map((e) => e.key), ["ring"])
    await thumb.reclaimThumbSpace(new Set())
    assert.equal(files.has("frame-thumb-1797780657802-6531.bmp"), false)
  } finally {
    global.wx = origWx
  }
})

test("createUploadProgress 统一输出百分比与预计剩余时间", () => {
  const { createUploadProgress, formatDuration } = require("../miniprogram/frame/progress")
  assert.equal(formatDuration(0.5), "不到 1 秒")
  assert.equal(formatDuration(15), "15 秒")
  assert.equal(formatDuration(125), "2 分 5 秒")
  const track = createUploadProgress("正在上传", Date.now() - 10000)
  const mid = track(500, 1000, "等待确认")
  assert.equal(mid.percent, 50)
  assert.match(mid.text, /^正在上传 50% · 预计剩余 /)
  const done = track(1000, 1000, "等待确认")
  assert.equal(done.percent, 100)
  assert.equal(done.text, "正在上传 100% · 等待确认")
})

test("inspectFirmware 严格校验芯片型号、项目名、版本号与末尾 SHA-256（不限文件名）", () => {
  const { inspectFirmware } = require("../miniprogram/frame/protocol")
  const { sha256 } = require("../miniprogram/frame/sha256")
  const buf = Buffer.alloc(320)
  buf[0] = 0xe9
  buf.writeUInt16LE(0x0009, 12)
  buf[23] = 1
  buf.writeUInt32LE(0xabcd5432, 32)
  buf.write("0.5.3", 48)
  buf.write("LumenFolio", 80)
  buf.fill(0x22, 176, 208)
  const digest = Buffer.from(sha256(Uint8Array.from(buf.subarray(0, 288)).buffer), "hex")
  digest.copy(buf, 288)
  const ok = inspectFirmware(Uint8Array.from(buf).buffer, { requireChecksum: true })
  assert.equal(ok.version, "0.5.3")

  const badChip = Buffer.from(buf)
  badChip.writeUInt16LE(0x0005, 12)
  assert.throws(() => inspectFirmware(Uint8Array.from(badChip).buffer, { requireChecksum: true }), /ESP32-S3/)

  const badHash = Buffer.from(buf)
  badHash[120] ^= 0xff
  assert.throws(() => inspectFirmware(Uint8Array.from(badHash).buffer, { requireChecksum: true }), /校验和无效/)

  const badProject = Buffer.from(buf)
  badProject.write("OtherApp\0\0\0", 80)
  Buffer.from(sha256(Uint8Array.from(badProject.subarray(0, 288)).buffer), "hex").copy(badProject, 288)
  assert.throws(() => inspectFirmware(Uint8Array.from(badProject).buffer, { requireChecksum: true }), /LumenFolio/)
})
