const live = require("../../frame/live")
const { durationLabel, chooseDuration } = require("../../frame/duration")
const {
  MAX_THUMB_CACHE, cacheThumbnail, removeCachedThumbs, bmpFromThumb, writeThumbnail,
  loadThumbIndex, retainFile, releaseFile, getCacheVersion,
} = require("../../frame/thumb")
const workspace = require("../../frame/workspace")
const connector = require("../../frame/connector")
const { normalizeFrameName, isProtectedFrameName, frameNameError } = require("../../frame/protocol")
const { userMessage } = require("../../frame/errors")

const { readGallery, saveGallery, sessionScope, thumbCacheKey } = require("../../frame/gallery-cache")
const { subscribeSession, subscribeConnector, unsubscribePage } = require("../../frame/page-session")
const { fetchThumbnailWithRetry } = require("../../frame/thumb-loader")
const {
  storageSnapshot, sameStorage, sameVolume, isFreshStorage, frameVolumeGuard, frameTargetGuard,
} = require("../../frame/widget-target")
const memoFont = require("../../frame/memo-font")

function realRule(picture) {
  return picture && picture.rule && !picture.rule.synthetic ? picture.rule : null
}

/** 已暂停的画面保持原有相对顺序，分页追加后仍只出现一个分组。 */
function grouped(pictures) {
  return pictures.filter(item => item.enabled !== false).concat(pictures.filter(item => item.enabled === false))
}

function clockText(minute) {
  return [Math.floor(minute / 60), minute % 60].map(value => String(value).padStart(2, "0")).join(":")
}

Page({
  data: {
    connected: false,
    connBusy: false,
    hasHistory: false,
    source: "sd",
    pictures: [],
    next: "",
    sd: "",
    sdMounted: false,
    snapshot: false,
    snapshotTime: "",
    rule: null,
    selected: "",
    preview: "",
    previewLoading: false,
    previewError: "",
    previewCanRetry: false,
    busy: false,
    orderBusy: false,
    renameOpen: false,
    renameValue: "",
    canRename: false,
    renameBusy: false,
    dragPressedIndex: -1,
    draggingIndex: -1,
    error: "",
  },

  onShow() {
    this.pageHidden = false
    this.inShow = true
    try {
      live.observe(this, workspace)
      if (this.unsubSong) this.unsubSong()
      this.unsubSong = typeof memoFont.subscribeMemoSong === "function" ? memoFont.subscribeMemoSong(this) : null
      if (typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
      this.previewRequest = (this.previewRequest || 0) + 1
      this.resetDragState()
      subscribeSession(this, workspace, (session) => {
        if (session !== this.cachedSession) this.showSession(session)
      }, { guardHidden: true })
      subscribeConnector(this, connector, (conn) => {
        this.setData({ connBusy: Boolean(conn.connecting), hasHistory: Boolean(conn.hasHistory) })
      }, { guardHidden: true })
      const conn = typeof connector.getState === "function" ? connector.getState() : { connecting: false, hasHistory: false }
      this.setData({ connBusy: Boolean(conn.connecting), hasHistory: Boolean(conn.hasHistory) })
      const resumingPreview = Boolean(this.resumingPreview)
      this.resumingPreview = false
      this.previewingImage = false
      const session = workspace.current()
      const previousSession = this.cachedSession
      const keepExpanded = resumingPreview && !this.data.diskBusy &&
        session?.lastStatus?.mounted !== false &&
        Boolean(this.data.selected && this.data.preview) &&
        session === previousSession
      const checkGeneration = Boolean(session && previousSession === session &&
        typeof session.checkStorageGeneration === "function")
      if (!keepExpanded) this.showSession(session, checkGeneration)
      if (checkGeneration) this.checkStorageGeneration(session)
    } finally {
      this.inShow = false
    }
  },

  onFrameStatus(session, status, wasLocked) {
    // 连接可能在别的页面完成；图库可见时直接跟随当前会话，不能等退出重进。
    if (session !== this.cachedSession) {
      this.showSession(session, Boolean(this.inShow))
      return
    }
    if (!status || !session) return
    // 上传或全局缓存回收后重读索引，避免把旧索引写回覆盖新缩略图。
    const uploadKey = session.readState?.uploadKey
    const cacheVer = getCacheVersion()
    if (uploadKey !== this.uploadKey || cacheVer !== this.thumbCacheVersion) {
      this.uploadKey = uploadKey
      this.thumbCacheVersion = cacheVer
      if (session === this.cachedSession) {
        this.thumbCache = loadThumbIndex()
        this.prefetchFull = false
      }
    }
    const version = status.gallery_version
    const volumeChanged = (this.loadedStorage && !sameVolume(this.loadedStorage, session)) ||
      (this.picturesVolume && !sameVolume(this.picturesVolume, session))
    const changed = volumeChanged || (this.version != null && version !== this.version) ||
      (this.unmounted && status.mounted === true)
    this.unmounted = status.mounted === false
    this.version = version
    if (this.data.diskBusy || status.mounted === false) {
      this.loadedStorage = null
      this.loadedSession = null
      this.orderRequest = (this.orderRequest || 0) + 1
      this.cancelPrefetch()
      this.cancelThumb()
      this.cancelDrag()
      if (this.renameRequest) this.renameRequest.stale = true
      if (this.data.previewLoading) {
        this.previewRequest += 1
        this.setData({ previewLoading: false, previewError: "存储暂不可用，请恢复后重新查看", previewCanRetry: false })
      }
      this.setData({
        snapshot: true, renameOpen: false, sd: "", sdMounted: false,
        orderBusy: false, dragPressedIndex: -1, draggingIndex: -1,
      })
      return
    }
    if (volumeChanged) {
      if (this.renameRequest) this.renameRequest.stale = true
      this.loadedStorage = null
      this.loadedSession = null
      this.picturesVolume = null
      this.orderRequest = (this.orderRequest || 0) + 1
      this.cancelPrefetch()
      this.cancelThumb()
      this.resetDragState()
      this.holdPreview("")
      this.previewRequest += 1
      this.setData({
        snapshot: true, pictures: [], selected: "", preview: "", sd: "", next: "",
        renameOpen: false, orderBusy: false, dragPressedIndex: -1, draggingIndex: -1,
      })
    }
    if (!wasLocked && !changed) return
    if (session !== this.cachedSession || this.pageHidden) return
    this.queueRefresh(session)
  },

  queueRefresh(session) {
    clearTimeout(this.refreshTimer)
    if (this.pageHidden || session !== workspace.current() || this.data.diskBusy) return
    if (this.refreshPending) {
      this.storageRefreshPending = true
    } else if (this.data.busy || this.data.orderBusy || this.savingRule || this.dragActive) {
      this.refreshTimer = setTimeout(() => this.queueRefresh(session), 250)
    } else {
      this.refresh(false, true)
    }
  },

  async checkStorageGeneration(session = workspace.current()) {
    if (!session || typeof session.checkStorageGeneration !== "function" || this.pageHidden) return
    try {
      const changed = await session.checkStorageGeneration(2500)
      if (session !== workspace.current() || this.pageHidden) return
      if (this.data.busy || this.data.orderBusy) {
        if (changed) this.queueRefresh(session)
        return
      }
      const fresh = this.loadedSession === session && !this.data.snapshot &&
        isFreshStorage(this.loadedStorage, session.lastStatus)
      if (changed) await this.refresh(false, true)
      else if (!fresh && !this.loadingSession && !this.refreshPending) await this.refresh()
    } catch {
      const fresh = this.loadedSession === session && !this.data.snapshot &&
        isFreshStorage(this.loadedStorage, session.lastStatus)
      if (!fresh && session === workspace.current() && !this.pageHidden && !this.data.busy &&
          !this.data.orderBusy && !this.loadingSession && !this.refreshPending) {
        await this.refresh()
      }
    }
  },

  showSession(session, skipRefresh = false) {
    const retain = this.data.snapshot && session && this.cacheOwner?.identity === session.identity &&
      this.data.preview && this.data.selected ? {
        selected: this.data.selected, preview: this.data.preview, rule: this.data.rule,
      } : {}
    const changedSession = this.cachedSession !== session
    if (changedSession) {
      this.loadedStorage = null
      this.loadedSession = null
      this.picturesVolume = null
      this.cancelPrefetch()
      this.cancelThumb()
      this.resetDragState()
      this.previewRequest += 1
      this.loadingSession = null
      this.refreshPending = false
      this.storageRefreshPending = false
      this.prefetchFull = false
      this.thumbCache = loadThumbIndex()
      this.savingRule = false
      this.displaying = false
      this.unmounted = session?.lastStatus?.mounted === false
      this.version = session?.lastStatus?.gallery_version
      this.renameRequest = null
      this.orderRequest = (this.orderRequest || 0) + 1
      this.cachedSession = session
    }
    const status = session?.lastStatus
    const changedStorage = this.loadedStorage && !sameStorage(this.loadedStorage, status)
    const showSaved = changedSession || changedStorage || !session || !this.data.pictures.length || this.data.snapshot
    const saved = showSaved && readGallery(session && session.identity)
    const usable = sameVolume(saved, session)
    const verified = Boolean(showSaved && usable && status?.mounted && !this.data.diskBusy &&
      saved.sdMounted && saved.sd && isFreshStorage(saved, status))
    if (showSaved) {
      this.loadedSession = verified ? session : null
      this.loadedStorage = usable && session ? { ...storageSnapshot(status), version: saved.version } : null
    }
    this.cacheOwner = session || (usable ? { identity: saved.identity, usb: saved.usb, resetEpoch: saved.resetEpoch } : null)
    const pictures = usable ? grouped(saved.pictures.map(item => present(item, "sd"))) : []
    if (showSaved) {
      this.picturesVolume = usable && pictures.length ? {
        identity: saved.identity, card: saved.card, usb: saved.usb,
        generation: saved.generation, resetEpoch: saved.resetEpoch,
      } : null
    }
    const retainedPicture = pictures.find(item => item.id === retain.selected)
    const keepPreview = retainedPicture && this.thumbCache?.get(thumbCacheKey(this.cacheOwner, retainedPicture)) === retain.preview
    this.holdPreview(keepPreview ? retain.preview : "")
    this.setData({
      connected: Boolean(session), selected: "", preview: "", previewLoading: false,
      previewError: "", renameOpen: false, renameValue: "", renameBusy: false, error: "",
      // 同一次绘制中切换清单与只读标记，避免已命中缓存时先绘制空列表。
      ...(changedSession ? { sd: "", sdMounted: false, busy: false, orderBusy: false, dragPressedIndex: -1, draggingIndex: -1 } : {}),
      ...(keepPreview ? retain : {}),
      ...(showSaved ? {
        pictures, snapshot: !verified && Boolean(pictures.length), next: verified ? saved.next : "",
        ...(verified ? { sd: saved.sd, sdMounted: true } : {}),
        snapshotTime: usable ? new Date(saved.updated).toLocaleString() : "",
      } : {}),
    })
    if (!session) return
    if (this.data.diskBusy || session.lastStatus?.mounted === false) {
      this.setData({ snapshot: true })
      return
    }
    this.focusCurrent(session)
    const fresh = this.loadedSession === session && !this.data.snapshot &&
      isFreshStorage(this.loadedStorage, session.lastStatus)
    // 同一会话已经在拉列表或代次未变时不要重复请求，避免每次切回都闪进度条。
    if (verified && changedSession) this.prewarm()
    if (!skipRefresh && !fresh && this.loadingSession !== session && !this.refreshPending) this.refresh()
  },

  focusCurrent(session) {
    const id = session.focusFrame
    if (!id || this.pageHidden) return
    const index = this.data.pictures.findIndex(item => item.id === id)
    if (index < 0) {
      if (this.data.snapshot || this.data.busy) return
      if (this.data.next) this.more()
      else session.focusFrame = ""
      return
    }
    if (this.data.snapshot && !this.thumbCache?.has(thumbCacheKey(session, this.data.pictures[index]))) return
    session.focusFrame = ""
    if (id !== this.data.selected) this.openPicture({ currentTarget: { dataset: { id } } })
    // tab 入场动画和快照替换都可能重置滚动位置，在布局稳定后复核一次。
    const active = () => !this.pageHidden && session === workspace.current() && this.data.selected === id
    const align = () => {
      if (!active()) return
      const row = this.data.pictures.findIndex(item => item.id === id)
      if (row < 0) return
      const query = wx.createSelectorQuery().in(this)
      query.select("#pic-" + row).boundingClientRect()
      query.selectViewport().scrollOffset()
      query.exec(([rect, viewport]) => {
        if (!active() || !rect || !viewport || Math.abs(rect.top - 12) < 2) return
        wx.pageScrollTo({ scrollTop: Math.max(0, viewport.scrollTop + rect.top - 12), duration: 0 })
      })
    }
    wx.nextTick(align)
    clearTimeout(this.alignTimer)
    this.alignTimer = setTimeout(align, 380)
  },

  enlarge() {
    const path = this.data.preview
    if (!path) return
    this.previewingImage = true
    wx.previewImage({
      current: path,
      urls: [path],
      fail: () => { this.previewingImage = false },
    })
  },

  /**
   * 手动重新读取清单与容量。
   *
   * 读缓存没有到期时间，只在写操作后失效。相框被换卡、别的 App 上传、
   * 或者相框自己改了内容之后，缓存里的清单已经过期，必须显式重取；
   * 缩略图按版本号复用，没变的图片不会重复下载。
   */
  async reload() {
    if (!workspace.current()) return this.goConnect()
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.busy || this.data.orderBusy) {
      wx.showToast({ title: "正在处理，请稍候", icon: "none" })
      return
    }
    await this.refresh(false, true)
  },

  /** 只有缺图或蓝牙清单失败时才申请高速通道。 */
  prewarm() {
    const session = workspace.current()
    if (!session || this.data.diskBusy || this.pageHidden || this.prefetchFull) return
    if (!this.listFailed && (this.thumbCache?.size >= MAX_THUMB_CACHE || !this.data.pictures.some(item =>
      !this.thumbCache?.has(thumbCacheKey(session, item))))) return
    if (session.link.kind === "wifi") {
      this.prefetchThumbs()
      return
    }
    if (session.lanSession && !this.listFailed) {
      this.prefetchThumbs()
      return
    }
    const task = session.prewarmWifi()
    if (task) task.then((lan) => {
      if (!lan || this.pageHidden || session !== workspace.current()) return
      // 首次 BLE 读取失败后，改用已校验的局域网会话补取清单。
      if (this.listFailed && !this.data.busy) this.refresh(true)
      else this.prefetchThumbs()
    })
  },

  /** 前台点击和后台预取共用一个下载槽，避免冷启动时挤满相框的缩略图队列。 */
  async loadThumb(session, item, signal) {
    const key = thumbCacheKey(session, item)
    const current = () => !(signal && signal.aborted) && !this.pageHidden && session === workspace.current() &&
      this.data.pictures.some((picture) => thumbCacheKey(session, picture) === key)
    const start = Date.now()
    const thumb = await fetchThumbnailWithRetry(session, {
      source: this.data.source,
      id: item.id,
      scale: 2,
      format: "lth2",
      signal,
      isCurrent: current,
    })
    if (!thumb || !current()) return
    const received = Date.now()
    const bmp = bmpFromThumb(thumb.data, thumb.width, thumb.height)
    const decoded = Date.now()
    const store = autoReclaim => writeThumbnail(bmp, {
      kind: "thumb", autoReclaim,
      exclude: new Set([this.data.preview, this.thumbPath].filter(Boolean)),
      commit: path => current() && this.saveThumbCache(key, path),
    })
    let path
    try {
      path = await store(false)
    } catch (error) {
      const { isQuotaError } = require("../../frame/errors")
      if (!isQuotaError(error)) throw error
      // 预取遇到空间限制就停止。点击时先回收孤立文件与旧槽位，复用已解码的数据并自动重试。
      this.prefetchFull = true
      if (!current() || (signal && this.data.selected !== item.id)) throw error
      await this.evictOldThumbs()
      path = await store(true)
    }
    if (!current()) return
    console.log("[thumb]", item.id, {
      bytes: thumb.data.byteLength, netMs: received - start, bmpMs: decoded - received,
      writeMs: Date.now() - decoded, totalMs: Date.now() - start,
    })
    return path
  },

  async fetchThumb(session, item, signal) {
    const task = this.loadThumb(session, item, signal)
    this.thumbInFlight = task
    this.thumbInFlightId = item.id
    this.thumbSignal = signal || null
    try {
      return await task
    } finally {
      if (this.thumbInFlight === task) {
        this.thumbInFlight = null
        this.thumbInFlightId = ""
        this.thumbSignal = null
      }
    }
  },

  /** 只取消后台缩略图 GET。同一张图保留在途请求供点击复用。 */
  cancelPrefetch(exceptId) {
    const signal = this.prefetchSignal
    if (!signal || signal.id === exceptId || signal.aborted) return
    signal.aborted = true
    if (signal.cancel) signal.cancel()
  },

  /** 快速切图时取消上一张缩略图，避免它传完才轮到新选择。 */
  cancelThumb(exceptId) {
    const signal = this.thumbSignal
    if (!signal || signal.id === exceptId || signal.aborted) return
    signal.aborted = true
    if (signal.cancel) signal.cancel()
  },

  async prefetchThumbs() {
    const session = workspace.current()
    if (this.prefetchRunning || !session || this.pageHidden || this.data.previewLoading || this.data.busy) return
    if (this.data.diskBusy || this.data.snapshot || (session.link.kind !== "wifi" && !session.lanSession)) return
    this.prefetchRunning = true
    try {
      for (const item of this.data.pictures) {
        if (this.thumbInFlight) await this.thumbInFlight.catch(() => {})
        if (this.pageHidden || this.data.previewLoading || this.data.busy || session !== workspace.current()) break
        if (item.label && !item.title) {
          const channel = session.lanSession || session
          const model = await channel.widget(item.id).catch(() => null)
          if (this.pageHidden || session !== workspace.current() || this.data.busy) break
          const index = this.data.pictures.indexOf(item)
          if (index >= 0 && model && model.title) {
            this.setData({ [`pictures[${index}].title`]: model.title })
            if (!this.data.snapshot) saveGallery(session, this.data, this.loadedStorage)
          }
          if (this.data.previewLoading) break
        }
        // 当前展开项由前台请求负责，后台预取不能再次触发相同的失败重试。
        if (item.id === this.data.selected) continue
        const key = thumbCacheKey(session, item)
        if (this.thumbCache && this.thumbCache.has(key)) continue
        if (this.prefetchFull || this.thumbCache?.size >= MAX_THUMB_CACHE) continue
        const signal = { id: item.id, aborted: false }
        this.prefetchSignal = signal
        try {
          await this.fetchThumb(session, item, signal)
        } catch (error) {
          if (error.cancelled) break
          console.warn("[thumb] prefetch", item.id, error.message)
          if (!error.status) {
            if (typeof connector.noteRequestFailure === "function") connector.noteRequestFailure(session, error)
            const msg = connector.classifyConnectionError(error, {
              kind: session.link && session.link.kind,
              phase: connector.getState().phase,
            }).message
            if (this.data.selected === item.id && !this.data.preview) {
              this.setData({ previewLoading: false, previewError: msg, previewCanRetry: true })
            } else if (!this.data.error) {
              this.setData({ error: msg })
            }
            break
          }
          if (error.status >= 500) break
        } finally {
          this.prefetchSignal = null
        }
      }
    } finally {
      this.prefetchRunning = false
    }
  },

  async reconnectInPlace(targetId = "") {
    const id = typeof targetId === "string" ? targetId : ""
    if (typeof connector.reconnect !== "function") return this.goConnect()
    const conn = connector.getState()
    if (!conn.hasHistory) return this.goConnect()
    if (conn.phase === "bt_off") {
      wx.showToast({ title: "请先打开手机蓝牙，开启后将自动重连", icon: "none" })
      return
    }
    this.setData({ connBusy: true, error: "" })
    try {
      const ok = await connector.reconnect("gallery-retry")
      if (this.pageHidden) return
      if (!ok) {
        const next = connector.getState()
        const msg = next.errorMessage || "未联系到相框，请短按相框按键唤醒后重试"
        this.setData({
          error: msg,
          ...(id && this.data.selected === id ? { previewLoading: false, previewError: msg, previewCanRetry: true } : {}),
        })
        wx.showToast({ title: msg, icon: "none", duration: 2400 })
        return
      }
      wx.showToast({ title: "相框已连接", icon: "none" })
      const session = workspace.current()
      if (session) {
        if (id) this.retryOpenById(id)
        else if (this.data.snapshot && !this.refreshPending) await this.refresh(false, true)
      }
    } finally {
      if (!this.pageHidden) this.setData({ connBusy: false })
    }
  },

  retryOpenById(id) {
    if (!id) return
    this.setData({ selected: "", preview: "", previewLoading: false, previewError: "", previewCanRetry: false })
    this.openPicture({ currentTarget: { dataset: { id } } })
  },

  retrySelectedPreview() {
    const id = this.data.selected
    if (!id) return
    if (!workspace.current()) {
      this.reconnectInPlace(id)
      return
    }
    this.retryOpenById(id)
  },

  goConnect() {
    wx.switchTab({ url: "/pages/connect/index" })
  },

  goCompose() {
    wx.switchTab({ url: "/pages/compose/index" })
  },

  goWidgets() {
    wx.switchTab({ url: "/pages/widgets/index" })
  },

  holdPreview(path) {
    if (this.thumbPath === path) return
    releaseFile(this.thumbPath)
    this.thumbPath = path
    retainFile(path)
  },

  onHide() {
    if (this.renameRequest) this.renameRequest.stale = true
    this.cancelDrag()
    const keepPreview = Boolean(this.previewingImage && this.data.selected && this.data.preview)
    this.previewingImage = false
    this.resumingPreview = keepPreview
    if (!keepPreview) this.holdPreview("")
    live.detach(this)
    clearTimeout(this.alignTimer)
    clearTimeout(this.refreshTimer)
    if (this.cachedSession) this.cachedSession.focusFrame = ""
    this.pageHidden = true
    this.inShow = false
    this.storageRefreshPending = false
    this.cancelPrefetch()
    this.cancelThumb()
    this.previewRequest += 1
    this.previewStartAt = 0
    unsubscribePage(this)
    if (this.unsubSong) {
      this.unsubSong()
      this.unsubSong = null
    }
  },

  onUnload() {
    this.onHide()
    this.holdPreview("")
  },

  hydrateThumbCache() {
    this.thumbCache = loadThumbIndex()
    this.thumbCacheVersion = getCacheVersion()
    this.holdPreview("")
  },

  clearPictureCache(id) {
    if (!this.thumbCache) this.thumbCache = loadThumbIndex()
    const prefix = `${sessionScope(workspace.current())}::${id}::`
    removeCachedThumbs((key) => key.startsWith(prefix), this.thumbCache)
    this.thumbCacheVersion = getCacheVersion()
  },

  clearThumbCache() {
    if (!this.thumbCache) this.thumbCache = loadThumbIndex()
    removeCachedThumbs(() => true, this.thumbCache)
    this.holdPreview("")
  },

  pruneThumbCache(session, pictures) {
    if (!this.thumbCache || !session) return
    const prefix = `${sessionScope(session)}::`
    const valid = new Set(pictures.map((item) => thumbCacheKey(session, item)))
    removeCachedThumbs((key) => key.startsWith(prefix) && !valid.has(key), this.thumbCache)
  },

  /** 先等待孤立文件与旧缩略图释放后再重试写入，保留正在显示和上传的文件。 */
  async evictOldThumbs() {
    const { reclaimThumbSpace } = require("../../frame/thumb")
    const exclude = new Set()
    if (this.data.preview) exclude.add(this.data.preview)
    if (this.thumbPath) exclude.add(this.thumbPath)
    const extraCandidates = this.thumbCache ? [...this.thumbCache.values()] : []
    await reclaimThumbSpace(exclude, undefined, extraCandidates)
    this.thumbCache = loadThumbIndex()
    this.thumbCacheVersion = getCacheVersion()
  },

  saveThumbCache(key, path) {
    if (!this.thumbCache) this.hydrateThumbCache()
    const saved = cacheThumbnail(this.thumbCache, key, path, this.thumbPath)
    if (saved) this.thumbCacheVersion = getCacheVersion()
    else this.prefetchFull = true
    return saved
  },

  noop() {},

  cancelDrag() {
    const active = this.dragActive
    const pressed = this.data.dragPressedIndex !== -1
    this.resetDragState()
    if (!active && !pressed) return
    const patch = { dragPressedIndex: -1, draggingIndex: -1 }
    if (active) patch.pictures = this.data.pictures.map(item => ({ ...item, dragStyle: "" }))
    this.setData(patch)
  },

  resetDragState() {
    this.dragTicket = (this.dragTicket || 0) + 1
    clearTimeout(this.dragHoldTimer)
    this.dragHoldTimer = null
    this.dragActive = false
    this.dragTouchIndex = -1
    this.dragFrom = -1
    this.dragTo = -1
    this.dragStartX = 0
    this.dragStartY = 0
    this.dragLastY = 0
    this.dragStepPx = 0
  },

  onDragTouchStart(event) {
    if (this.pageHidden || this.dragActive) return
    if (this.data.snapshot || this.data.busy || this.data.orderBusy || this.savingRule || this.data.pictures.length < 2) return
    const index = Number(event.currentTarget.dataset.index)
    const touch = event.touches && event.touches[0]
    if (!touch || !Number.isInteger(index) || index < 0 || index >= this.data.pictures.length) return
    clearTimeout(this.dragHoldTimer)
    this.dragTouchIndex = index
    this.dragStartX = touch.clientX
    this.dragStartY = touch.clientY
    this.dragLastY = touch.clientY
    this.setData({ dragPressedIndex: index })
    this.dragHoldTimer = setTimeout(() => {
      this.dragHoldTimer = null
      this.activateDrag(index)
    }, 200)
  },

  startDrag(event) {
    const index = Number(event.currentTarget.dataset.index)
    if (this.pageHidden || this.dragActive || this.dragTouchIndex !== index) return
    if (this.data.snapshot || this.data.busy || this.data.orderBusy || this.savingRule) {
      if (!this.data.snapshot) wx.showToast({ title: "正在处理，请稍候", icon: "none" })
      return
    }
    const touch = (event.touches && event.touches[0]) || (event.changedTouches && event.changedTouches[0])
    if (touch) {
      this.dragStartX = touch.clientX
      this.dragStartY = touch.clientY
      this.dragLastY = touch.clientY
    }
    this.activateDrag(index)
  },

  activateDrag(index) {
    if (this.pageHidden || this.data.pictures[index]?.enabled === false || this.data.next) return
    if (this.dragActive || this.data.snapshot || this.data.busy || this.data.orderBusy ||
        this.savingRule || this.data.pictures.length < 2) return
    if (!Number.isInteger(index) || index < 0 || index >= this.data.pictures.length) return
    clearTimeout(this.dragHoldTimer)
    this.dragHoldTimer = null
    this.dragTicket = (this.dragTicket || 0) + 1
    const ticket = this.dragTicket
    this.dragActive = true
    this.dragFrom = index
    this.dragTo = index
    this.dragStepPx = 0
    this.previewRequest = (this.previewRequest || 0) + 1
    if (wx.vibrateShort) wx.vibrateShort({ type: "light" })

    const collapse = this.data.selected ? { selected: "", preview: "", previewLoading: false, previewError: "", rule: null } : {}
    this.setData({ ...collapse, dragPressedIndex: -1, draggingIndex: index, error: "" }, () => this.measureDragStep(ticket))
  },

  measureDragStep(ticket) {
    wx.createSelectorQuery().in(this).selectAll(".gallery-item").boundingClientRect((rects) => {
      if (ticket !== this.dragTicket || !this.dragActive || !rects || rects.length === 0) return
      if (rects.length >= 2) {
        this.dragStepPx = Math.max(40, rects[1].top - rects[0].top)
      } else {
        this.dragStepPx = Math.max(40, rects[0].height + 10)
      }
      this.updateDragLayout(this.dragLastY - this.dragStartY)
    }).exec()
  },

  onDragTouchMove(event) {
    const touch = event.touches && event.touches[0]
    if (!touch) return
    this.dragLastY = touch.clientY
    if (!this.dragActive) {
      if (this.dragHoldTimer) {
        const dx = Math.abs(touch.clientX - this.dragStartX)
        const dy = Math.abs(touch.clientY - this.dragStartY)
        if (dx > 16 || dy > 16) {
          clearTimeout(this.dragHoldTimer)
          this.dragHoldTimer = null
          if (this.data.dragPressedIndex !== -1) this.setData({ dragPressedIndex: -1 })
        }
      }
      return
    }
    this.updateDragLayout(touch.clientY - this.dragStartY)
  },

  updateDragLayout(rawOffset) {
    const count = this.data.pictures.filter(item => item.enabled !== false).length
    const step = this.dragStepPx || 74
    const from = this.dragFrom
    if (from < 0 || from >= count) return
    const minOffset = -from * step
    const maxOffset = (count - 1 - from) * step
    const offset = Math.max(minOffset, Math.min(maxOffset, rawOffset))
    const to = Math.max(0, Math.min(count - 1, from + Math.round(offset / step)))
    this.dragTo = to

    const patch = {}
    for (let i = 0; i < count; i += 1) {
      let style = ""
      if (i === from) {
        style = `transform: translateY(${offset.toFixed(1)}px);`
      } else if (from < to && i > from && i <= to) {
        style = `transform: translateY(${-step}px);`
      } else if (from > to && i >= to && i < from) {
        style = `transform: translateY(${step}px);`
      }
      if ((this.data.pictures[i].dragStyle || "") !== style) {
        patch[`pictures[${i}].dragStyle`] = style
      }
    }
    if (Object.keys(patch).length) this.setData(patch)
  },

  async onDragTouchEnd() {
    const session = workspace.current()
    if (!this.dragActive || this.pageHidden || this.data.snapshot || this.data.diskBusy ||
        this.data.cardMissing || !session || (this.cachedSession && session !== this.cachedSession)) {
      this.cancelDrag()
      return
    }
    const from = this.dragFrom
    const to = this.dragTo
    this.resetDragState()

    const previous = this.data.pictures.map((item) => ({ ...item, dragStyle: "" }))
    if (from < 0 || to < 0 || from === to || from >= previous.length || to >= previous.length) {
      this.setData({ dragPressedIndex: -1, draggingIndex: -1, pictures: previous })
      return
    }
    const next = previous.slice()
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved)
    this.setData({ dragPressedIndex: -1, draggingIndex: -1, pictures: next, orderBusy: true, error: "" })

    const orderRequest = (this.orderRequest = (this.orderRequest || 0) + 1)
    const volume = this.picturesVolume || this.loadedStorage
    const guard = frameVolumeGuard(volume)
    try {
      await session.playlist({ order: next.map((item) => item.id) }, guard)
      if (session !== workspace.current() || this.orderRequest !== orderRequest) return
      this.loadedStorage = null
      saveGallery(session, this.data)
      wx.showToast({ title: "播放顺序已更新", icon: "none" })
    } catch (error) {
      if (session !== workspace.current() || this.orderRequest !== orderRequest) return
      this.setData({
        pictures: previous,
        error: userMessage(error, "保存播放顺序失败，请检查相框连接后重试。"),
      })
    } finally {
      if (session === workspace.current() && this.orderRequest === orderRequest) {
        this.setData({ orderBusy: false })
      }
    }
  },

  async refresh(retrying = false, force = false) {
    const session = workspace.current()
    if (!session || this.data.diskBusy || session.lastStatus?.mounted === false) return
    this.loadingSession = session
    const refreshKey = {}
    this.refreshPending = refreshKey
    this.listFailed = false
    this.setData({ busy: true, error: "" })
    try {
      if (session.link.kind === "bluetooth") {
        const lan = session.lanSession
        if (lan) {
          try {
            await this.refreshWifi(lan, session, force)
            if (this.refreshPending !== refreshKey) return
            if (session.lanSession === lan) session.setWifiWarmState("ready", lan.link.host)
            return
          } catch {
            if (this.refreshPending !== refreshKey) return
            if (session.lanSession === lan) {
              session.lanSession = null
              session.lastLanOkAt = 0
              session.setWifiWarmState("idle")
            }
          }
        }
        await this.refreshBluetooth(session, force)
      } else {
        await this.refreshWifi(session, session, force)
      }
    } catch (error) {
      if (this.loadingSession !== session || this.refreshPending !== refreshKey) return
      this.listFailed = true
      const netErr = typeof connector.isNetworkOrTimeoutError === "function" && connector.isNetworkOrTimeoutError(error)
      const msg = netErr && typeof connector.classifyConnectionError === "function"
        ? connector.classifyConnectionError(error, { kind: session.link && session.link.kind, phase: connector.getState().phase }).message
        : userMessage(error, "读取图库失败，请检查相框连接后重试。")
      this.setData({ error: msg })
    } finally {
      const shouldForceRefresh = this.storageRefreshPending &&
        this.loadingSession === session && this.refreshPending === refreshKey
      if (this.loadingSession === session && this.refreshPending === refreshKey) {
        this.loadingSession = null
        this.setData({ busy: false })
        if (!this.listFailed || !retrying) this.prewarm()
      }
      if (this.refreshPending === refreshKey) this.refreshPending = false
      if (shouldForceRefresh && !this.pageHidden && session === workspace.current()) {
        this.storageRefreshPending = false
        this.queueRefresh(session)
      } else if (!this.listFailed && session === workspace.current() && !this.pageHidden && !this.data.diskBusy) {
        this.focusCurrent(session)
      }
    }
  },

  // 文件名相同也可能已换卡或被覆盖，预览必须匹配完整版本。
  selectionFor(session, pictures) {
    const previous = this.data.pictures.find(item => item.id === this.data.selected)
    const current = pictures.find(item => item.id === this.data.selected)
    if (previous && current && thumbCacheKey(session, previous) === thumbCacheKey(session, current)) {
      return { selected: current.id, rule: realRule(current) }
    }
    this.previewRequest = (this.previewRequest || 0) + 1
    return { selected: "", rule: null, preview: "", previewLoading: false, previewError: "" }
  },

  async refreshWifi(session, owner = session, force = false) {
    const key = this.refreshPending
    const snap = storageSnapshot(owner.lastStatus)
    const [storage, page] = await Promise.all([
      force ? session.refreshStorage() : session.storage(),
      force ? session.refreshPictures(this.data.source) : session.pictures(this.data.source),
    ])
    if (owner !== workspace.current() || key !== this.refreshPending || this.data.diskBusy || this.unmounted) return
    if (!sameStorage(snap, owner.lastStatus)) {
      this.storageRefreshPending = true
      return
    }
    const pictures = grouped(page.pictures.map((picture) => present(picture, this.data.source)))
    if (!page.next) this.pruneThumbCache(owner, pictures)
    this.loadedSession = owner
    this.loadedStorage = snap
    this.picturesVolume = pictures.length ? snap : null
    this.setData({
      snapshot: false, sd: storage.sd, sdMounted: storage.sdMounted,
      pictures,
      next: page.next,
      ...this.selectionFor(owner, pictures),
    })
    saveGallery(owner, this.data, snap)
    this.focusCurrent(owner)
  },

  /**
   * 蓝牙同一时刻只跑一个 HTTP 请求，并发发出会让整页一起失败。
   * 先拿到列表，再补容量；失败只提示，不清掉已经显示的列表。
   */
  async refreshBluetooth(session, force = false) {
    const key = this.refreshPending
    const snap = storageSnapshot(session.lastStatus)
    const active = () => session === workspace.current() && key === this.refreshPending && !this.data.diskBusy && !this.unmounted
    const page = force
      ? await session.refreshPictures(this.data.source)
      : await session.pictures(this.data.source)
    if (!active()) return
    if (!sameStorage(snap, session.lastStatus)) {
      this.storageRefreshPending = true
      return
    }
    const pictures = grouped(page.pictures.map((picture) => present(picture, this.data.source)))
    if (!page.next) this.pruneThumbCache(session, pictures)
    this.loadedSession = session
    this.loadedStorage = snap
    this.picturesVolume = pictures.length ? snap : null
    this.setData({
      snapshot: false, pictures,
      next: page.next,
      ...this.selectionFor(session, pictures),
    })
    saveGallery(session, this.data)
    this.focusCurrent(session)
    try {
      const storage = force ? await session.refreshStorage() : await session.storage()
      if (active() && sameStorage(snap, session.lastStatus)) {
        this.setData({ sd: storage.sd, sdMounted: storage.sdMounted })
        saveGallery(session, this.data, snap)
      }
    } catch (error) {
      if (active()) this.setData({ error: userMessage(error, "读取相框容量失败，请检查连接后重试。") })
    }
  },

  async more() {
    const session = workspace.current()
    if (!session || this.data.diskBusy || this.unmounted || !this.data.next || this.data.busy || this.data.orderBusy) return
    const { source, next } = this.data
    const original = this.data.pictures
    const active = () => session === workspace.current() && this.data.source === source && this.data.pictures === original
    this.setData({ busy: true })
    try {
      const page = await session.pictures(source, next)
      if (!active() || this.data.diskBusy || this.unmounted || this.data.next !== next) return
      if (this.loadedStorage && !sameStorage(this.loadedStorage, session.lastStatus)) {
        this.queueRefresh(session)
        return
      }
      this.setData({ pictures: grouped(this.data.pictures.concat(page.pictures.map((picture) => present(picture, source)))), next: page.next })
      saveGallery(session, this.data, this.loadedStorage)
      if (page.next === next) session.focusFrame = ""
    } catch (error) {
      if (active()) this.setData({ error: userMessage(error, "加载更多图片失败，请检查相框连接后重试。") })
    } finally {
      if (session === workspace.current() && !this.refreshPending) {
        this.setData({ busy: false })
        if (!this.data.error && !this.data.diskBusy && !this.unmounted) this.focusCurrent(session)
        if (!session.focusFrame) this.prefetchThumbs()
      }
    }
  },

  async openPicture(event) {
    this.setData({ scheduleError: "" })
    const session = workspace.current()
    if ((!session && !this.cacheOwner) || this.savingRule || this.dragActive || this.data.orderBusy) return
    const id = event.currentTarget.dataset.id
    const picture = this.data.pictures.find((item) => item.id === id)
    if (!picture) return
    this.previewRequest = (this.previewRequest || 0) + 1
    const request = this.previewRequest
    if (this.data.selected === id) {
      this.holdPreview("")
      this.setData({ selected: "", preview: "", previewLoading: false, previewError: "", rule: null, error: "" })
      this.prefetchThumbs()
      return
    }
    const key = thumbCacheKey(session || this.cacheOwner, picture)
    if (this.thumbCacheVersion !== getCacheVersion()) this.hydrateThumbCache()
    const current = () => this.previewRequest === request && !this.pageHidden && session === workspace.current()
    const cached = () => this.thumbCache && this.thumbCache.get(key)
    const hitPath = cached()
    this.previewStartAt = Date.now()
    this.previewRetried = false
    this.setData({ selected: id, rule: realRule(picture), preview: hitPath || "", previewLoading: !hitPath, previewError: "", previewCanRetry: false, error: "" })
    if (hitPath) {
      this.thumbCache.delete(key)
      this.thumbCache.set(key, hitPath)
      this.holdPreview(hitPath)
      console.log("[thumb] cache-hit", id)
      this.prefetchThumbs()
      return
    }
    if (!session || this.data.snapshot || this.data.diskBusy) {
      const conn = typeof connector.getState === "function" ? connector.getState() : {}
      const reason = !session && conn.errorMessage
        ? conn.errorMessage
        : "这张照片尚未缓存，连接并同步后可查看。"
      this.setData({
        previewLoading: false,
        previewError: reason,
        previewCanRetry: Boolean(!this.data.diskBusy && !session && conn.hasHistory),
      })
      return
    }
    try {
      this.cancelPrefetch(id)
      // 连续切图时取消上一张，只让最后选中的照片占用缩略图通道。
      if (!cached() && this.thumbInFlight) {
        if (this.thumbInFlightId !== id) this.cancelThumb(id)
        await this.thumbInFlight.catch(() => {})
      }
      if (!current()) return
      const signal = { id, aborted: false }
      const path = cached() || await this.fetchThumb(session, picture, signal)
      if (!current()) return
      if (!path) {
        this.setData({ previewLoading: false, previewError: "预览加载中断，请重试", previewCanRetry: true })
        return
      }
      this.holdPreview(path)
      this.setData({ preview: path, previewLoading: false, previewCanRetry: false })
    } catch (error) {
      const wasActive = current()
      if (wasActive) {
        const netErr = typeof connector.isNetworkOrTimeoutError === "function" && connector.isNetworkOrTimeoutError(error)
        const beforeConn = typeof connector.getState === "function" ? connector.getState() : {}
        const msg = netErr && typeof connector.classifyConnectionError === "function"
          ? connector.classifyConnectionError(error, { kind: session.link && session.link.kind, phase: beforeConn.phase }).message
          : userMessage(error, "预览加载失败，请检查相框连接后重试。")
        if (typeof connector.noteRequestFailure === "function") connector.noteRequestFailure(session, error)
        const afterConn = typeof connector.getState === "function" ? connector.getState() : {}
        const lostSession = !workspace.current()
        // 如果本次失败触发了死会话快退（workspace.current() 变为 null），仍保留可读错误与原地重连按钮。
        if (!this.pageHidden && (current() || lostSession)) {
          this.setData({
            selected: id,
            rule: realRule(picture),
            preview: "",
            previewLoading: false,
            previewError: afterConn.errorMessage || msg,
            previewCanRetry: Boolean(netErr || afterConn.phase === "wifi_degraded" || lostSession || error.status === 503 || error.status === 429),
          })
        }
      }
    } finally {
      if (current()) this.prefetchThumbs()
    }
  },

  onPreviewLoad(event) {
    if (this.pageHidden || event.currentTarget.dataset.path !== this.data.preview) return
    if (this.data.selected && this.previewStartAt) {
      console.log("[thumb] image-load", this.data.selected, `${Date.now() - this.previewStartAt}ms`)
      this.previewStartAt = 0
    }
  },

  async onPreviewError(event) {
    const failedPath = event.currentTarget.dataset.path
    if (this.pageHidden || failedPath !== this.data.preview) return
    const session = workspace.current()
    const id = this.data.selected
    const picture = this.data.pictures.find((item) => item.id === id)
    if (!picture || !failedPath) return
    const owner = session || this.cacheOwner
    const key = owner && thumbCacheKey(owner, picture)
    const cached = key && this.thumbCache?.get(key)
    this.holdPreview("")
    if (cached === failedPath) {
      removeCachedThumbs(k => k === key, this.thumbCache, failedPath)
      if (this.thumbCache.get(key) === failedPath) this.thumbCache.delete(key)
    }
    if (!session || this.data.snapshot || this.data.diskBusy || this.data.cardMissing) {
      const canReconnect = !session && connector.getState?.().hasHistory
      this.setData({
        preview: "", previewLoading: false, previewCanRetry: Boolean(canReconnect),
        previewError: session ? "本地预览已失效，请恢复存储后刷新图库" : "本地预览已失效，请连接相框后重新加载",
      })
      return
    }
    if (cached) {
      if (this.previewRetried) {
        this.setData({ preview: "", previewLoading: false, previewError: "预览图片渲染失败" })
        return
      }
      this.previewRetried = true
      const request = ++this.previewRequest
      this.setData({ preview: "", previewLoading: true, previewError: "" })
      try {
        this.cancelPrefetch(id)
        if (this.thumbInFlight) {
          if (this.thumbInFlightId !== id) this.cancelThumb(id)
          await this.thumbInFlight.catch(() => {})
        }
        if (this.previewRequest !== request || this.pageHidden || session !== workspace.current()) return
        const signal = { id, aborted: false }
        const path = this.thumbCache.get(key) || await this.fetchThumb(session, picture, signal)
        if (this.previewRequest === request && !this.pageHidden && session === workspace.current()) {
          if (!path) {
            this.setData({ previewLoading: false, previewError: "预览加载中断，请重试", previewCanRetry: true })
            return
          }
          this.holdPreview(path)
          this.setData({ preview: path, previewLoading: false })
        }
      } catch (error) {
        if (this.previewRequest === request) {
          this.setData({
            preview: "",
            previewLoading: false,
            previewError: userMessage(error, "预览加载失败，请检查相框连接后重试。"),
          })
        }
      } finally {
        if (this.previewRequest === request) this.prefetchThumbs()
      }
      return
    }
    this.setData({ preview: "", previewLoading: false, previewError: "预览图片渲染失败" })
  },

  togglePhoto(event) {
    this.savePhotoRule({ ...this.data.rule, enabled: event.detail.value })
  },

  choosePhotoDuration() {
    const rule = this.data.rule
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.liveBusy) {
      wx.showToast({ title: "相框正在刷新画面或更新天气", icon: "none" })
      return
    }
    if (this.data.busy) {
      wx.showToast({ title: "正在处理，请稍候", icon: "none" })
      return
    }
    const session = workspace.current()
    if (!session || !rule || this.data.orderBusy) return
    const request = this.previewRequest
    const volume = this.picturesVolume || this.loadedStorage
    const active = () => !this.pageHidden && request === this.previewRequest && session === workspace.current() &&
      this.data.rule === rule && this.data.selected === rule.id && sameVolume(volume, session)
    chooseDuration(true, minutes => this.savePhotoRule({ ...rule, minutes }), active)
  },

  editRename(event) {
    const renameValue = event.detail.value
    const error = frameNameError(renameValue)
    this.setData({ renameValue, canRename: !error && !!normalizeFrameName(renameValue), error })
  },

  openRename() {
    if (this.data.snapshot || this.data.diskBusy || this.data.liveBusy) return
    const picture = this.data.pictures.find((item) => item.id === this.data.selected)
    if (!picture || picture.isWidget) return
    if (this.data.busy || this.data.orderBusy || this.data.renameBusy) {
      wx.showToast({ title: "正在处理，请稍候", icon: "none" })
      return
    }
    this.renameTarget = picture
    this.setData({ renameOpen: true, renameValue: picture.name, canRename: !!normalizeFrameName(picture.name), error: "" })
  },

  closeRename() {
    if (this.data.busy || this.data.orderBusy || this.data.renameBusy) return
    this.setData({ renameOpen: false, renameValue: "", error: "" })
  },

  cancelRename() {
    if (this.data.busy || this.data.orderBusy || this.data.renameBusy) return
    this.setData({ renameOpen: false, renameValue: "", error: "" })
  },

  confirmRename() {
    const picture = this.data.pictures.find((item) => item.id === this.data.selected)
    const name = normalizeFrameName(this.data.renameValue.trim())
    if (!picture || picture.isWidget || picture !== this.renameTarget || this.cachedSession !== workspace.current()) {
      this.cancelRename()
      return
    }
    if (!name || isProtectedFrameName(name)) {
      this.setData({ error: frameNameError(this.data.renameValue) || "请输入有效名称，不能包含路径或非法字符" })
      return
    }
    if (name.toLowerCase() === picture.id.toLowerCase()) {
      this.setData({ renameOpen: false, renameValue: "", error: "" })
      return
    }
    this.saveRename(name)
  },

  async saveRename(name) {
    if (this.data.snapshot || this.data.diskBusy || this.data.liveBusy || this.renameRequest) return
    const session = workspace.current()
    const picture = this.data.pictures.find((item) => item.id === this.data.selected)
    if (!session || !picture || picture.isWidget || this.data.busy || this.data.orderBusy || this.data.renameBusy) return
    // 预览在切页时失效，写卡请求仍须独立释放操作锁。
    const request = { stale: false }
    this.renameRequest = request
    const current = () => this.renameRequest === request && !request.stale &&
      !this.pageHidden && session === workspace.current()
    let reloadId = ""
    this.setData({ busy: true, orderBusy: true, error: "", renameBusy: true })
    const guard = frameTargetGuard(this.picturesVolume || this.loadedStorage, picture)
    try {
      const result = await session.renameFrame(this.data.source, picture.id, name, guard)
      if (!current()) return
      // 改名失败时原预览仍可完成；成功后才作废旧文件的在途读取。
      this.previewRequest += 1
      this.cancelThumb()
      this.cancelPrefetch()
      const pictures = this.data.pictures.map((item) => {
        if (item.id !== picture.id) return item
        return present({
          ...item,
          id: result.id,
          name: result.name,
          enabled: item.enabled,
          minutes: item.minutes,
        }, this.data.source)
      })
      const renamed = pictures.find(item => item.id === result.id)
      const stillSelected = this.data.selected === picture.id
      if (stillSelected && this.data.preview) {
        this.saveThumbCache(thumbCacheKey(session, renamed), this.data.preview)
      } else if (stillSelected) {
        reloadId = result.id
      }
      if (result.id !== picture.id) this.clearPictureCache(picture.id)
      this.setData({
        pictures,
        selected: stillSelected ? result.id : this.data.selected,
        rule: stillSelected ? realRule(renamed) : this.data.rule,
        previewLoading: Boolean(reloadId),
        previewError: "",
        renameOpen: false,
        renameValue: "",
        renameBusy: false,
      })
      this.loadedStorage = null
      saveGallery(session, this.data)
      wx.showToast({ title: "已重命名", icon: "none" })
    } catch (error) {
      if (current()) {
        this.setData({ error: userMessage(error, "重命名失败，请检查名称和相框连接后重试。") })
      }
    } finally {
      if (this.renameRequest === request) {
        this.renameRequest = null
        this.setData({ busy: !!this.refreshPending, orderBusy: false, renameBusy: false })
        if (request.stale) {
          if (!this.pageHidden && session === workspace.current() && !this.unmounted) this.queueRefresh(session)
        } else if (reloadId && this.data.selected === reloadId) {
          this.retryOpenById(reloadId)
        } else if (!this.pageHidden && !this.unmounted && !this.data.diskBusy &&
            session === workspace.current()) {
          this.prefetchThumbs()
        }
      }
    }
  },

  chooseDaily(event) {
    const rule = this.data.rule
    if (!rule?.canSchedule) return
    const [hour, minute] = event.detail.value.split(":").map(Number)
    const daily = hour * 60 + minute
    const other = this.data.pictures.find(item => item.id !== rule.id && item.daily_minute === daily)
    if (other) {
      this.setData({ rule: { ...rule }, scheduleError: clockText(daily) + " 已安排「" + (other.title || other.name) + "」，请换一个时间" })
      return
    }
    this.savePhotoRule({ ...rule, daily_minute: daily })
  },

  clearDaily() {
    if (this.data.rule?.canSchedule) this.savePhotoRule({ ...this.data.rule, daily_minute: -1 })
  },

  async savePhotoRule(rule) {
    const session = workspace.current()
    if (!session || this.data.snapshot || this.data.busy || this.data.orderBusy ||
        this.data.diskBusy || this.data.liveBusy || this.data.selected !== rule.id) return
    const volume = this.picturesVolume || this.loadedStorage
    if (!frameVolumeGuard(volume) || !sameVolume(volume, session)) {
      this.setData({ scheduleError: "请刷新图库后重新选择照片" })
      return
    }
    const current = () => session === workspace.current() && !this.pageHidden &&
      this.data.selected === rule.id && !this.data.snapshot && sameVolume(volume, session)
    this.setData({ busy: true, error: "" })
    try {
      this.savingRule = true
      const { id, enabled, minutes } = rule
      const update = { id, enabled, minutes }
      if (rule.canSchedule) update.daily_minute = rule.daily_minute
      await session.playlist(update, frameVolumeGuard(volume))
      if (!current()) return
      const pictures = grouped(this.data.pictures.map(item => item.id === id ? present({ ...item, ...update }, "sd") : item))
      const selected = pictures.find((item) => item.id === this.data.selected)
      this.setData({ pictures, rule: selected ? selected.rule : null, scheduleError: "" })
      this.loadedStorage = null
      saveGallery(session, this.data)
    } catch (error) {
      if (!current()) return
      this.setData({
        scheduleError: userMessage(error, "保存播放规则失败，请检查相框连接后重试。"),
        rule: this.data.rule,
      })
    } finally {
      if (session === workspace.current()) {
        this.savingRule = false
        this.setData({ busy: false })
      }
    }
  },

  async display() {
    const session = workspace.current()
    if (!session || this.displaying || this.data.snapshot || this.data.busy || this.data.orderBusy ||
        this.data.diskBusy || this.data.liveBusy || !this.data.selected) return
    this.displaying = true
    this.setData({ busy: true, error: "" })
    try {
      const picture = this.data.pictures.find(item => item.id === this.data.selected)
      const guard = frameTargetGuard(this.picturesVolume || this.loadedStorage, picture)
      if (!guard) throw new Error("请刷新图库后重新选择照片")
      await session.display(this.data.source, this.data.selected, guard)
      if (session !== workspace.current()) return
      wx.showToast({ title: "已安排刷新", icon: "none" })
    } catch (error) {
      if (session !== workspace.current()) return
      this.setData({ error: userMessage(error, "安排显示失败，请检查相框连接后重试。") })
    } finally {
      this.displaying = false
      if (session === workspace.current()) {
        this.setData({ busy: false })
        if (!this.data.liveBusy) this.prefetchThumbs()
      }
    }
  },

  remove() {
    const session = workspace.current()
    const picture = this.data.pictures.find((item) => item.id === this.data.selected)
    if (!session || !picture || !picture.removable || this.data.snapshot || this.data.busy ||
        this.data.orderBusy || this.data.diskBusy || this.data.liveBusy) return
    const volume = this.picturesVolume || this.loadedStorage
    const guard = frameTargetGuard(volume, picture)
    if (!guard) {
      this.setData({ error: "请刷新图库后重新选择照片" })
      return
    }
    const request = this.previewRequest
    wx.showModal({
      title: "删除图片",
      content: `删除 SD 卡中的「${picture.name}」？`,
      confirmText: "确认删除",
      success: (result) => {
        if (result.confirm && !this.pageHidden && request === this.previewRequest && sameVolume(volume, session) && session === workspace.current() &&
            this.data.selected === picture.id && this.data.pictures.includes(picture)) {
          this.confirmRemove({ id: picture.id, guard, volume })
        }
      },
    })
  },

  async confirmRemove(target = null) {
    const session = workspace.current()
    const removedId = target?.id || this.data.selected
    if (!session || this.data.snapshot || this.data.busy || this.data.orderBusy ||
        this.data.diskBusy || this.data.liveBusy || !removedId) return
    const activeVolume = this.picturesVolume || this.loadedStorage
    if (target?.volume && activeVolume && !sameVolume(target.volume, session)) return
    const picture = this.data.pictures.find((item) => item.id === removedId)
    const guard = target?.guard || frameTargetGuard(activeVolume, picture)
    this.previewRequest = (this.previewRequest || 0) + 1
    this.setData({ busy: true, error: "" })
    try {
      await session.remove(this.data.source, removedId, guard)
      if (session !== workspace.current()) return
      if (this.pageHidden || (activeVolume && !sameVolume(activeVolume, session))) {
        this.loadedStorage = null
        this.setData({ busy: false })
        return
      }
      if (this.thumbCache && session) {
        const prefix = `${sessionScope(session)}::${removedId}::`
        removeCachedThumbs((key) => key.startsWith(prefix), this.thumbCache)
      }
      this.holdPreview("")
      this.setData({ selected: "", preview: "", previewLoading: false, busy: false })
      await this.refresh()
    } catch (error) {
      if (session !== workspace.current()) return
      this.setData({ error: userMessage(error, "删除图片失败，请检查相框连接后重试。"), busy: false })
    }
  },
})

function present(picture, source) {
  const isWeather = Boolean(picture.id) && picture.id.toLowerCase() === "weather.bin"
  const component = /^LF-(calendar|memo|countdown)(?:-\d{13})?\.bin$/i.exec(picture.id)
  const label = component && { calendar: "日历", memo: "备忘录", countdown: "纪念日" }[component[1].toLowerCase()]
  const isWidget = Boolean(isWeather || label)
  const displayName = isWidget ? (isWeather ? "天气画报" : label) : String(picture.name || picture.id || "").replace(/\.bin$/i, "")
  return {
    ...picture,
    name: displayName,
    label,
    isWeather,
    isWidget,
    dragStyle: "",
    rule: typeof picture.enabled === "boolean" ? {
      id: picture.id, enabled: picture.enabled, minutes: picture.minutes, label: durationLabel(picture.minutes),
      canSchedule: Number.isInteger(picture.daily_minute),
      daily_minute: picture.daily_minute,
      dailyTime: picture.daily_minute >= 0 ? clockText(picture.daily_minute) : "",
    } : (isWidget ? {
      // 组件帧无轮播规则时占位，避免 WXML 误标为「SD 卡照片」；面板开关仍由 realRule() 过滤。
      id: picture.id, enabled: true, minutes: 0, label: "组件", synthetic: true,
    } : null),
    removable: source === "sd" && Boolean(picture.id) && !isWidget,
  }
}
