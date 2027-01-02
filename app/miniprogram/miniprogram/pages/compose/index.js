const live = require("../../frame/live")
const workspace = require("../../frame/workspace")
const { storageSnapshot, frameVolumeGuard } = require("../../frame/widget-target")
const connector = require("../../frame/connector")
const dither = require("../../frame/dither")
const { TONE_PRESETS, DEFAULT_CUSTOM_TONE, normalizeCustomTone, applyTone } = require("../../frame/tone")
const gesture = require("../../frame/gesture")
const { userMessage } = require("../../frame/errors")
const { createUploadProgress } = require("../../frame/progress")
const { normalizeFrameName, frameNameError } = require("../../frame/protocol")
const memoFont = require("../../frame/memo-font")

const PANEL_WIDTH = dither.PANEL_WIDTH
const PANEL_HEIGHT = dither.PANEL_HEIGHT
/**
 * 预览只按面板像素的一半抖动。画布在屏幕上约 343 CSS px 宽，600×800 已经比屏幕密度高，
 * 抖动点每个仍小于一个 CSS 像素；再翻倍到 1200×1600 只多花四倍算力，看不出差别。
 * 上传帧依旧按 PANEL_WIDTH×PANEL_HEIGHT 生成，不受这里影响。
 */
const PREVIEW_DIVISOR = 2
const PREVIEW_WIDTH = PANEL_WIDTH / PREVIEW_DIVISOR
const PREVIEW_HEIGHT = PANEL_HEIGHT / PREVIEW_DIVISOR
const ALGORITHMS = [
  "最近色",
  "Floyd-Steinberg",
  "Bayer 4×4",
  "Bayer 8×8",
  "随机噪声",
  "Floyd-Steinberg（蛇形）",
  "Atkinson",
  "Sierra Lite",
  "Burkes",
  "Sierra Two-Row",
  "Sierra",
  "Stucki",
  "Jarvis–Judice–Ninke",
  "蓝噪声 64×64",
]
const INKS = [
  { name: "黑", color: "#171a39" },
  { name: "白", color: "#c8d0ce" },
  { name: "黄", color: "#c1a236" },
  { name: "红", color: "#8f432b" },
  { name: "蓝", color: "#415f9a" },
  { name: "绿", color: "#647242" },
]

/** 与 frame/dither.js 的 INKS 同序同值，打包成小端 ABGR 供 Uint32 直接写 ImageData。 */
const INK_PACKED = INKS.map((ink) => {
  const value = parseInt(ink.color.slice(1), 16)
  const red = (value >> 16) & 0xff
  const green = (value >> 8) & 0xff
  const blue = value & 0xff
  return ((0xff << 24) | (blue << 16) | (green << 8) | red) >>> 0
})
const LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

function toneMeta(toneId) {
  const found = TONE_PRESETS.find((item) => item.id === toneId) || TONE_PRESETS[0]
  return {
    toneName: found.name,
    toneLabel: found.id === "natural" ? "影调" : found.name,
  }
}

function customToneView(custom) {
  const normalized = normalizeCustomTone(custom)
  return {
    brightness: normalized.brightness,
    brightnessText: normalized.brightness > 0 ? `+${normalized.brightness}` : String(normalized.brightness),
    contrastPct: Math.round(normalized.contrast * 100),
    saturationPct: Math.round(normalized.saturation * 100),
  }
}

Page({
  data: {
    connected: false,
    label: "离线",
    picture: "",
    previewMode: false,
    previewing: false,
    algorithm: 1,
    algorithms: ALGORITHMS,
    tone: "natural",
    toneName: "自然",
    toneLabel: "影调",
    tonePresets: TONE_PRESETS,
    customTone: { ...DEFAULT_CUSTOM_TONE },
    customToneView: customToneView(DEFAULT_CUSTOM_TONE),
    toolbarPanel: "",
    inks: INKS,
    sdMounted: false,
    progress: "",
    percent: -1,
    error: "",
    busy: false,
    canCancel: false,
    checkGallery: false,
    photoName: "",
    photoNameError: "",
  },

  onLoad() {
    this.crop = { scale: 1, ox: 0, oy: 0, angle: 0, width: 0, height: 0 }
    this.token = 0
    this.paintToken = 0
    this.sampleQueue = Promise.resolve()
    this.samples = {}
    this.previewCache = null
    this.previewImage = null
    this.sampleCanvas = wx.createOffscreenCanvas({ type: "2d", width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT })
  },

  onShow() {
    live.observe(this, workspace)
    this.pageHidden = false
    if (this.unsubSong) this.unsubSong()
    this.unsubSong = typeof memoFont.subscribeMemoSong === "function" ? memoFont.subscribeMemoSong(this) : null
    if (workspace.current() && typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
  },

  onFrameStatus(session, status, wasLocked) {
    const label = session ? session.label() : "离线"
    if (this.data.connected !== Boolean(session) || this.data.label !== label) {
      this.setData({ connected: Boolean(session), label })
    }
    // 上传结束后结果仍属于原会话和存储卡，包括回执不确定时的图库入口。
    if (this.displayOwner && (this.displayOwner !== session || status?.mounted === false ||
        this.displayGuard !== frameVolumeGuard(storageSnapshot(status)))) this.clearResult()
    if (!session) {
      this.storageSession = null
      this.storageRead = null
      this.setData({ sdMounted: false, storageError: "", checkingStorage: false })
      return
    }
    // 实时状态覆盖旧的容量查询；旧固件没有 mounted 时才单独查询。
    const changed = session !== this.storageSession
    this.storageSession = session
    if (this.data.diskBusy || typeof status?.mounted === "boolean") {
      this.storageRead = null
      const sdMounted = !this.data.diskBusy && status?.mounted === true
      if (sdMounted !== this.data.sdMounted || this.data.storageError || this.data.checkingStorage) {
        this.setData({ sdMounted, storageError: "", checkingStorage: false })
      }
    } else if (changed || wasLocked) {
      this.detectStorage()
    }
    if (this.waitingDisplay && status?.display_state === "busy") this.seenBusy = true
    if (this.waitingDisplay && this.seenBusy && status?.display_state === "idle") {
      this.waitingDisplay = false
      this.setData({ progress: status.display_result === "ok" ? "画面已更新" : "照片已保存，请检查相框显示状态。" })
    }
  },

  onHide() {
    live.detach(this)
    this.pageHidden = true
    this.storageSession = null
    if (this.unsubSong) {
      this.unsubSong()
      this.unsubSong = null
    }
  },
  onUnload() {
    this.mediaPick = null
    if (this.uploadSignal) this.uploadSignal.aborted = true
    this.uploadSignal?.cancel?.()
    this.uploadSignal = null
    live.detach(this)
    this.token = (this.token || 0) + 1
    this.paintToken = (this.paintToken || 0) + 1
    this.sampleCanvas = null
    this.previewImage = null
    this.samples = {}
    this.previewCache = null
    this.preview = null
    this.image = null
    this.retryFrame = null
  },

  async detectStorage() {
    const session = this.storageSession
    if (!session || this.data.diskBusy) return
    const request = this.storageRead = {}
    const active = () => this.storageRead === request && session === this.storageSession && session === workspace.current()
    this.setData({ checkingStorage: true, storageError: "", sdMounted: false })
    try {
      const storage = await (session.refreshStorage ? session.refreshStorage() : session.storage())
      if (active()) this.setData({ sdMounted: storage.sdMounted })
    } catch (error) {
      if (active()) this.setData({ storageError: userMessage(error, "无法读取 SD 卡状态，请重试。") })
    } finally {
      if (active()) this.setData({ checkingStorage: false })
    }
  },

  clearResult() {
    this.retryFrame = null
    this.waitingDisplay = false
    this.displayOwner = null
    this.displayGuard = ""
    if (this.data.progress || this.data.error || this.data.checkGallery) {
      this.setData({ progress: "", percent: -1, error: "", checkGallery: false })
    }
  },

  editPhotoName(event) {
    const photoName = event.detail.value
    this.setData({ photoName, photoNameError: frameNameError(photoName) })
  },

  choosePicture() {
    if (this.data.busy) return
    const pick = this.mediaPick = {}
    const owner = workspace.current()
    const active = () => this.mediaPick === pick && !this.data.busy && owner === workspace.current()
    wx.chooseMedia({
      count: 1,
      mediaType: ["image"],
      sizeType: ["original"],
      success: (result) => {
        if (!active()) return
        const file = result.tempFiles && result.tempFiles[0]
        if (!file) return
        wx.getImageInfo({
          src: file.tempFilePath,
          success: (info) => {
            if (!active()) return
            this.clearResult()
            this.token += 1
            this.crop = {
              width: info.width,
              height: info.height,
              scale: Math.min(PANEL_WIDTH / info.width, PANEL_HEIGHT / info.height),
              ox: 0,
              oy: 0,
              angle: 0,
            }
            this.image = null
            this.samples = {}
            this.previewCache = null
            this.preview = null
            this.setData(
              { picture: file.tempFilePath, photoName: "", photoNameError: "", previewMode: false, previewing: false, error: "", progress: "", percent: -1 },
              () => this.paint()
            )
          },
          fail: () => { if (active()) this.setData({ error: "这张图片无法读取" }) },
        })
      },
    })
  },

  setMode(event) {
    if (this.data.busy || !this.data.picture) return
    const previewMode = event.currentTarget.dataset.mode === "preview"
    if (!previewMode) {
      this.token += 1
      this.paintToken = (this.paintToken || 0) + 1
      this.setData({ previewMode: false, previewing: false, toolbarPanel: "", error: "" })
      this.paint()
      return
    }
    this.setData({ previewMode: true, toolbarPanel: "", error: "" })
    this.makePreview()
  },

  goConnect() {
    wx.switchTab({ url: "/pages/connect/index" })
  },

  toggleTonePanel() {
    if (this.data.busy) return
    this.setData({ toolbarPanel: this.data.toolbarPanel === "tone" ? "" : "tone" })
  },

  selectAlgorithm(event) {
    if (this.data.busy) return
    this.clearResult()
    this.setData({ algorithm: Number(event.detail.value), toolbarPanel: "" })
    if (this.data.previewMode) this.makePreview()
  },

  selectTone(event) {
    if (this.data.busy) return
    const tone = event.currentTarget.dataset.tone
    if (!tone) return
    const keepOpen = tone === "custom"
    const nextPanel = keepOpen ? "tone" : ""
    if (tone === this.data.tone) {
      if (this.data.toolbarPanel !== nextPanel) this.setData({ toolbarPanel: nextPanel })
      return
    }
    this.clearResult()
    this.setData({ tone, ...toneMeta(tone), toolbarPanel: nextPanel })
    if (this.data.previewMode) this.makePreview()
  },

  changeCustomTone(event) {
    if (this.data.busy) return
    const param = event.currentTarget.dataset.param
    const value = Number(event.detail.value)
    if (!param || !Number.isFinite(value)) return
    const next = { ...this.data.customTone }
    if (param === "brightness") next.brightness = value
    else if (param === "contrastPct") next.contrast = value / 100
    else if (param === "saturationPct") next.saturation = value / 100
    else return
    const customTone = normalizeCustomTone(next)
    this.clearResult()
    this.setData({
      tone: "custom",
      ...toneMeta("custom"),
      customTone,
      customToneView: customToneView(customTone),
    })
    if (this.data.previewMode) this.makePreview()
  },

  resetCustomTone() {
    if (this.data.busy) return
    const customTone = { ...DEFAULT_CUSTOM_TONE }
    this.clearResult()
    this.setData({
      customTone,
      customToneView: customToneView(customTone),
    })
    if (this.data.previewMode) this.makePreview()
  },

  rotate(event) {
    if (this.data.busy || !this.crop || !(this.crop.width > 0) || !(this.crop.height > 0)) return
    this.rotateBy(Number(event.currentTarget.dataset.turn) * Math.PI / 180)
    this.afterCropChange()
  },

  reset() {
    const crop = this.crop
    if (this.data.busy || !crop || !(crop.width > 0) || !(crop.height > 0)) return
    crop.scale = Math.min(PANEL_WIDTH / crop.width, PANEL_HEIGHT / crop.height)
    crop.ox = 0
    crop.oy = 0
    crop.angle = 0
    this.afterCropChange()
  },

  fillToFrame() {
    const crop = this.crop
    if (!crop || !(crop.width > 0) || !(crop.height > 0) || this.data.busy) return
    const cos = Math.abs(Math.cos(crop.angle))
    const sin = Math.abs(Math.sin(crop.angle))
    // 保持当前方向：把屏幕四角逆旋转回图片坐标后，全部落在图片范围内。
    crop.scale = Math.max(
      (PANEL_WIDTH * cos + PANEL_HEIGHT * sin) / crop.width,
      (PANEL_WIDTH * sin + PANEL_HEIGHT * cos) / crop.height,
    )
    crop.ox = 0
    crop.oy = 0
    this.afterCropChange()
  },

  touchStart(event) {
    if (this.data.busy) return
    this.measureViewport()
    this.gesture = this.touchPoints(event.touches)
  },

  touchMove(event) {
    if (this.data.busy || this.data.previewMode || !this.gesture) return
    this.clearResult()
    const next = this.touchPoints(event.touches)
    if (!next) {
      this.pendingGesture = (event.touches || []).map((touch) => ({ clientX: touch.clientX, clientY: touch.clientY }))
      return
    }
    this.pendingGesture = null
    if (next.length === 1 && this.gesture.length === 1) {
      this.crop = gesture.translate(this.crop, this.gesture[0], next[0], this.viewWidth, this.viewHeight)
    } else if (next.length >= 2 && this.gesture.length >= 2 && this.viewWidth > 0 && this.viewHeight > 0) {
      const before = pair(this.gesture)
      const after = pair(next)
      if (before.distance > 0) {
        const anchor = this.panelPoint(after.x, after.y)
        this.zoom(after.distance / before.distance, anchor.x, anchor.y)
      }
      const raw = after.angle - before.angle
      this.rotateBy(Math.atan2(Math.sin(raw), Math.cos(raw)))
    }
    this.gesture = next
    this.paint()
  },

  touchEnd(event) {
    this.gesture = event.touches && event.touches.length ? this.touchPoints(event.touches) : null
  },

  afterCropChange() {
    this.clearResult()
    if (this.data.previewMode) this.makePreview()
    else this.paint()
  },

  openGallery() {
    wx.switchTab({ url: "/pages/gallery/index" })
  },

  changeConnection() {
    if (typeof connector.setManualOffline === "function") connector.setManualOffline(true)
    else workspace.close()
    wx.switchTab({ url: "/pages/connect/index" })
  },

  cropKey() {
    const crop = this.crop
    return [this.data.picture, crop.width, crop.height, crop.scale, crop.ox, crop.oy, crop.angle].join("|")
  },

  previewKey() {
    const toneKey = this.data.tone === "custom"
      ? `custom:${this.data.customTone.brightness},${this.data.customTone.contrast},${this.data.customTone.saturation}`
      : this.data.tone
    return [this.cropKey(), toneKey].join("|")
  },

  async makePreview() {
    const token = this.token + 1
    this.token = token
    const paintToken = this.paintToken = (this.paintToken || 0) + 1
    this.setData({ previewing: true, error: "" })
    try {
      await yieldToPage()
      if (token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
      const key = this.previewKey()
      const algorithm = this.data.algorithm
      const cached = this.previewCache
      if (cached && cached.key === key && cached.algorithm === algorithm) {
        this.preview = cached
        this.setData({ previewing: false })
        await this.paintPreview(token, paintToken)
        return
      }
      const pixels = await this.sampleFor(PREVIEW_WIDTH, PREVIEW_HEIGHT, token)
      if (token !== this.token || paintToken !== this.paintToken || !this.data.previewMode || !pixels) return
      await yieldToPage()
      if (token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
      const indices = dither.renderSync(applyTone(pixels, this.data.tone, this.data.customTone), PREVIEW_WIDTH, PREVIEW_HEIGHT, algorithm)
      if (token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
      this.previewCache = { key, algorithm, indices }
      this.preview = this.previewCache
      this.setData({ previewing: false })
      await this.paintPreview(token, paintToken)
    } catch (error) {
      if (token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
      this.setData({
        previewing: false,
        previewMode: false,
        error: userMessage(error, "六色预览生成失败，请重试。"),
      })
      this.paint()
    }
  },

  cancelUpload() {
    if (!this.data.canCancel || !this.uploadSignal) return
    this.uploadSignal.aborted = true
    if (this.uploadSignal.cancel) this.uploadSignal.cancel()
    this.setData({ canCancel: false, progress: "正在取消上传…" })
  },

  async upload() {
    const session = workspace.current()
    if (!session || this.data.diskBusy || this.data.liveBusy || !this.data.sdMounted ||
        !this.data.picture || this.data.busy) return
    const guard = frameVolumeGuard(storageSnapshot(session.lastStatus))
    if (!guard) {
      this.setData({ error: "未能确认 SD 卡，请刷新相框状态后重试" })
      return
    }
    const customName = this.data.photoName.trim()
    const exactName = customName ? normalizeFrameName(customName) : ""
    const nameError = frameNameError(customName)
    if (customName && (!exactName || nameError)) {
      this.setData({ photoNameError: nameError || "请输入有效名称，不能包含路径或非法字符", error: "照片名称无效，请修改后重试。" })
      return
    }
    const token = this.token
    this.mediaPick = null
    const current = () => this.uploadSignal === signal && session === workspace.current() &&
      session.lastStatus?.mounted !== false && guard === frameVolumeGuard(storageSnapshot(session.lastStatus))
    const signal = {
      guard, aborted: false, cancel: null, sent: false,
      accepted: () => current() && this.setData({ canCancel: false, progress: "相框已接收，正在准备刷新…" }),
    }
    this.waitingDisplay = false
    this.displayOwner = null
    this.uploadSignal = signal
    this.setData({ busy: true, error: "", canCancel: true, checkGallery: false, progress: "正在采样 1200×1600…", percent: 0 })
    try {
      const key = [session.identity, session.link.kind, this.previewKey(), this.data.algorithm].join("|")
      let frame = this.retryFrame?.key === key ? this.retryFrame.frame : null
      if (!frame) {
        const pixels = await this.sampleFor(PANEL_WIDTH, PANEL_HEIGHT, token)
        if (!current()) return
        if (signal.aborted || token !== this.token || !pixels) {
          this.setData({ error: "", progress: "已取消上传", percent: -1 })
          return
        }
        this.setData({ percent: 5, progress: "正在生成六色帧…" })
        await yieldToPage()
        if (!current()) return
        const indices = dither.renderSync(applyTone(pixels, this.data.tone, this.data.customTone), PANEL_WIDTH, PANEL_HEIGHT, this.data.algorithm)
        if (signal.aborted || token !== this.token) {
          this.setData({ error: "", progress: "已取消上传", percent: -1 })
          return
        }
        // 局域网足以秒传完整帧，不再为省几百 KiB 在手机上做高开销的 EPD2 压缩。
        // 蓝牙仍保留压缩，避免慢速链路发送 960 KiB 原始点阵。
        frame = dither.encode(indices, {
          compress: session.link.kind !== "wifi",
          thumb: true,
        })
        this.retryFrame = { key, frame }
      }
      const track = createUploadProgress("正在上传")
      this.setData({ percent: 70, progress: "正在上传 0% · 正在估算剩余时间" })
      await yieldToPage()
      if (!current()) return
      const uploadName = exactName || "Film 1.bin"
      const uploadOptions = exactName
        ? { signal, exactName: true }
        : { signal, film: true, exactName: true }
      const message = await session.uploadFrame(frame, "sd", uploadName, (sent, total) => {
        if (!current() || signal.aborted) return
        const step = track(sent, total, "等待相框确认")
        this.setData({
          percent: 70 + Math.floor(step.fraction * 29),
          progress: step.text,
        })
      }, uploadOptions)
      if (!current()) return
      const progress = !message || message === "画面已送达面板"
        ? "照片已保存，屏幕刷新约需 35 秒。期间闪烁属于正常现象。"
        : message
      this.retryFrame = null
      this.waitingDisplay = true
      this.seenBusy = this.data.liveBusy
      if (session.onStatusHint) session.onStatusHint()
      this.setData({ percent: 100, progress, checkGallery: true, photoName: "", photoNameError: "" })
    } catch (error) {
      if (!current()) return
      if (error?.saved) {
        this.retryFrame = null
        this.setData({ error: "", percent: 100, progress: "照片已保存，请到图库核对显示结果。", checkGallery: true })
      } else if ((error && error.cancelled) || signal.aborted) {
        this.setData({
          error: "", percent: -1, checkGallery: signal.sent,
          progress: signal.sent ? "已停止等待，照片可能已保存。请先查看图库再决定是否重传。" : "已取消上传",
        })
      } else {
        this.setData({
          checkGallery: signal.sent,
          error: userMessage(error, "上传结果暂时无法确认，请检查相框图库。"),
          progress: "",
          percent: -1,
        })
      }
    } finally {
      if (this.uploadSignal === signal) {
        const stale = !current()
        this.uploadSignal = null
        if (!stale) {
          this.displayOwner = session
          this.displayGuard = guard
        } else {
          this.clearResult()
          this.setData({ error: signal.sent ? "连接或存储已变化，请核对原相框图库。" : "连接或存储已变化，请重新确认后上传。" })
        }
        this.setData({ busy: false, canCancel: false })
      }
    }
  },

  rotateBy(delta) {
    const sin = Math.sin(delta)
    const cos = Math.cos(delta)
    const ox = this.crop.ox * cos - this.crop.oy * sin
    const oy = this.crop.ox * sin + this.crop.oy * cos
    this.crop.ox = ox
    this.crop.oy = oy
    this.crop.angle += delta
  },

  zoom(factor, anchorX, anchorY) {
    if (!(factor > 0)) return
    const centerX = PANEL_WIDTH / 2 + this.crop.ox
    const centerY = PANEL_HEIGHT / 2 + this.crop.oy
    const min = 0.05 * Math.min(PANEL_WIDTH / this.crop.width, PANEL_HEIGHT / this.crop.height)
    const max = 50 * Math.max(PANEL_WIDTH / this.crop.width, PANEL_HEIGHT / this.crop.height)
    const next = Math.min(max, Math.max(min, this.crop.scale * factor))
    const applied = next / this.crop.scale
    this.crop.scale = next
    this.crop.ox = anchorX - (anchorX - centerX) * applied - PANEL_WIDTH / 2
    this.crop.oy = anchorY - (anchorY - centerY) * applied - PANEL_HEIGHT / 2
  },

  measureViewport() {
    wx.createSelectorQuery().in(this).select("#viewport").boundingClientRect((rect) => {
      if (!rect || !(rect.width > 0) || !(rect.height > 0)) return
      this.viewWidth = rect.width
      this.viewHeight = rect.height
      this.viewLeft = rect.left
      this.viewTop = rect.top
      if (this.pendingGesture) {
        this.gesture = this.pendingGesture
        this.pendingGesture = null
        this.paint()
      }
    }).exec()
  },

  touchPoints(touches) {
    const points = []
    for (const touch of touches || []) {
      const located = gesture.canvasPoint(touch, {
        left: this.viewLeft,
        top: this.viewTop,
        width: this.viewWidth,
        height: this.viewHeight,
      })
      if (!located) return null
      points.push(located)
    }
    return points.length ? points : null
  },

  panelPoint(x, y) {
    return {
      x: x / this.viewWidth * PANEL_WIDTH,
      y: y / this.viewHeight * PANEL_HEIGHT,
    }
  },

  sample(width, height) {
    if (!this.sampleCanvas || this.sampleCanvas.width !== width || this.sampleCanvas.height !== height) {
      this.sampleCanvas = wx.createOffscreenCanvas({ type: "2d", width, height })
    }
    return this.draw(this.sampleCanvas, width, height, true)
  },

  /** 采样按尺寸分槽缓存（仅依赖裁剪参数，不含影调）：预览用 600×800，上传用 1200×1600，互不覆盖。 */
  sampleFor(width, height, token = this.token) {
    const key = this.cropKey()
    const slot = width + "x" + height
    const hit = this.samples[slot]
    if (hit && hit.key === key) return Promise.resolve(hit.pixels)
    const run = () => {
      if (token !== this.token) return null
      const latest = this.samples[slot]
      if (latest && latest.key === key) return latest.pixels
      return this.sample(width, height).then((pixels) => {
        if (token === this.token) this.samples[slot] = { key, pixels }
        return pixels
      })
    }
    const next = (this.sampleQueue || Promise.resolve()).then(run, run)
    this.sampleQueue = next.catch(() => {})
    return next
  },

  paint() {
    if (!this.data.picture || this.data.previewMode) return
    const token = this.token
    const paintToken = this.paintToken = (this.paintToken || 0) + 1
    this.canvas("#viewport").then((canvas) => {
      if (token !== this.token || paintToken !== this.paintToken || this.data.previewMode) return null
      const width = Math.max(2, Math.round((canvas._displayWidth || 360) * 2))
      const height = Math.round(width * 4 / 3)
      return this.draw(canvas, width, height, false, () =>
        token === this.token && paintToken === this.paintToken && !this.data.previewMode
      )
    }).catch((error) => {
      if (token !== this.token || paintToken !== this.paintToken || this.data.previewMode) return
      this.setData({ error: userMessage(error, "画面预览失败，请重新选择图片。") })
    })
  },

  async paintPreview(token = this.token, paintToken = this.paintToken) {
    if (!this.preview || token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
    const canvas = await this.canvas("#viewport")
    if (!this.preview || token !== this.token || paintToken !== this.paintToken || !this.data.previewMode) return
    if (canvas.width !== PANEL_WIDTH) canvas.width = PANEL_WIDTH
    if (canvas.height !== PANEL_HEIGHT) canvas.height = PANEL_HEIGHT
    const context = canvas.getContext("2d")
    if (!this.previewImage) this.previewImage = context.createImageData(PANEL_WIDTH, PANEL_HEIGHT)
    upsample(this.previewImage.data, this.preview.indices, PREVIEW_WIDTH, PREVIEW_HEIGHT, PREVIEW_DIVISOR)
    context.putImageData(this.previewImage, 0, 0)
  },

  canvas(selector) {
    return new Promise((resolve, reject) => {
      wx.createSelectorQuery().in(this).select(selector).fields({ node: true, size: true }).exec((result) => {
        const found = result && result[0]
        if (!found || !found.node) {
          reject(new Error("取景画布还没有准备好"))
          return
        }
        found.node._displayWidth = found.width
        resolve(found.node)
      })
    })
  },

  draw(canvas, width, height, readPixels, isActive) {
    if (isActive && !isActive()) return Promise.resolve(null)
    const src = this.data.picture
    return this.loadImage(canvas, src).then((image) => {
      if (isActive && !isActive()) return null
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext("2d")
      context.fillStyle = "#ffffff"
      context.fillRect(0, 0, width, height)
      context.save()
      const sx = width / PANEL_WIDTH
      const sy = height / PANEL_HEIGHT
      context.translate((PANEL_WIDTH / 2 + this.crop.ox) * sx, (PANEL_HEIGHT / 2 + this.crop.oy) * sy)
      context.rotate(this.crop.angle)
      context.drawImage(
        image,
        -this.crop.width * this.crop.scale * sx / 2,
        -this.crop.height * this.crop.scale * sy / 2,
        this.crop.width * this.crop.scale * sx,
        this.crop.height * this.crop.scale * sy,
      )
      context.restore()
      return readPixels ? context.getImageData(0, 0, width, height).data : null
    })
  },

  loadImage(canvas, src = this.data.picture) {
    if (this.image && this.image.src === src) return Promise.resolve(this.image)
    return new Promise((resolve, reject) => {
      const image = canvas.createImage()
      image.onload = () => {
        if (src === this.data.picture) this.image = image
        resolve(image)
      }
      image.onerror = () => reject(new Error("这张图片无法读取"))
      image.src = src
    })
  },
})

/** 让已经 setData 的进度先画出来，再进入下一段长计算。 */
function yieldToPage() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/** 把半分辨率的抖动结果按块放大写回整幅 ImageData，省掉对每个面板像素重新求最近色。 */
function upsample(target, indices, width, height, scale) {
  const fullWidth = width * scale
  if (LITTLE_ENDIAN) {
    const out = new Uint32Array(target.buffer, target.byteOffset, target.length >> 2)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const color = INK_PACKED[indices[y * width + x]]
        const left = x * scale
        for (let dy = 0; dy < scale; dy += 1) {
          const row = (y * scale + dy) * fullWidth + left
          for (let dx = 0; dx < scale; dx += 1) out[row + dx] = color
        }
      }
    }
    return
  }
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = INK_PACKED[indices[y * width + x]]
      const red = color & 0xff
      const green = (color >>> 8) & 0xff
      const blue = (color >>> 16) & 0xff
      for (let dy = 0; dy < scale; dy += 1) {
        for (let dx = 0; dx < scale; dx += 1) {
          const offset = ((y * scale + dy) * fullWidth + x * scale + dx) * 4
          target[offset] = red
          target[offset + 1] = green
          target[offset + 2] = blue
          target[offset + 3] = 255
        }
      }
    }
  }
}

function pair(touches) {
  const dx = touches[1].x - touches[0].x
  const dy = touches[1].y - touches[0].y
  return {
    x: (touches[0].x + touches[1].x) / 2,
    y: (touches[0].y + touches[1].y) / 2,
    distance: Math.hypot(dx, dy),
    angle: Math.atan2(dy, dx),
  }
}
