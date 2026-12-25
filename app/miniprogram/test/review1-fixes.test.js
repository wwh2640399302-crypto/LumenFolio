const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const vm = require("node:vm")

const ROOT = path.resolve(__dirname, "../miniprogram")

function loadMemoFontModule(wxMock, asyncLoader) {
  const filePath = path.join(ROOT, "frame/memo-font.js")
  const source = fs.readFileSync(filePath, "utf8")
  const mod = { exports: {} }
  const customRequire = (id) => {
    if (id === "./widget") return { SONG_FAMILY: "LFMemo" }
    throw new Error("unexpected require: " + id)
  }
  customRequire.async = asyncLoader
  const sandbox = {
    module: mod,
    exports: mod.exports,
    require: customRequire,
    wx: wxMock,
    Promise,
    Error,
    console,
  }
  vm.runInNewContext(source, sandbox, { filename: filePath })
  return mod.exports
}

function createPage(relPath, wxMock, extraStubs = {}) {
  let instance = null
  const prevPage = global.Page
  const prevWx = global.wx
  global.wx = wxMock
  global.Page = (definition) => {
    instance = {
      ...definition,
      data: structuredClone(definition.data),
    }
    instance.setData = (patch, cb) => {
      for (const [k, v] of Object.entries(patch || {})) {
        if (k.includes(".")) {
          const parts = k.split(".")
          let cur = instance.data
          for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]]
          cur[parts[parts.length - 1]] = v
        } else {
          instance.data[k] = v
        }
      }
      if (typeof cb === "function") cb()
    }
  }
  const savedCache = new Map()
  for (const [modId, exportsObj] of Object.entries(extraStubs)) {
    const resolved = require.resolve(modId)
    savedCache.set(resolved, require.cache[resolved])
    require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: exportsObj }
  }
  const pagePath = require.resolve(path.join(ROOT, relPath))
  delete require.cache[pagePath]
  try {
    require(pagePath)
  } finally {
    delete global.Page
    global.wx = prevWx
    for (const [resolved, oldEntry] of savedCache.entries()) {
      if (oldEntry) require.cache[resolved] = oldEntry
      else delete require.cache[resolved]
    }
  }
  return instance
}

function flushMicrotasks() {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

test("memo-font: data URI 失败时自动写入本地临时 WOFF2 降级并合并并发请求", async () => {
  const loadSources = []
  const written = []
  let asyncCalls = 0
  const wxMock = {
    env: { USER_DATA_PATH: "wxfile://usr" },
    base64ToArrayBuffer: (b64) => {
      const buf = Buffer.from(b64, "base64")
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    },
    getFileSystemManager: () => ({
      writeFile: ({ filePath, data, success }) => {
        written.push({ filePath, byteLength: data.byteLength })
        success()
      },
    }),
    loadFontFace: ({ source, success, fail }) => {
      loadSources.push(source)
      if (source.startsWith('url("data:')) fail({ errMsg: "data uri unsupported" })
      else success()
    },
  }
  const memoFont = loadMemoFontModule(wxMock, async (id) => {
    asyncCalls += 1
    return id.includes("-a/") ? "QUFB" : "QkJC"
  })
  const [r1, r2] = await Promise.all([memoFont.ensureMemoSong(), memoFont.ensureMemoSong()])
  assert.equal(r1, true)
  assert.equal(r2, true)
  assert.equal(asyncCalls, 2)
  assert.equal(memoFont.isMemoSongReady(), true)
  assert.equal(written.length, 1)
  assert.equal(written[0].filePath, "wxfile://usr/lf-memo-song.woff2")
  assert.equal(written[0].byteLength, 6)
  assert.match(loadSources[0], /^url\("data:font\/woff2;base64,QUFBQkJC"\)$/)
  assert.equal(loadSources[1], 'url("wxfile://usr/lf-memo-song.woff2")')
})

test("memo-font: data URI 与本地降级都失败后重置 inflight 允许重试", async () => {
  let attempt = 0
  const wxMock = {
    env: { USER_DATA_PATH: "wxfile://usr" },
    base64ToArrayBuffer: (b64) => {
      const buf = Buffer.from(b64, "base64")
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    },
    getFileSystemManager: () => ({
      writeFile: ({ success }) => success(),
    }),
    loadFontFace: ({ success, fail }) => {
      attempt += 1
      if (attempt <= 2) fail({ errMsg: "load failed" })
      else success()
    },
  }
  const memoFont = loadMemoFontModule(wxMock, async (id) => (id.includes("-a/") ? "QUFB" : "QkJC"))
  await assert.rejects(() => memoFont.ensureMemoSong(), /load failed/)
  assert.equal(memoFont.isMemoSongReady(), false)
  assert.equal(await memoFont.ensureMemoSong(), true)
  assert.equal(memoFont.isMemoSongReady(), true)
})

test("widgets: 宋体分包失败时降级系统字体预览并保留正文，重试成功后清除降级态", async () => {
  let shouldFail = true
  let ready = false
  let setContentsCalls = 0
  let previewCalls = 0
  const memoFontPath = path.join(ROOT, "frame/memo-font.js")
  const wxMock = {
    getStorageSync: () => null,
    createOffscreenCanvas: () => ({ getContext: () => ({}) }),
  }
  const page = createPage("pages/widgets/index.js", wxMock, {
    [memoFontPath]: {
      ensureMemoSong: async () => {
        if (shouldFail) throw new Error("network down")
        ready = true
        return true
      },
      isMemoSongReady: () => ready,
    },
  })
  global.wx = wxMock
  page.preview = () => {
    previewCalls += 1
    page.setData({ previewReady: true, previewError: "" })
  }
  page.createSelectorQuery = () => ({
    select: () => ({
      context: (cb) => ({
        exec: () => cb({
          context: {
            setContents: () => { setContentsCalls += 1 },
          },
        }),
      }),
    }),
  })
  page.owner = { identity: "dev-1" }
  page.pageSession = page.owner
  page.pageHidden = false

  // "gA" encodes song bit set (code = 2048 -> high=32='g', low=0='A').
  page.open("memo", { id: "LF-memo-1.bin", kind: "memo", layout: "lined", title: "测试", body: "诗", marks: "gA", align: "0" })
  page.editorReady()
  await flushMicrotasks()

  assert.equal(page.data.fontFallback, true)
  assert.equal(page.data.fontLoading, false)
  assert.equal(page.data.previewReady, true)
  assert.match(page.data.error, /系统字体预览/)
  assert.equal(setContentsCalls, 1)
  assert.ok(previewCalls >= 1)

  shouldFail = false
  await page.retrySongFont()
  assert.equal(page.data.fontFallback, false)
  assert.equal(page.data.error, "")
  assert.equal(setContentsCalls, 2)
  assert.ok(previewCalls >= 2)
})

test("widgets: ensureSongFont 异步完成前切换页面不会污染 progress/error", async () => {
  let rejectFont = null
  const memoFontPath = path.join(ROOT, "frame/memo-font.js")
  const page = createPage("pages/widgets/index.js", { getStorageSync: () => null }, {
    [memoFontPath]: {
      ensureMemoSong: () => new Promise((_, reject) => { rejectFont = reject }),
      isMemoSongReady: () => false,
    },
  })
  page.owner = { identity: "dev-1" }
  page.pageHidden = false
  page.fontTicket = 1
  page.setData({ kind: "memo", editing: "LF-memo-1.bin" })
  const pending = page.ensureSongFont()
  assert.equal(page.data.fontLoading, true)

  page.pageHidden = true
  page.setData({ progress: "新页面提示", error: "" })
  rejectFont(new Error("boom"))
  const ok = await pending
  assert.equal(ok, false)
  assert.equal(page.data.progress, "新页面提示")
  assert.equal(page.data.error, "")
})

test("compose: cropKey 与 previewKey 解耦、异步竞态防护、onUnload 清理与 rotate/reset 守卫", async () => {
  const sampleCalls = []
  let previewPaintCalls = 0
  let cropDrawCalls = 0
  let resolveSlowImage = null
  const ditherPath = path.join(ROOT, "frame/dither.js")
  const wxMock = {
    createOffscreenCanvas: ({ width, height }) => ({
      width,
      height,
      getContext: () => ({
        fillStyle: "",
        fillRect() {},
        save() {},
        translate() {},
        rotate() {},
        drawImage() { cropDrawCalls += 1 },
        restore() {},
        getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4) }),
      }),
      createImage: () => {
        const img = { src: "", onload: null, onerror: null }
        setTimeout(() => { if (img.onload) img.onload() }, 0)
        return img
      },
    }),
  }
  const page = createPage("pages/compose/index.js", wxMock, {
    [ditherPath]: {
      PANEL_WIDTH: 1200,
      PANEL_HEIGHT: 1600,
      renderSync: () => new Uint8Array(600 * 800),
    },
  })
  global.wx = wxMock
  page.onLoad()
  page.crop = { width: 1000, height: 1000, scale: 1, ox: 0, oy: 0, angle: 0 }
  page.setData({ picture: "file://a.jpg", tone: "natural", previewMode: true })

  // 1) 切换影调不会改变 cropKey，因此 sampleFor 命中原始缓存不重复采样
  page.sample = async (w, h) => {
    sampleCalls.push([w, h, page.data.picture])
    return new Uint8ClampedArray(w * h * 4)
  }
  const p1 = await page.sampleFor(600, 800, page.token)
  page.setData({ tone: "vivid" })
  const p2 = await page.sampleFor(600, 800, page.token)
  assert.equal(p1, p2)
  assert.equal(sampleCalls.length, 1)
  assert.notEqual(page.previewKey(), page.cropKey())

  // 2) setMode("crop") 递增 token 并重置 previewing，过期 makePreview 不得覆盖画布
  let releaseSample = null
  page.sample = () => new Promise((resolve) => { releaseSample = resolve })
  page.samples = {}
  const realPaint = page.paint
  page.paintPreview = async () => { previewPaintCalls += 1 }
  page.paint = () => {}
  const previewPromise = page.makePreview()
  await flushMicrotasks()
  assert.equal(page.data.previewing, true)
  page.setMode({ currentTarget: { dataset: { mode: "crop" } } })
  assert.equal(page.data.previewMode, false)
  assert.equal(page.data.previewing, false)
  releaseSample(new Uint8ClampedArray(600 * 800 * 4))
  await previewPromise
  assert.equal(previewPaintCalls, 0)
  assert.equal(Object.keys(page.samples).length, 0)

  // 3) 过期 paint() 不会在切换到 previewMode 后写画布
  page.canvas = () => new Promise((resolve) => {
    resolveSlowImage = () => resolve({
      width: 360,
      height: 480,
      _displayWidth: 360,
      getContext: () => ({ fillRect() {}, save() {}, translate() {}, rotate() {}, drawImage() { cropDrawCalls += 1 }, restore() {} }),
      createImage: () => ({ set src(_) {}, onload: null, onerror: null }),
    })
  })
  const callsBefore = cropDrawCalls
  realPaint.call(page)
  page.setData({ previewMode: true })
  resolveSlowImage()
  await flushMicrotasks()
  assert.equal(cropDrawCalls, callsBefore)

  // 4) rotate / reset 在 busy 或无效尺寸下直接返回
  page.setData({ busy: true })
  const oldAngle = page.crop.angle
  page.rotate({ currentTarget: { dataset: { turn: 90 } } })
  assert.equal(page.crop.angle, oldAngle)
  page.setData({ busy: false })
  page.crop.width = 0
  page.crop.scale = 2
  page.reset()
  assert.equal(page.crop.scale, 2)

  // 5) onUnload 递增 token 并释放大缓存
  const tokenBeforeUnload = page.token
  page.previewImage = {}
  page.previewCache = {}
  page.preview = {}
  page.image = {}
  page.retryFrame = {}
  page.samples = { "600x800": { key: "k", pixels: new Uint8Array(4) } }
  page.onUnload()
  assert.ok(page.token > tokenBeforeUnload)
  assert.equal(page.sampleCanvas, null)
  assert.equal(page.previewImage, null)
  assert.deepEqual(page.samples, {})
  assert.equal(page.previewCache, null)
  assert.equal(page.preview, null)
  assert.equal(page.image, null)
  assert.equal(page.retryFrame, null)
})

test("app.wxss: 失效选择器 .song-tool 已修正为 .font-tool", () => {
  const wxss = fs.readFileSync(path.join(ROOT, "app.wxss"), "utf8")
  assert.equal(wxss.includes(".format-bar .song-tool"), false)
  assert.equal(wxss.includes(".format-bar .font-tool"), true)
})
