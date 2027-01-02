const live = require("../../frame/live")
const { durationLabel, chooseDuration } = require("../../frame/duration")
const { bmpFromThumb, writeThumbnail, removeFile } = require("../../frame/thumb")
const workspace = require("../../frame/workspace")
const widget = require("../../frame/widget")
const location = require("../../frame/location")
const cityLabels = require("../../frame/city-label")
const memoFont = require("../../frame/memo-font")
const { ensureMemoSong, isMemoSongReady } = memoFont
const { readWidgets, saveWidgets, forgetWidgets } = require("../../frame/gallery-cache")
const { userMessage } = require("../../frame/errors")
const { createUploadProgress } = require("../../frame/progress")
const { subscribeSession, unsubscribePage } = require("../../frame/page-session")
const { readStorage, writeStorage, removeStorage } = require("../../frame/storage")
const { fetchThumbnailWithRetry } = require("../../frame/thumb-loader")

const { playlistChanged, clearPlaylist, syncPlaylist } = require("../../frame/playlist-form")
const { types, readWidgetList } = require("../../frame/widget-list")
const {
  storageSnapshot, sameStorage, sameVolume, isFreshStorage, checkWidgetTarget,
} = require("../../frame/widget-target")

function isDarkTheme() {
  try {
    const info = typeof wx !== "undefined" && (
      typeof wx.getAppBaseInfo === "function" ? wx.getAppBaseInfo() :
        (typeof wx.getSystemInfoSync === "function" ? wx.getSystemInfoSync() : null)
    )
    return Boolean(info && info.theme === "dark")
  } catch {
    return false
  }
}

function describeDate(dateText) {
  const target = Math.floor(Date.parse(`${dateText}T00:00:00Z`) / 86400000)
  if (!Number.isFinite(target)) return ""
  const delta = target - widget.localDay()
  if (delta < 0) return `已经 ${Math.abs(delta)} 天`
  if (delta === 0) return "就是今天 · 0 天"
  return `还有 ${delta} 天`
}

/** 设备编辑数据随会话销毁，避免旧画面被提交到另一台相框。 */
function memoDraftKey(volume, id) {
  if (!volume?.identity || volume.card == null) return id ? null : "lf-draft:offline"
  return "lf-draft:" + [volume.identity, volume.resetEpoch ?? 0, volume.card, id || "new"].join("/")
}

// 已有新建稿时，自动重连带来的离线稿独立存放，按后进先出恢复。
function newDraftSlot(key, pending) {
  let slot = key
  let latest = null
  let index = 0
  while (pending?.key === slot || readStorage(slot)) {
    latest = slot
    slot = key + "/" + (++index)
  }
  return { latest, free: slot }
}

function initialData() {
  return {
    previewError: "", previewReady: false,
    formats: {}, formatPanel: "", taskFocus: -1, fontLoading: false, fontFallback: false,
    alignments: [{ id: "left", name: "左对齐" }, { id: "center", name: "居中" }, { id: "right", name: "右对齐" }],
    memoLayouts: widget.MEMO_LAYOUTS, memoColors: widget.MEMO_COLORS, ...widget.memoDraft(), tasks: [],
    types, heading: "组件", kind: "", items: [], itemsReady: false, itemsLoading: false, busy: false, connected: false,
    title: "", body: "", date: "", dateRelation: "", editing: "", editingRule: null, error: "", progress: "", uploadPercent: -1,
    playlist: null, playlistBusy: false, playlistError: "", weatherBusy: false,
    weatherError: "", weatherLabel: "", editingPlace: false, locating: false,
    cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1, searchingCity: false,
    weatherPlaceLabel: "",
    weatherPreview: "", weatherPreviewLoading: false, weatherPreviewError: "",
    weatherReady: false, weatherVisible: false,
  }
}

Page({
  data: initialData(),

  onShow() {
    live.observe(this, workspace)
    this.pageHidden = false
    if (this.unsubSong) this.unsubSong()
    this.unsubSong = typeof memoFont.subscribeMemoSong === "function" ? memoFont.subscribeMemoSong(this) : null
    if (typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
    subscribeSession(this, workspace, (session) => {
      if (this.owner !== session) this.bindSession(session)
    })
    this.bindSession(workspace.current())
  },

  bindOfflineDraft(status) {
    if (this.data.kind !== "memo" || this.draftKey !== "lf-draft:offline" ||
        !status?.identity || status.mounted === false || status.card_id == null) return
    const volume = storageSnapshot(status)
    if (this.editStorage?.identity && !sameStorage(this.editStorage, status)) return
    this.editStorage = volume
    const oldKey = this.draftKey
    this.draftKey = newDraftSlot(memoDraftKey(volume), this.unsavedMemo).free
    const original = readStorage(oldKey)
    if (!this.draftDirty && !original) return
    // 写失败时仍保留设备归属，后续输入只重试该设备的草稿。
    this.draftDirty = true
    this.offlineSource = original && JSON.stringify(original)
    this.flushDraft()
  },

  onFrameStatus(session, status, wasLocked) {
    if (session && session === this.pageSession) this.bindOfflineDraft(status)
    if (this.data.kind === "memo" && this.editStorage?.identity && session?.identity === this.editStorage.identity &&
        status?.mounted && status.card_id === this.editStorage.card &&
        (status.factory_reset_epoch ?? 0) === this.editStorage.resetEpoch &&
        status.usb_revision === this.editStorage.usb && status.storage_generation != null) {
      // 原卡重新挂载后仍由 checkWidgetTarget 核对文件修订号。
      this.editStorage = { ...this.editStorage, generation: status.storage_generation }
      if (!this.data.editing) this.editStorage.version = status.gallery_version
    }
    const changed = this.data.itemsReady && !sameStorage(this.listStorage, status)
    if (changed || this.data.diskBusy) this.setData({ itemsReady: false })
    const restored = this.missingCard && status?.mounted === true
    this.missingCard = status?.mounted === false
    const weather = this.data.kind === "weather"
    if (this.data.diskBusy || this.missingCard) {
      if (weather && (this.playlistStorage || this.data.playlist)) clearPlaylist(this)
      return
    }
    if (!session || session !== this.pageSession) return
    const refresh = wasLocked || restored || changed
    if (!this.data.kind && refresh) this.loadItems()
    if (weather && (playlistChanged(this, session) ||
        (refresh && !this.data.editingPlace && !this.data.playlistBusy))) this.syncPlaylist()
  },

  bindSession(session) {
    if (this.owner !== session && (this.owner || this.editStorage?.identity)) {
      const stored = this.flushDraft()
      if (!stored) this.unsavedMemo = { key: this.draftKey, draft: this.draftSnapshot() }
      this.buffer = null
      this.listSession = null
      this.listStorage = null
      this.playlistSession = null
      this.playlistStorage = null
      this.weatherPreviewStorage = null
      this.cancelPending()
      removeFile(this.weatherThumbPath)
      this.weatherThumbPath = ""
      // 同一台相框切换连接方式时保留编辑器，保存仍按打开时的卡和文件版本核对。
      const origin = this.editStorage
      const offline = this.draftKey === "lf-draft:offline" && !origin?.identity
      const sameDevice = origin?.identity && session?.identity === origin.identity &&
        (session.lastStatus?.factory_reset_epoch ?? origin.resetEpoch) === origin.resetEpoch
      const sameCard = !session?.lastStatus?.mounted || session.lastStatus.card_id === origin?.card
      const keepDraft = this.data.kind === "memo" && (offline || (origin?.identity && !session) || (sameDevice && sameCard))
      if (!keepDraft) {
        this.draftKey = null
        this.setData(initialData())
      }
    }
    this.owner = session
    if (this.pageHidden) return
    this.pageSession = session
    this.setData({ connected: !!session })
    let freshList = Boolean(session && this.data.itemsReady && this.listSession === session &&
      isFreshStorage(this.listStorage, session.lastStatus))
    if (!this.data.kind && !freshList) {
      const identity = session ? session.identity : readStorage("lastFrame", null)?.identity
      const cached = identity && readWidgets(identity)
      const status = session?.lastStatus
      const compatible = sameVolume(cached, session)
      freshList = Boolean(compatible && status?.mounted && !this.data.diskBusy &&
        isFreshStorage(cached, status))
      this.listStorage = compatible ? { ...storageSnapshot(status), version: cached.version } : null
      this.listSession = freshList ? session : null
      this.setData({ items: compatible ? cached.items : [], itemsReady: freshList })
    }
    if (this.data.kind && this.data.kind !== "weather") {
      this.bindOfflineDraft(session?.lastStatus)
      if (!this.editStorage?.identity && !this.data.editing && session && session.lastStatus?.mounted !== false) {
        this.editStorage = storageSnapshot(session.lastStatus)
      }
      this.preview()
    }
    if (!session || this.data.diskBusy || this.data.cardMissing) return
    if (this.data.kind === "weather") {
      if (!(this.playlistSession === session && this.data.playlist &&
          isFreshStorage(this.playlistStorage, session.lastStatus))) {
        this.syncPlaylist()
      }
    } else if (!this.data.kind && !freshList) {
      this.loadItems()
    }
  },

  onHide() {
    this.flushDraft()
    live.detach(this)
    this.pageHidden = true
    unsubscribePage(this)
    if (this.unsubSong) {
      this.unsubSong()
      this.unsubSong = null
    }
    this.cancelPending()
    this.buffer = null
  },

  clearWeatherThumb() {
    this.weatherPreviewStorage = null
    if (this.weatherThumbPath) {
      removeFile(this.weatherThumbPath)
      this.weatherThumbPath = ""
    }
    if (this.data.weatherPreview) this.setData({ weatherPreview: "" })
  },

  cancelSave() {
    if (this.saveSignal) {
      this.saveSignal.aborted = true
      this.saveSignal.cancel?.()
      this.saveSignal = null
      this.setData({ busy: false, uploadPercent: -1, progress: "" })
    }
  },

  /** 取消原卡的天气预览、更新轮询与定位回调。 */
  cancelWeatherTasks() {
    if (this.weatherPreviewSignal) {
      this.weatherPreviewSignal.aborted = true
      this.weatherPreviewSignal.cancel?.()
      this.weatherPreviewSignal = null
    }
    this.weatherPreviewTicket = (this.weatherPreviewTicket || 0) + 1
    this.clearWeatherThumb()
    this.locationTicket = (this.locationTicket || 0) + 1
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.weatherTicket = (this.weatherTicket || 0) + 1
    clearTimeout(this.weatherTimer)
    this.setData({ locating: false, searchingCity: false, weatherBusy: false, weatherPreviewLoading: false })
  },

  clearWeatherSettings() {
    this.cancelWeatherTasks()
    this.setData({
      weatherVisible: false, weatherReady: false, weatherLabel: "", weatherPlaceLabel: "",
      editingPlace: false, cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1,
      weatherError: "", weatherPreviewError: "",
    })
  },

  cancelPending() {
    this.editorRead = null
    this.closeReq = null
    this.listTicket = (this.listTicket || 0) + 1
    this.fontTicket = (this.fontTicket || 0) + 1
    this.playlistTicket = (this.playlistTicket || 0) + 1
    if (this.data.playlistBusy) this.playlistStorage = null
    this.cancelWeatherTasks()
    this.cancelSave()
    this.setData({ itemsLoading: false, playlistBusy: false, fontLoading: false, busy: false })
    this.pageSession = null
    clearTimeout(this.paintTimer)
  },

  onUnload() {
    unsubscribePage(this)
    this.onHide()
    removeFile(this.weatherThumbPath)
    this.weatherThumbPath = ""
  },

  weatherHelp() {
    wx.showModal({
      title: "启用天气服务",
      content: "请先让相框连接可上网的 2.4 GHz Wi-Fi。若缺少凭据，请联系设备提供者，或在电脑上通过 USB 写入和风天气项目凭据。配置后重新连接相框，选择城市并开启天气。",
      showCancel: false,
    })
  },

  goConnect() { wx.switchTab({ url: "/pages/connect/index" }) },

  goGallery() { wx.switchTab({ url: "/pages/gallery/index" }) },

  /** 本机写入后，状态轮询可能尚未返回新版目录。强制重读改过的正文。 */
  invalidateList(session, id) {
    forgetWidgets(session.identity)
    if (this.owner !== session) return
    this.listTicket = (this.listTicket || 0) + 1
    const items = id ? this.data.items.map(item =>
      item.id === id ? { ...item, revision: "" } : item) : this.data.items
    this.setData({ items, itemsReady: false, itemsLoading: false })
  },

  /** 读取期间换卡或版本变化时，只自动重试一次。 */
  async loadItems(retry = true) {
    const session = this.pageSession
    if (!session || this.data.diskBusy || this.data.cardMissing) return
    const ticket = this.listTicket = (this.listTicket || 0) + 1
    const storage = storageSnapshot(session.lastStatus)
    const reuse = sameVolume(this.listStorage, session)
    const previous = reuse ? this.data.items : []
    this.setData({ itemsLoading: true, itemsReady: false, error: "", ...(!reuse ? { items: [] } : {}) })
    try {
      const current = () => session === this.pageSession && ticket === this.listTicket
      const items = await readWidgetList(session, current, previous)
      if (!current() || !items) return
      if (!sameStorage(storage, session.lastStatus)) {
        if (this.data.diskBusy || this.data.cardMissing || this.data.kind) return
        if (retry) return this.loadItems(false)
        throw new Error("相框内容正在变化，请稍后重新读取组件")
      }
      this.listSession = session
      this.listStorage = storage
      // 天气设置暂时读取失败时，保留其余组件，下一次进入再核对。
      if (items.some(item => item.kind === "weather" && !item.rule)) {
        this.listSession = null
        forgetWidgets(session.identity)
      } else {
        saveWidgets(session, items)
      }
      this.setData({ items, itemsReady: true })
    } catch (error) {
      if (session === this.pageSession && ticket === this.listTicket) {
        this.setData({ error: userMessage(error, "读取组件失败，请检查相框连接后重试。") })
      }
    } finally {
      if (session === this.pageSession && ticket === this.listTicket) {
        this.setData({ itemsLoading: false })
      }
    }
  },

  queueDraft() {
    if (!this.draftKey || this.data.kind !== "memo") return
    this.draftDirty = true
    clearTimeout(this.draftTimer)
    this.draftTimer = setTimeout(() => this.flushDraft(), 350)
  },

  draftSnapshot() {
    const { title, body, marks, checked, align, style, memoStyle } = this.data
    return { content: { title, body, marks, checked, align, style, layout: memoStyle.id }, revision: this.editRevision }
  },

  flushDraft() {
    clearTimeout(this.draftTimer)
    if (!this.draftDirty || !this.draftKey || this.data.kind !== "memo") return true
    if (readStorage("lumenfolio-reset-epoch-" + this.editStorage.identity, 0) > (this.editStorage.resetEpoch ?? 0)) {
      this.clearDraft()
      return true
    }
    if (!writeStorage(this.draftKey, this.draftSnapshot())) {
      this.setData({ error: "本地草稿保存失败，请先保存到相框或释放存储空间" })
      return false
    }
    if (this.offlineSource) {
      // 空间不足后的重试也要清理原稿，但不能误删后来新建的离线稿。
      if (this.offlineSource === JSON.stringify(readStorage("lf-draft:offline")) &&
          !removeStorage("lf-draft:offline")) {
        this.setData({ error: "相框草稿已保存，原离线副本清理失败，请重试" })
        return false
      }
      this.offlineSource = null
    }
    if (this.unsavedMemo?.key === this.draftKey) this.unsavedMemo = null
    this.draftDirty = false
    return true
  },

  clearDraft() {
    this.offlineSource = null
    clearTimeout(this.draftTimer)
    if (this.unsavedMemo?.key === this.draftKey) this.unsavedMemo = null
    if (this.draftKey) removeStorage(this.draftKey)
    this.draftDirty = false
    this.draftKey = null
  },

  back() {
    if (!this.flushDraft()) return
    this.draftKey = null
    this.cancelSave()
    this.cancelWeatherTasks()
    this.playlistTicket = (this.playlistTicket || 0) + 1
    this.fontTicket = (this.fontTicket || 0) + 1
    this.setData({ playlistBusy: false, fontLoading: false, fontFallback: false })
    clearTimeout(this.paintTimer)
    this.editor = null
    this.buffer = null
    this.setData({
      kind: "",
      heading: "组件",
      error: "",
      progress: "",
      editingPlace: false,
      editingRule: null,
      locating: false,
      searchingCity: false,
      cityQuery: "",
      cityResults: [],
      selectedPlace: null,
      selectedIndex: -1,
      weatherPlaceLabel: "",
    })
    if (!(this.data.itemsReady && this.listSession === this.pageSession &&
        isFreshStorage(this.listStorage, this.pageSession?.lastStatus))) {
      this.loadItems()
    }
  },

  choose(event) {
    const kind = event.currentTarget.dataset.kind
    if (kind === "calendar" && this.pageSession && !this.data.itemsReady) {
      this.setData({ error: "请先读取相框上的日历" })
      return
    }
    const item = kind === "calendar" && this.data.itemsReady && this.data.items.find((entry) => entry.kind === kind)
    this.open(kind, item)
  },

  edit(event) {
    if (!this.pageSession || !this.data.itemsReady || this.data.busy || this.data.diskBusy) return
    const item = this.data.items.find((entry) => entry.id === event.currentTarget.dataset.id)
    if (item) this.open(item.kind, item)
  },

  open(kind, item, restored = null) {
    this.cancelSave()
    this.editorRead = null
    this.editor = null
    const status = this.pageSession?.lastStatus
    this.editStorage = restored?.volume || ((item || kind === "calendar")
      ? this.listStorage : storageSnapshot(status?.mounted === false ? null : status))
    this.editRevision = item?.revision
    this.offlineSource = null
    this.draftDirty = false
    this.draftKey = null
    const volume = this.editStorage
    if (kind === "memo") {
      const baseKey = memoDraftKey(volume, item?.id)
      const slots = !restored && !item && baseKey !== "lf-draft:offline"
        ? newDraftSlot(baseKey, this.unsavedMemo) : null
      const key = slots ? (slots.latest || baseKey) : baseKey
      const rawOffline = !restored && !item && baseKey !== "lf-draft:offline" && readStorage("lf-draft:offline")
      const offline = typeof rawOffline?.content?.body === "string" ? rawOffline : null
      const local = !restored && !offline && key && (this.unsavedMemo?.key === key ? this.unsavedMemo.draft : readStorage(key))
      const targetKey = offline && slots ? slots.free : key
      this.draftKey = restored?.key || (offline ? "lf-draft:offline" : key)
      const draft = offline || local
      if (typeof draft?.content?.body === "string" && typeof wx.showModal === "function") {
        const session = this.pageSession
        const ticket = this.fontTicket
        const draftKey = this.draftKey
        const conflict = item && (!item.revision || draft.revision !== item.revision)
        wx.showModal({
          title: offline ? "恢复离线草稿？" : "恢复本地草稿？",
          content: conflict ? "原组件已变化，恢复后将另存为新组件。" : "上次编辑的备忘录还没有保存到相框。",
          confirmText: "恢复", cancelText: "丢弃",
          success: ({ confirm, cancel }) => {
            if (this.pageHidden || ticket !== this.fontTicket || this.draftKey !== draftKey ||
                this.editStorage !== volume || session !== this.pageSession) return
            if (session && (session !== workspace.current() || this.data.diskBusy ||
                (volume?.identity && !sameVolume(volume, session)))) {
              this.setData({ error: "相框或存储已变化，请重新打开草稿" })
              return
            }
            if (cancel && !removeStorage(draftKey)) {
              this.setData({ error: "草稿未能删除，请重试" })
              return
            }
            if (cancel && this.unsavedMemo?.key === draftKey) this.unsavedMemo = null
            if (confirm && offline) {
              if (JSON.stringify(readStorage(draftKey)) !== JSON.stringify(draft) ||
                  readStorage(targetKey) || !writeStorage(targetKey, draft)) {
                this.setData({ error: "无法绑定草稿，请检查本地存储空间后重试" })
                return
              }
              if (!removeStorage(draftKey)) {
                removeStorage(targetKey)
                this.setData({ error: "离线草稿未能迁移，请重试" })
                return
              }
            }
            if (confirm || cancel) this.open(kind, item, {
              volume, key: targetKey, content: confirm && draft.content, asNew: confirm && conflict,
            })
          },
        })
        return
      }
      if (restored?.content && this.unsavedMemo?.key === this.draftKey) this.draftDirty = true
      if (restored?.asNew) {
        item = null
        this.editRevision = undefined
        this.editStorage = { ...volume, version: undefined }
      }
    }
    clearTimeout(this.paintTimer)
    const type = types.find((t) => t.kind === kind)
    const target = item && Number.isFinite(item.target) ? item.target : widget.localDay() + 30
    const date = new Date(target * 86400000).toISOString().slice(0, 10)
    this.locationTicket = (this.locationTicket || 0) + 1
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.fontTicket = (this.fontTicket || 0) + 1
    this.setData({
      previewError: "", previewReady: false, fontLoading: false, fontFallback: false,
      kind, heading: type.name, title: item ? item.title : (kind === "calendar" ? "月历" : type.name), body: item ? item.body : "",
      editing: item ? item.id : "", editingRule: item && item.rule ? item.rule : null, error: "", progress: "",
      template: Boolean(item && item.template),
      ...(kind === "memo" ? this.memoFields(widget.openMemo(item || {})) : {}),
      ...(restored?.content ? { ...this.memoFields(widget.memoDraft(restored.content)), title: restored.content.title } : {}),
      date, dateRelation: kind === "countdown" ? describeDate(date) : "",
      editingPlace: false, locating: false, searchingCity: false,
      cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1,
      weatherPlaceLabel: "",
      weatherReady: Boolean(item && item.location_configured &&
        location.isValidCoordinate(item.latitude, item.longitude)),
    }, () => {
      if (kind === "weather") this.syncPlaylist()
      else if (kind === "memo" && widget.hasSong(this.data.marks) && !isMemoSongReady()) {
        const editingId = item ? item.id : ""
        const owner = this.owner
        const ticket = this.fontTicket
        this.ensureSongFont().then(() => {
          if (this.pageHidden || this.owner !== owner || this.fontTicket !== ticket ||
              this.data.kind !== "memo" || this.data.editing !== editingId) return
          this.preview()
        })
      } else this.preview()
    })
  },

  async ensureSongFont() {
    if (isMemoSongReady()) {
      if (this.data.fontFallback) this.setData({ fontFallback: false })
      return true
    }
    const owner = this.owner
    const kind = this.data.kind
    const editing = this.data.editing
    const ticket = this.fontTicket || 0
    const active = () => !this.pageHidden && this.owner === owner && (this.fontTicket || 0) === ticket &&
      this.data.kind === kind && this.data.editing === editing
    this.setData({ fontLoading: true, progress: "正在加载宋体字库…", error: "" })
    try {
      await ensureMemoSong()
      if (active()) this.setData({ fontLoading: false, fontFallback: false, progress: "" })
      return true
    } catch {
      if (active()) {
        this.setData({
          fontLoading: false,
          fontFallback: true,
          progress: "",
          error: "宋体字库加载失败，当前以系统字体预览",
        })
      }
      return false
    }
  },

  async retrySongFont() {
    if (this.data.busy || this.data.fontLoading || this.data.kind !== "memo") return
    const owner = this.owner
    const ticket = this.fontTicket || 0
    const ok = await this.ensureSongFont()
    if (!ok || this.pageHidden || this.owner !== owner || (this.fontTicket || 0) !== ticket ||
        this.data.kind !== "memo") return
    if (this.editor && this.data.memoStyle.id !== "plan") {
      this.editor.setContents({ delta: widget.toDelta(this.model()) })
    }
    this.preview()
  },

  memoFields(draft) {
    const tasks = draft.body.split("\n").map((text, index) => ({
      text, index, done: draft.checked.includes(index),
    }))
    return { ...draft, tasks, taskFocus: -1, formats: {}, formatPanel: "" }
  },

  updateMemo(patch) {
    if (this.data.busy || this.data.kind !== "memo") return
    clearTimeout(this.paintTimer)
    this.setData({ ...patch, previewReady: false, previewError: "", error: "", progress: "" }, () => this.preview())
    this.queueDraft()
  },

  /** 编辑时按行维护完成状态，删除中间项会同步移动后面的勾选。 */
  setTasks(tasks, focus = -1) {
    const body = tasks.map(task => task.text).join("\n")
    const checked = tasks.flatMap((task, index) => task.done && task.text.trim() ? [index] : [])
    const patch = { ...this.memoFields({ body, checked }), taskFocus: focus }
    if (body !== this.data.body) Object.assign(patch, { marks: "", align: "" })
    this.updateMemo(patch)
  },

  addTask() {
    const tasks = this.data.tasks.slice()
    const blank = tasks.findIndex(task => !task.text.trim())
    if (blank >= 0) {
      this.setData({ taskFocus: -1 }, () => this.setData({ taskFocus: blank }))
      return
    }
    tasks.push({ text: "", done: false })
    this.setTasks(tasks, tasks.length - 1)
  },

  removeTask(event) {
    const index = Number(event.currentTarget.dataset.index)
    this.setTasks(this.data.tasks.filter(task => task.index !== index))
  },

  editTask(event) {
    const index = Number(event.currentTarget.dataset.index)
    const text = event.detail.value.replace(/[\r\n]+/g, " ")
    if (this.data.busy || !this.data.tasks[index]) return
    const body = this.data.tasks.map(task => task.index === index ? text : task.text).join("\n")
    const patch = { body, marks: "", align: "", previewReady: false, previewError: "", progress: "", error: "" }
    // 只更新当前行，避免重建输入框导致光标跳到末尾或键盘收起。
    patch[`tasks[${index}].text`] = text
    if (!text.trim()) {
      patch[`tasks[${index}].done`] = false
      patch.checked = this.data.checked.filter(i => i !== index)
    }
    this.setData(patch)
    this.queueDraft()
    clearTimeout(this.paintTimer)
    this.paintTimer = setTimeout(() => this.preview(), 150)
    if (text !== event.detail.value) return text
  },

  toggleTask(event) {
    const index = Number(event.currentTarget.dataset.index)
    this.setTasks(this.data.tasks.map(task => task.index === index ? { ...task, done: !task.done } : task))
  },

  editorReady() {
    const ticket = this.fontTicket
    this.createSelectorQuery().select("#memo-editor").context(async res => {
      if (this.pageHidden || ticket !== this.fontTicket || !res?.context || this.data.kind !== "memo" || this.data.memoStyle.id === "plan") return
      this.editor = res.context
      const editor = this.editor
      const model = this.model()
      editor.setContents({
        delta: widget.toDelta(model, { dark: isDarkTheme() }),
        fail: () => {
          if (this.editor === editor) this.setData({ error: "正文加载失败，请重新打开备忘录" })
        },
      })
    }).exec()
  },

  editorStatus(event) {
    const attrs = event.detail || {}
    const style = widget.editorStyle(attrs, this.data.style)
    this.setData({ formats: { ...style, align: attrs.align || "left" } })
  },

  editorInput(event) {
    if (this.pageHidden || !this.editor || this.data.memoStyle.id === "plan" || this.data.busy) return
    this.editorRead = null
    const { delta } = event.detail
    if (!delta?.ops) return
    const content = widget.readDelta(delta, this.data.style)
    const lines = content.body.split("\n")
    const checked = []
    for (const task of this.data.tasks) {
      if (!task.done) continue
      const index = lines[task.index] === task.text && !checked.includes(task.index)
        ? task.index : lines.findIndex((text, i) => text === task.text && !checked.includes(i))
      if (index >= 0) checked.push(index)
    }
    const { tasks } = this.memoFields({ ...content, checked })
    this.setData({ ...content, tasks, checked, previewReady: false, previewError: "", progress: "", error: "" })
    this.queueDraft()
    clearTimeout(this.paintTimer)
    this.paintTimer = setTimeout(() => this.preview(), 150)
  },

  toggleFormatPanel(event) {
    if (this.data.busy) return
    const panel = event.currentTarget.dataset.panel
    this.setData({ formatPanel: this.data.formatPanel === panel ? "" : panel })
  },

  async setMemoFont(event) {
    const editor = this.editor
    if (!editor || this.data.busy || this.data.fontLoading) return
    const { key, color, index } = event.currentTarget.dataset
    if (this.data.formatPanel) this.setData({ formatPanel: "" })
    if (key === "song") {
      const target = event.currentTarget.dataset.song
      const nextSong = target === undefined ? !this.data.formats.song : target === "1"
      if (nextSong && !(await this.ensureSongFont())) return
      if (editor !== this.editor || this.data.busy || this.pageHidden) return
      this.setData({ "formats.song": nextSong })
      editor.format("fontFamily", nextSong ? widget.SONG_FAMILY : "sans-serif")
    } else if (key === "size") editor.format("fontSize", Number(event.detail.value) / 2 + "px")
    else if (key === "color") {
      const ink = isDarkTheme() && Number(color) === 0 ? "#f4eee2" : widget.MEMO_COLORS[color].ink
      editor.format("color", ink)
    }
    else if (key === "align") editor.format("align", this.data.alignments[index].id)
    else editor.format(key)
    // 部分基础库仅改变选区格式时不触发 input。
    const read = this.editorRead = {}
    editor.getContents({ success: detail => {
      if (read === this.editorRead && editor === this.editor) this.editorInput({ detail })
    } })
  },

  chooseMemoStyle(event) {
    if (this.data.busy || this.data.kind !== "memo") return
    const memoStyle = widget.memoLayout(event.currentTarget.dataset.layout)
    if (memoStyle.id === this.data.memoStyle.id) return
    const style = { ...this.data.style }
    if (style.size === this.data.memoStyle.size) style.size = memoStyle.size
    if (memoStyle.id === "plan") this.editor = null
    const patch = { memoStyle, style, formats: {}, taskFocus: -1, formatPanel: "" }
    if (memoStyle.id === "grid" && this.data.title.trim() && this.data.title.trim() !== "备忘录") {
      const draft = widget.openMemo({ ...this.model(), layout: "grid", style })
      if (draft.body !== this.data.body) {
        Object.assign(patch, this.memoFields(draft), { title: "备忘录" })
        this.editorRead = null
        if (this.editor) this.editor.setContents({ delta: widget.toDelta({ ...draft, layout: "grid" }, { dark: isDarkTheme() }) })
      }
    }
    this.updateMemo(patch)
  },

  change(event) {
    const { key } = event.currentTarget.dataset
    const next = { [key]: event.detail.value, previewReady: false, previewError: "", progress: "", error: "" }
    if (key === "date" && this.data.kind === "countdown") {
      next.dateRelation = describeDate(event.detail.value)
    }
    this.setData(next)
    this.queueDraft()
    clearTimeout(this.paintTimer)
    this.paintTimer = setTimeout(() => this.preview(), 150)
  },

  model() {
    const { kind, title, body, date, weatherReady, playlist } = this.data
    const weather = playlist && playlist.weather
    if (kind === "weather" && !(weatherReady && weather && weather.location_configured &&
      location.isValidCoordinate(weather.latitude, weather.longitude))) {
      throw new Error("尚未确认天气位置")
    }
    const target = Math.floor(Date.parse(`${date}T00:00:00Z`) / 86400000)
    const safeTitle = kind === "calendar" ? (title.trim() || "月历") : title.trim()
    if (kind === "memo") {
      const layout = this.data.memoStyle.id
      const memo = { kind, title: safeTitle, body, target: 0, layout, checked: this.data.checked }
      if (layout === "plan") return memo
      if (layout === "grid") {
        memo.title = widget.gridTitle(body)
        memo.flow = true
      }
      return { ...memo, style: this.data.style, marks: this.data.marks, align: this.data.align }
    }
    return kind === "weather"
      ? { kind, title: safeTitle, body, target: 0, latitude: weather.latitude, longitude: weather.longitude }
      : { kind, title: safeTitle, body, target: kind === "countdown" ? target : 0 }
  },

  /** 先在离屏画布验证排版，输入超限时保留上次有效预览。 */
  preview() {
    const kind = this.data.kind
    this.createSelectorQuery().select("#sheet").fields({ node: true }).exec((result) => {
      const canvas = result[0] && result[0].node
      if (!canvas || this.data.kind !== kind || this.pageHidden) return
      try {
        const model = this.model()
        if (!this.buffer) this.buffer = wx.createOffscreenCanvas({ type: "2d", width: 1200, height: 1600 })
        const ctx = this.buffer.getContext("2d")
        widget.paint(ctx, model, undefined, true)
        canvas.width = 1200
        canvas.height = 1600
        canvas.getContext("2d").drawImage(this.buffer, 0, 0)
        this.setData({ previewReady: true, previewError: "" })
      } catch (error) {
        this.setData({ previewReady: false, previewError: error.message || "请检查组件内容" })
      }
    })
  },

  enlarge() {
    const show = (url) => wx.previewImage({ urls: [url], fail: () => wx.showToast({ title: "暂时无法放大预览", icon: "none" }) })
    if (this.data.kind === "weather") {
      if (this.data.weatherPreview) show(this.data.weatherPreview)
      return
    }
    if (!this.data.previewReady) return
    const owner = this.owner
    const ticket = this.fontTicket
    const active = () => ticket === this.fontTicket && owner === this.owner && !this.pageHidden
    let model
    try {
      model = this.model()
    } catch (error) {
      this.setData({ previewReady: false, previewError: error.message || "请检查组件内容" })
      return
    }
    this.createSelectorQuery().select("#sheet").fields({ node: true }).exec(([result]) => {
      if (!result || !result.node || !active()) return
      const grid = this.data.kind === "memo" && this.data.memoStyle.id === "grid"
      if (grid) widget.paint(result.node.getContext("2d"), model, undefined, !model.body.trim())
      wx.canvasToTempFilePath({
        complete: () => {
          if (grid && active()) this.preview()
        },
        canvas: result.node, destWidth: 1200, destHeight: 1600,
        success: ({ tempFilePath }) => {
          if (active()) show(tempFilePath)
        },
        fail: () => active() && wx.showToast({ title: "预览生成失败，请重试", icon: "none" }),
      })
    })
  },

  async save() {
    const session = this.pageSession
    if (!session || session !== workspace.current() || !this.data.previewReady ||
        this.data.busy || this.data.diskBusy || this.data.cardMissing || this.data.liveBusy || this.data.playlistBusy) return
    let model
    try {
      model = this.model()
    } catch (error) {
      this.setData({ previewReady: false, previewError: error.message || "请检查组件内容", error: userMessage(error, "请检查组件内容") })
      return
    }
    if (model.kind === "memo" && model.layout === "grid" && !model.body.trim()) {
      this.setData({ error: "请填写备忘内容" })
      return
    }
    if (session !== workspace.current() || session !== this.pageSession || this.pageHidden) return
    const previousEditing = this.data.editing
    const id = previousEditing || (model.kind === "calendar" ? "LF-calendar.bin" : `LF-${model.kind}-${Date.now()}.bin`)
    this.buffer = null
    const signal = this.saveSignal = { aborted: false }
    const ticket = this.fontTicket
    const active = () => !signal.aborted && this.saveSignal === signal && this.fontTicket === ticket &&
      !this.pageHidden && session === this.pageSession && session === workspace.current()
    this.setData({ busy: true, progress: "正在检查组件…", uploadPercent: 0, error: "" })
    try {
      if (model.kind === "memo" && widget.hasSong(model.marks) && !(await this.ensureSongFont())) return
      if (!active()) return
      signal.guard = await checkWidgetTarget(session, this.editStorage, id, this.editRevision, !!previousEditing)
      if (!active()) return
      this.setData({ progress: "正在生成六色画面…" })
      await new Promise((resolve) => wx.nextTick(resolve))
      if (!active()) return
      const frame = widget.encode(model, widget.localDay())
      const track = createUploadProgress("正在上传")
      this.setData({ progress: "正在上传 0% · 正在估算剩余时间", uploadPercent: 5 })
      let accepted = false
      const saved = receipt => {
        if (!active()) return
        accepted = true
        this.editRevision = receipt?.revision
        this.editStorage = { ...this.editStorage, version: receipt?.gallery_version }
        this.setData({ editing: id })
        if (this.draftKey) {
          this.clearDraft()
          this.draftKey = memoDraftKey(this.editStorage, id)
        }
        this.invalidateList(session, id)
      }
      signal.accepted = saved
      const result = await session.saveWidget(frame, id, (sent, total) => {
        if (!active()) return
        const step = track(sent, total, "等待相框上屏")
        this.setData({
          uploadPercent: 5 + Math.floor(step.fraction * 95),
          progress: sent >= total ? "正在等待相框上屏…" : step.text,
        })
      }, signal)
      if (!active()) {
        this.invalidateList(session, id)
        return
      }
      if (!accepted) saved(result)
      const registered = !result || result.registered !== false
      const enabled = result && typeof result.enabled === "boolean"
        ? result.enabled
        : (this.data.editingRule ? this.data.editingRule.enabled : true)
      const minutes = result && Number.isFinite(Number(result.minutes))
        ? Number(result.minutes)
        : (this.data.editingRule ? this.data.editingRule.minutes : 0)
      const rule = registered
        ? { id, enabled, minutes, label: durationLabel(minutes) }
        : null
      if (result && result.queued === false) {
        this.setData({
          editing: id,
          editingRule: rule,
          progress: registered
            ? (enabled ? "组件已保存，未安排上屏。" : "组件已保存，轮播已关闭。")
            : "组件已保存，但尚未登记轮播。",
        })
        return
      }
      this.setData({
        editing: id,
        editingRule: rule || this.data.editingRule || { id, enabled: true, minutes: 0, label: durationLabel(0) },
        uploadPercent: 100,
        progress: result?.displayUnconfirmed
          ? "组件已保存，请到图库核对显示结果。"
          : "已更新相框，可在图库调整顺序与停留时间。",
      })
    } catch (error) {
      const persisted = Boolean(error && error.saved === true)
      if (persisted) this.invalidateList(session, id)
      if (!active()) return
      if (persisted && error.revision) {
        this.editRevision = error.revision
        if (this.draftKey) {
          const previousKey = this.draftKey
          this.draftKey = memoDraftKey(this.editStorage, id)
          this.draftDirty = true
          this.flushDraft()
          if (!this.draftDirty && previousKey !== this.draftKey) removeStorage(previousKey)
        }
      }
      this.setData({
        editing: persisted ? id : previousEditing,
        uploadPercent: -1,
        error: userMessage(error, "保存组件失败，请检查相框连接后重试。"),
        progress: persisted && error.registered === false
          ? (error.revision ? "组件已保存，轮播登记失败，请再次保存。" : "请返回组件列表重新打开已保存的组件。")
          : "",
      })
    } finally {
      if (this.saveSignal === signal) {
        this.saveSignal = null
        this.setData({ busy: false })
      }
    }
  },

  detectLocation() {
    const session = this.pageSession
    if (!session || session !== workspace.current() || this.data.kind !== "weather" ||
        !this.data.playlist || this.data.playlistBusy || this.data.busy ||
        this.data.locating || this.data.searchingCity) {
      return Promise.resolve()
    }
    const ticket = this.locationTicket = (this.locationTicket || 0) + 1
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.setData({
      weatherError: "", locating: true,
      cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1, searchingCity: false,
    })
    const playlist = this.playlistTicket
    const current = () => !this.pageHidden && session === this.pageSession && workspace.current() === session &&
      ticket === this.locationTicket && playlist === this.playlistTicket
    return location.requestLocationOnce()
      .then(async (result) => {
        if (!current()) return null
        const place = await session.lookupWeatherPlace(result.latitude, result.longitude)
        if (!current()) return null
        const placeText = location.placeLabel(place)
        if (!placeText) throw new Error("未获取到中文城市名")
        const candidate = {
          ...place,
          latitude: result.latitude,
          longitude: result.longitude,
          label: placeText,
        }
        this.setData({ locating: false })
        return candidate
      })
      .then((candidate) => {
        if (!candidate || !current()) return
        const { label } = candidate
        return new Promise((resolve) => {
          wx.showModal({
            title: "确认天气位置",
            content: `在相框上显示「${label}」的天气吗？`,
            confirmText: "保存位置",
            cancelText: "重新选择",
            success: ({ confirm }) => {
              if (!current()) {
                resolve()
                return
              }
              if (!confirm) {
                this.citySearchTicket = (this.citySearchTicket || 0) + 1
                this.setData({
                  editingPlace: true,
                  cityQuery: candidate.city || "",
                  cityResults: [],
                  selectedPlace: null,
                  selectedIndex: -1,
                  searchingCity: false,
                  weatherError: "",
                })
                resolve()
                return
              }
              try {
                const change = this.buildPlaceChange(candidate)
                this.updateWeather(change).then(resolve, resolve)
              } catch (error) {
                this.setData({ weatherError: userMessage(error, "城市标签生成失败，请重新选择城市。") })
                resolve()
              }
            },
            fail: () => {
              if (current()) this.setData({ weatherError: "位置确认未完成，请重新获取或手动选城。" })
              resolve()
            },
          })
        })
      })
      .catch((error) => {
        if (!current()) return
        this.citySearchTicket = (this.citySearchTicket || 0) + 1
        this.setData({
          editingPlace: true,
          cityQuery: "",
          cityResults: [],
          selectedPlace: null,
          selectedIndex: -1,
          searchingCity: false,
          weatherError: userMessage(
            error,
            "未能获取当前位置，请允许定位后重试；也可以直接输入城市名称。",
          ),
        })
      })
      .finally(() => {
        if (ticket === this.locationTicket && session === this.pageSession) this.setData({ locating: false })
      })
  },

  retryWeather() {
    if (!this.data.playlistBusy && !this.data.diskBusy) this.syncPlaylist()
  },

  syncPlaylist(rule) {
    return syncPlaylist(this, workspace, rule)
  },

  applyPlaylist(playlist, session, rule) {
    if (rule) this.invalidateList(session)
    const weatherReady = Boolean(playlist.weather && playlist.weather.location_configured &&
      location.isValidCoordinate(playlist.weather.latitude, playlist.weather.longitude))
    const weatherVisible = Boolean(weatherReady && playlist.weather.configured && playlist.weather.enabled)
    const weatherPlaceLabel = playlist.weather ? location.placeLabel(playlist.weather) : ""
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.setData({
      playlist, duration: durationLabel(playlist.minutes),
      weatherLabel: playlist.weather ? durationLabel(playlist.weather.minutes) : "",
      editingPlace: false, searchingCity: false,
      cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1,
      weatherPlaceLabel,
      weatherReady,
      weatherVisible,
    })
    if (weatherReady && !weatherPlaceLabel) this.backfillWeatherCity()
    if (playlist.weather?.busy) return this.watchWeather(session)
    this.setData({ weatherBusy: false })
    const cached = this.data.weatherPreview && !rule && isFreshStorage(this.weatherPreviewStorage, session.lastStatus)
    if (weatherVisible && !cached) this.loadWeatherPreview(session)
  },

  updateWeather(change) {
    if (this.data.playlistBusy || this.data.diskBusy || this.data.cardMissing || this.data.busy ||
        this.data.locating || this.data.searchingCity || !this.data.playlist || !this.data.playlist.weather ||
        this.pageSession !== workspace.current()) {
      return Promise.resolve()
    }
    const { enabled, hours, minutes } = this.data.playlist.weather
    this.setData({ weatherError: "" })
    return this.syncPlaylist({ id: "@weather", enabled, hours, minutes, ...change })
  },

  buildPlaceChange(place) {
    if (!place || !location.isValidCoordinate(place.latitude, place.longitude)) {
      throw new Error("请先查询并选择一个城市。")
    }
    const displayLabel = cityLabels.cityDisplayName(place)
    const cityName = String(place.city || place.name || "").trim()
    if (!displayLabel || !cityName) throw new Error("未获取到中文城市名")
    const bitmap = cityLabels.renderCityLabel(displayLabel)
    return {
      latitude: location.roundCoordinate(place.latitude),
      longitude: location.roundCoordinate(place.longitude),
      province: String(place.province || "").trim(),
      city: cityName,
      name: String(place.name || "").trim(),
      city_bitmap: bitmap.hex,
    }
  },

  backfillWeatherCity() {
    const session = this.pageSession
    const weather = this.data.playlist && this.data.playlist.weather
    if (!session || session !== workspace.current() || session !== this.pageSession ||
        this.data.kind !== "weather" || this.data.editingPlace || !weather ||
        !weather.location_configured || weather.city ||
        !location.isValidCoordinate(weather.latitude, weather.longitude)) {
      return Promise.resolve()
    }
    const latitude = location.roundCoordinate(weather.latitude)
    const longitude = location.roundCoordinate(weather.longitude)
    // 老配置已保存坐标，只在页面补充附近地名，避免自动改写设备。
    const ticket = this.locationTicket
    return session.lookupWeatherPlace(latitude, longitude)
      .then(place => {
        if (session !== this.pageSession || session !== workspace.current() ||
            ticket !== this.locationTicket || this.data.kind !== "weather" ||
            this.data.editingPlace || this.data.playlist?.weather !== weather) return
        const label = location.placeLabel(place)
        if (label) this.setData({ weatherPlaceLabel: label + "附近" })
      })
      .catch(() => {}) // 旧坐标仍可使用，离线索引未覆盖时允许手动选城。
  },

  toggleWeather(event) {
    this.updateWeather({ enabled: event.detail.value })
  },

  chooseWeatherDuration() {
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.playlistBusy || this.data.busy) {
      wx.showToast({ title: "正在同步天气设置，请稍候", icon: "none" })
      return
    }
    const ticket = this.playlistTicket
    chooseDuration(false, minutes => this.updateWeather({ minutes }),
      () => !this.pageHidden && ticket === this.playlistTicket && this.pageSession === workspace.current())
  },

  chooseHours() {
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.playlistBusy || this.data.busy) {
      wx.showToast({ title: "正在同步天气设置，请稍候", icon: "none" })
      return
    }
    const ticket = this.playlistTicket
    const choices = [6, 12, 24]
    wx.showActionSheet({
      itemList: choices.map((hours) => `${hours} 小时`),
      success: ({ tapIndex }) => {
        if (!this.pageHidden && ticket === this.playlistTicket && this.pageSession === workspace.current() &&
            choices[tapIndex]) this.updateWeather({ hours: choices[tapIndex] })
      },
    })
  },

  chooseWidgetDuration() {
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.playlistBusy || this.data.busy) {
      wx.showToast({ title: "正在同步轮播设置，请稍候", icon: "none" })
      return
    }
    if (!this.data.editingRule) {
      wx.showToast({ title: "请先保存组件", icon: "none" })
      return
    }
    const session = this.pageSession
    const id = this.data.editing
    const ticket = this.playlistTicket
    const editor = this.fontTicket
    chooseDuration(false, minutes => this.updateWidgetRule({ minutes }),
      () => !this.pageHidden && ticket === this.playlistTicket && editor === this.fontTicket &&
        session === this.pageSession && session === workspace.current() && this.data.editing === id)
  },

  editPlace() {
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    if (this.data.playlistBusy || this.data.busy) {
      wx.showToast({ title: "正在同步天气设置，请稍候", icon: "none" })
      return
    }
    this.locationTicket = (this.locationTicket || 0) + 1
    if (this.data.editingPlace) {
      this.citySearchTicket = (this.citySearchTicket || 0) + 1
      this.setData({
        editingPlace: false, cityQuery: "", cityResults: [], selectedPlace: null, selectedIndex: -1,
        locating: false, searchingCity: false, weatherError: "",
      })
      return
    }
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.setData({
      editingPlace: true,
      cityQuery: "",
      cityResults: [],
      selectedPlace: null,
      selectedIndex: -1,
      searchingCity: false,
      weatherError: "",
    })
  },

  changeCityQuery(event) {
    this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.setData({
      cityQuery: event.detail.value,
      cityResults: [],
      selectedPlace: null,
      selectedIndex: -1,
      searchingCity: false,
      weatherError: "",
    })
  },

  searchCity() {
    const session = this.pageSession
    const query = String(this.data.cityQuery || "").trim()
    if (!session || session !== workspace.current() || this.data.busy || this.data.playlistBusy ||
        this.data.searchingCity || this.data.locating) return Promise.resolve()
    if (!query) {
      this.setData({
        weatherError: "请输入城市名称。",
        cityResults: [], selectedPlace: null, selectedIndex: -1,
      })
      return Promise.resolve()
    }
    const ticket = this.citySearchTicket = (this.citySearchTicket || 0) + 1
    this.setData({
      searchingCity: true, weatherError: "", cityResults: [],
      selectedPlace: null, selectedIndex: -1,
    })
    return session.searchWeatherCity(query)
      .then((places) => {
        if (session !== this.pageSession || workspace.current() !== session || ticket !== this.citySearchTicket) return
        const results = (places || []).map((place, index) => ({
          ...place,
          label: location.placeLabel(place),
          key: `${place.city}|${place.name}|${place.latitude}|${place.longitude}|${index}`,
        })).filter((place) => place.label)
        this.setData({
          cityResults: results,
          weatherError: results.length ? "" : `未查到“${query}”匹配的城市，请尝试输入完整城市名。`,
        })
      })
      .catch((error) => {
        if (session !== this.pageSession || workspace.current() !== session || ticket !== this.citySearchTicket) return
        this.setData({
          cityResults: [], selectedPlace: null, selectedIndex: -1,
          weatherError: userMessage(error, "城市查询失败，请检查网络后重试。"),
        })
      })
      .finally(() => {
        if (session === this.pageSession && workspace.current() === session && ticket === this.citySearchTicket) {
          this.setData({ searchingCity: false })
        }
      })
  },

  chooseCity(event) {
    const index = Number(event.currentTarget.dataset.index)
    const place = this.data.cityResults[index]
    if (!place || !location.isValidCoordinate(place.latitude, place.longitude)) return
    this.setData({
      selectedIndex: index,
      selectedPlace: place,
      weatherError: "",
    })
  },

  savePlace() {
    const session = this.pageSession
    const place = this.data.selectedPlace
    if (!session || session !== workspace.current() || this.data.playlistBusy || this.data.diskBusy ||
        this.data.cardMissing || this.data.busy || this.data.locating || this.data.searchingCity) {
      return Promise.resolve()
    }
    if (!place || !location.isValidCoordinate(place.latitude, place.longitude)) {
      this.setData({ weatherError: "请先查询并选择一个城市。" })
      return Promise.resolve()
    }
    try {
      return this.updateWeather(this.buildPlaceChange(place))
    } catch (error) {
      this.setData({ weatherError: userMessage(error, "城市标签生成失败，请重新选择城市。") })
      return Promise.resolve()
    }
  },

  async refreshWeather() {
    const session = workspace.current()
    if (!session || session !== this.pageSession || this.data.weatherBusy || this.data.cardMissing || this.data.liveBusy ||
        this.data.busy || this.data.editingPlace ||
        this.data.playlistBusy || this.data.diskBusy) return
    if (!this.data.weatherReady) {
      this.setData({ weatherError: "请先确认天气位置。" })
      return
    }
    const ticket = this.weatherTicket = (this.weatherTicket || 0) + 1
    this.setData({ weatherBusy: true, weatherError: "", "playlist.weather.status": "正在安排更新…" })
    try {
      await session.refreshWeather()
      if (ticket === this.weatherTicket && this.pageSession === session) this.watchWeather(session)
    } catch (error) {
      if (ticket === this.weatherTicket && this.pageSession === session) {
        this.setData({
          weatherBusy: false,
          weatherError: userMessage(error, "更新天气请求失败，请检查相框连接。"),
          "playlist.weather.status": "更新请求失败",
        })
      }
    }
  },

  watchWeather(session) {
    const ticket = this.weatherTicket
    clearTimeout(this.weatherTimer)
    this.setData({ weatherBusy: true })
    this.weatherTimer = setTimeout(async () => {
      if (ticket !== this.weatherTicket || this.pageSession !== session || workspace.current() !== session) return
      try {
        const { weather } = await session.playlist()
        if (ticket !== this.weatherTicket || this.pageSession !== session || workspace.current() !== session) return
        this.setData({ "playlist.weather.status": weather.status, weatherBusy: Boolean(weather.busy) })
        if (weather.busy) this.watchWeather(session)
        else this.loadWeatherPreview(session)
      } catch (error) {
        if (ticket === this.weatherTicket && this.pageSession === session) {
          this.setData({
            weatherBusy: false,
            weatherError: userMessage(error, "读取天气更新状态失败，请检查相框连接。"),
          })
        }
      }
    }, 2500)
  },

  async loadWeatherPreview(session = workspace.current()) {
    if (!session || this.data.kind !== "weather") return
    if (this.weatherPreviewSignal) {
      this.weatherPreviewSignal.aborted = true
      this.weatherPreviewSignal.cancel?.()
    }
    const signal = this.weatherPreviewSignal = { aborted: false }
    const ticket = this.weatherPreviewTicket = (this.weatherPreviewTicket || 0) + 1
    const snap = storageSnapshot(session.lastStatus)
    this.setData({ weatherPreviewLoading: true, weatherPreviewError: "" })
    try {
      const thumb = await fetchThumbnailWithRetry(session, {
        source: "sd",
        id: "weather.bin",
        scale: 2,
        format: "lth2",
        signal,
        isCurrent: () => !signal.aborted && this.weatherPreviewTicket === ticket && this.pageSession === session,
      })
      if (!thumb || signal.aborted || this.weatherPreviewTicket !== ticket || this.pageSession !== session) return
      const bmp = bmpFromThumb(thumb.data, thumb.width, thumb.height)
      // 先释放旧天气预览再写新图，避免刷新瞬间双份 481 KB BMP 叠加占用空间。
      const { unlinkSyncOrAsync } = require("../../frame/thumb")
      const previous = this.weatherThumbPath
      if (previous) {
        this.weatherThumbPath = ""
        this.setData({ weatherPreview: "" })
        await unlinkSyncOrAsync(previous)
      }
      const path = await writeThumbnail(bmp, { kind: "weather", autoReclaim: true })
      if (signal.aborted || this.weatherPreviewTicket !== ticket || this.pageSession !== session) {
        removeFile(path)
        return
      }
      this.weatherThumbPath = path
      this.weatherPreviewStorage = snap
      this.setData({ weatherPreview: path, weatherPreviewLoading: false, weatherPreviewError: "" })
    } catch (error) {
      if (!signal.aborted && this.weatherPreviewTicket === ticket && this.pageSession === session) {
        this.setData({
          weatherPreviewLoading: false,
          weatherPreviewError: userMessage(error, "暂时无法读取天气预览。"),
        })
      }
    } finally {
      if (this.weatherPreviewSignal === signal) {
        this.weatherPreviewSignal = null
        if (this.data.weatherPreviewLoading) this.setData({ weatherPreviewLoading: false })
      }
    }
  },

  async updateWidgetRule(change) {
    const session = workspace.current()
    const rule = this.data.editingRule
    if (!session || !rule || this.data.busy || this.data.playlistBusy || this.data.diskBusy || this.data.cardMissing) return
    const ticket = this.playlistTicket = (this.playlistTicket || 0) + 1
    const next = { ...rule, ...change }
    this.setData({ playlistBusy: true, error: "" })
    try {
      const guard = await checkWidgetTarget(session, this.editStorage, next.id, this.editRevision, true)
      if (session !== workspace.current() || ticket !== this.playlistTicket) return
      const frameGuard = typeof guard === "string" ? guard.split("/").slice(0, 3).join("/") : ""
      await session.playlist({ id: next.id, enabled: next.enabled, minutes: next.minutes }, frameGuard)
      this.invalidateList(session)
      if (session === workspace.current() && ticket === this.playlistTicket) {
        this.setData({ editingRule: { ...next, label: durationLabel(next.minutes) } })
      }
    } catch (error) {
      if (session === workspace.current() && ticket === this.playlistTicket) {
        this.setData({
          error: userMessage(error, "更新轮播设置失败，请稍后重试。"),
          editingRule: rule,
        })
      }
    } finally {
      if (session === workspace.current() && ticket === this.playlistTicket) this.setData({ playlistBusy: false })
    }
  },

  async toggleWidgetRule(event) {
    return this.updateWidgetRule({ enabled: Boolean(event.detail.value) })
  },

  closeWidget() {
    const session = workspace.current()
    const id = this.data.editing
    const ticket = this.fontTicket
    const volume = this.editStorage
    if (!id || this.data.busy || this.data.playlistBusy || this.data.diskBusy || this.data.cardMissing || this.data.liveBusy) return
    let label = this.data.title || this.data.heading
    try {
      label = this.model().title || label
    } catch {}
    wx.showModal({
      title: "移除组件",
      content: `从相框移除「${label}」？已保存的内容将被删除。`,
      confirmText: "确认移除",
      success: (res) => {
        if (!res.confirm || this.pageHidden || ticket !== this.fontTicket || session !== workspace.current() ||
            id !== this.data.editing || this.editStorage !== volume) return
        if (volume?.identity && !sameVolume(volume, session)) return
        this.confirmCloseWidget(id)
      },
    })
  },

  async confirmCloseWidget(id) {
    const session = workspace.current()
    if (!session || this.data.busy || this.data.playlistBusy || this.data.diskBusy || this.data.cardMissing || this.data.liveBusy) return
    const req = this.closeReq = {}
    this.setData({ busy: true, error: "", progress: "" })
    try {
      const ticket = this.fontTicket
      const guard = await checkWidgetTarget(session, this.editStorage, id, this.editRevision, true)
      if (this.closeReq !== req || this.pageHidden || ticket !== this.fontTicket ||
          session !== this.pageSession || id !== this.data.editing) return
      if (typeof session.removeWidget === "function") {
        try {
          await session.removeWidget(id, guard)
        } catch (error) {
          if (error.status !== 404 || guard) throw error
          await session.remove("sd", id)
        }
      } else {
        await session.remove("sd", id)
      }
      this.invalidateList(session, id)
      if (this.closeReq !== req || session !== workspace.current() || ticket !== this.fontTicket ||
          id !== this.data.editing) return
      this.clearDraft()
      wx.showToast({ title: "已从相框移除", icon: "none" })
      this.back()
    } catch (error) {
      if (this.closeReq === req && session === workspace.current()) {
        this.setData({ error: userMessage(error, "移除组件失败，请检查相框连接。") })
      }
    } finally {
      if (this.closeReq === req) {
        this.closeReq = null
        if (session === this.owner) this.setData({ busy: false })
      }
    }
  },

})
