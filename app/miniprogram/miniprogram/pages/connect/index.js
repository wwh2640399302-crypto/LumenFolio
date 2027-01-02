const live = require("../../frame/live")
const { updateInfo } = require("../../frame/firmware")
const { FrameSession, rememberAddress, rememberedAddress } = require("../../frame/session")
const { watchFrames } = require("../../frame/link")
const workspace = require("../../frame/workspace")
const wifiApi = require("../../frame/wifi")
const { wifiSummary, wifiBrief } = wifiApi
const { userMessage } = require("../../frame/errors")
const connector = require("../../frame/connector")
const { withTimeout } = require("../../frame/async")
const { readStorage, writeStorage, removeStorage } = require("../../frame/storage")
const { subscribeSession, unsubscribePage } = require("../../frame/page-session")
const { bumpWifiToken, submitWifiForm } = require("../../frame/wifi-form")
const memoFont = require("../../frame/memo-font")

/** 连续建连失败达到该次数后停止自动重连，等待用户主动重试。 */
const CONNECT_FAILURE_LIMIT = 3
let launchGuideShown = false
const hasGlobalConnector = () => typeof workspace.attachConnector === "function"
const COVER_COLORS = [
  { name: "薄荷绿", tone: "tone-mint" },
  { name: "晴空蓝", tone: "tone-blue" },
  { name: "日光黄", tone: "tone-yellow" },
  { name: "珊瑚粉", tone: "tone-coral" },
  { name: "杏子橙", tone: "tone-apricot" },
  { name: "纸白", tone: "tone-paper" },
]
const COVER_PATTERNS = [
  { name: "流沙", tone: "print-stripe" },
  { name: "纸屑", tone: "print-dots" },
  { name: "青岚", tone: "print-ridge" },
  { name: "织格", tone: "print-quilt" },
  { name: "晚霞", tone: "print-dusk" },
  { name: "涟漪", tone: "print-vinyl" },
]
const COVER_OPTIONS = [...COVER_COLORS, ...COVER_PATTERNS]
const GUIDE_LIGHTS = [
  { id: "white-slow", lamp: "white", short: "白色慢闪", title: "白色慢闪 · 等待配对", desc: "灯暗时先按重刷键亮电量灯，5 秒内再长按 2 秒配对（60 秒可发现）；充电等灯已亮时直接长按 2 秒，连上蓝牙/Wi-Fi 轻亮一次。" },
  { id: "white-double", lamp: "white", short: "白色双闪", title: "白色双闪 · 连接被占用", desc: "已连着其他手机时再按重刷键触发，先断开原手机蓝牙即可换机。" },
  { id: "yellow", lamp: "yellow", short: "黄色慢闪", title: "黄色慢闪 · 刷屏中", desc: "刷新电子纸（约 35 秒），结束或重挂 TF 卡成功时绿灯闪一次；刷屏中再按键或无图时黄灯短闪。" },
  { id: "blue", lamp: "blue", short: "蓝色快闪", title: "蓝色快闪 · 蓝牙传输", desc: "正在通过蓝牙收发照片、缩略图或升级固件，请保持手机靠近。" },
  { id: "cyan", lamp: "cyan", short: "青色快闪", title: "青色快闪 · Wi-Fi 传输", desc: "正在通过局域网收发照片、缩略图、更新天气或升级固件，速度更快。" },
  { id: "violet", lamp: "violet", short: "紫色常亮", title: "紫色常亮 · 移动磁盘", desc: "连接电脑作 U 盘使用，读写 SD 卡时紫灯会快闪，安全弹出后恢复。" },
  { id: "battery", lamp: "battery", short: "电量色常亮", title: "电量色常亮 · 充电与电量", desc: "充电红→黄→绿常亮；充满后绿灯常亮间歇暗一下（拔线清除）。灯暗首按亮 5 秒，已亮灯可直接操作。" },
  { id: "red", lamp: "red", short: "红色快闪", title: "红色快闪 · 异常与超时", desc: "面板、读图或拔卡等报错快闪 10 次；联网/天气超时、配对窗开启失败或低电唤醒轻闪一次。" },
]

function targetLabel(value) {
  const trimmed = String(value || "").trim()
  if (!trimmed) return ""
  return trimmed.includes(":") ? trimmed : `${trimmed}:8080`
}

Page({
  data: {
    step: "",
    guideTab: "keys",
    guideTabs: [
      { id: "keys", title: "机身按键" },
      { id: "lights", title: "指示灯" },
      { id: "photos", title: "传照片" },
    ],
    guideLights: GUIDE_LIGHTS,
    activeLight: GUIDE_LIGHTS[0].id,
    activeLightInfo: GUIDE_LIGHTS[0],
    afterReset: false,
    firstGuide: false,
    welcomeBanner: "",
    hasHistory: false,
    address: "",
    targetLabel: "",
    busy: false,
    devices: [],
    message: "",
    error: "",
    connected: false,
    currentLabel: "",
    coverTone: "tone-mint",
    coverGroups: [
      { title: "纯色", choices: COVER_COLORS },
      { title: "纹理", choices: COVER_PATTERNS },
    ],
    draftTone: "",
    deviceSuffix: "",
    currentKind: "",
    wifi: null,
    wifiSummary: "",
    wifiBrief: "",
    wifiLoading: false,
    wifiBusy: false,
    wifiSsid: "",
    showPassword: false,
    wifiPassword: "",
    wifiError: "",
    wifiMessage: "",
    homeWifiMessage: "",
    keyboardBottom: 0,
  },

  onFrameStatus(session, status) {
    const update = updateInfo(status)
    const savedFrame = readStorage("lastFrame", null)
    const identity = session?.identity || savedFrame?.identity || ""
    if (identity !== this.coverIdentity) {
      this.coverIdentity = identity
      const saved = identity ? readStorage("lf-cover-tone-" + identity, "") : ""
      const color = COVER_OPTIONS.find(item => item.tone === saved) || COVER_COLORS[0]
      // 设备身份变更时无条件退出配色弹窗，避免被 busy/wifiBusy 锁住停留在旧设备弹窗上。
      const exitAppearance = this.data.step === "appearance" ? { step: "", draftTone: "", draftPatterned: false } : {}
      this.setData({
        ...exitAppearance,
        coverTone: color.tone,
        patterned: COVER_PATTERNS.includes(color),
        deviceSuffix: identity.slice(-5).replace(/:/g, "").toUpperCase(),
      })
    }
    this.setData({ firmwareHint: update.available ? update.label : "" })
  },

  chooseCoverTone() {
    if (!this.coverIdentity || this.data.busy || this.data.wifiBusy) return
    this.appearanceFor = this.coverIdentity
    this.setData({ step: "appearance", draftTone: this.data.coverTone, draftPatterned: !!this.data.patterned })
  },

  previewTone(event) {
    const tone = event.currentTarget.dataset.tone
    if (COVER_OPTIONS.some(item => item.tone === tone)) this.setData({ draftTone: tone, draftPatterned: COVER_PATTERNS.some(item => item.tone === tone) })
  },

  applyTone() {
    const identity = this.appearanceFor
    if (!identity || identity !== this.coverIdentity || this.data.step !== "appearance") return
    try {
      wx.setStorageSync("lf-cover-tone-" + identity, this.data.draftTone)
      this.setData({ coverTone: this.data.draftTone, patterned: this.data.draftPatterned, step: "" })
    } catch {
      wx.showToast({ title: "配色保存失败，请检查本机存储", icon: "none" })
    }
  },

  openGuide() {
    if (this.data.busy || this.data.wifiBusy) return
    this.stopWatch()
    this.setData({
      step: "guide",
      guideTab: "keys",
      activeLight: GUIDE_LIGHTS[0].id,
      activeLightInfo: GUIDE_LIGHTS[0],
      keyboardBottom: 0,
      afterReset: false,
      firstGuide: false,
    })
  },

  guideSection(event) {
    this.setData({ guideTab: event.currentTarget.dataset.id })
  },

  selectGuideLight(event) {
    const id = event.currentTarget.dataset.id
    const info = GUIDE_LIGHTS.find((item) => item.id === id)
    if (info) this.setData({ activeLight: info.id, activeLightInfo: info })
  },

  dismissWelcome() {
    if (this.data.welcomeBanner) this.setData({ welcomeBanner: "" })
  },

  greetFirstConnection(isFirst) {
    if (!isFirst || readStorage("lf-welcomed", false)) return
    writeStorage("lf-welcomed", true)
    this.setData({ welcomeBanner: "初次见面，欢迎把喜欢的光影放进相框。" })
    if (typeof wx !== "undefined" && typeof wx.showToast === "function") {
      wx.showToast({ title: "初次见面，相框已就绪", icon: "none", duration: 2400 })
    }
  },

  openFirmware() {
    const session = workspace.current()
    if (!session) return
    session.openFirmware = true
    wx.switchTab({ url: "/pages/firmware/index" })
  },

  onLoad() {
    const saved = readStorage("lastFrame", {}) || {}
    const address = rememberedAddress(saved.identity)
    this.setData({ address, targetLabel: targetLabel(address) })
  },

  onShow() {
    live.observe(this, workspace, true)
    this.hidden = false
    this.manualDisconnect = false
    if (this.unsubSong) this.unsubSong()
    this.unsubSong = typeof memoFont.subscribeMemoSong === "function" ? memoFont.subscribeMemoSong(this) : null
    subscribeSession(this, workspace, (session) => {
      if (this.owner === session) {
        if (session) {
          this.setData({
            connected: true,
            busy: false,
            currentKind: session.link.kind,
            currentLabel: session.label(),
          })
        }
        return
      }
      this.owner = session
      this.wifiLoadedFor = null
      bumpWifiToken(this)
      if (!session) {
        this.attempt = null
        this.setData({ busy: false })
      }
      const saved = readStorage("lastFrame", {}) || {}
      const address = rememberedAddress(session?.identity || saved.identity)
      this.setData({
        connected: !!session, currentKind: session ? session.link.kind : "",
        currentLabel: session ? session.label() : "", address, targetLabel: targetLabel(address),
        busy: session ? false : this.data.busy,
        message: session ? "" : this.data.message,
        error: session ? "" : this.data.error,
        wifi: null, wifiLoading: false, wifiBusy: false, wifiMessage: "", wifiError: "",
        wifiSummary: "", wifiBrief: "", wifiSsid: "", wifiPassword: "", homeWifiMessage: "",
        step: "", devices: [], keyboardBottom: 0,
      })
      if (!session && !this.attempt) this.scheduleReconnect()
    })
    const current = workspace.current()
    const disconnectedWhileHidden = this.owner !== current && !current
    this.owner = current
    const currentKind = current ? current.link.kind : ""
    const savedFrame = readStorage("lastFrame", null)
    const hasHistory = Boolean(savedFrame && (savedFrame.identity || savedFrame.deviceId))
    this.setData({
      hasHistory,
      connected: Boolean(current),
      currentLabel: current ? current.label() : "",
      currentKind,
      busy: current ? false : this.data.busy,
      message: current ? "" : this.data.message,
      error: current ? "" : this.data.error,
      ...(disconnectedWhileHidden ? {
        wifi: null, wifiLoading: false, wifiBusy: false, wifiMessage: "", wifiError: "",
        wifiSummary: "", wifiBrief: "", wifiSsid: "", wifiPassword: "", homeWifiMessage: "",
      } : {}),
    })
    // 回到连接页视为一次新的尝试：蓝牙关掉再打开后要能重新连上。
    this.connectFailures = 0
    // 引导在首次打开、从未连接过的每次冷启动、忘记设备或恢复出厂后自动弹出。
    const afterReset = Boolean(readStorage("lf-repair-guide", false))
    const afterForget = Boolean(readStorage("lf-forget-guide", false))
    const firstOpen = !readStorage("lf-guide-seen", false)
    const shouldGuide = afterReset || afterForget || firstOpen || (!this.data.hasHistory && !launchGuideShown)
    if (!current && shouldGuide && (afterReset || afterForget || !this.data.hasHistory)) {
      writeStorage("lf-guide-seen", true)
      if (afterReset) removeStorage("lf-repair-guide")
      if (afterForget) removeStorage("lf-forget-guide")
      launchGuideShown = true
      this.setData({ busy: false, wifiBusy: false })
      this.openGuide()
      this.setData({ afterReset, firstGuide: !afterReset })
      return
    }
    if (firstOpen) writeStorage("lf-guide-seen", true)
    if ((current || hasHistory) && typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
    if (currentKind === "bluetooth" && (this.wifiLoadedFor !== current || !this.data.wifi)) this.loadDeviceWifi()
    if (!current && !this.attempt && savedFrame) {
      if (hasGlobalConnector()) {
        const state = connector.getState()
        if (state.phase === "offline" && !state.errorCode) this.quickConnect("launch")
        else if (state.phase === "connecting") {
          this.setData({ busy: true, message: "正在连接…" })
          this.armBusyWatchdog()
        } else if (state.errorMessage) {
          this.setData({ error: state.errorMessage, message: "" })
        }
      } else {
        this.quickConnect()
      }
    } else if (this.attempt && !current) {
      this.setData({ busy: true, message: "正在连接…" })
      this.armBusyWatchdog()
    }
  },

  /** 同一台相框优先走全局单飞连接器，避免多页面并发重连或静默卡在纯 Wi-Fi。 */
  async quickConnect(reason = "manual") {
    if (this.data.busy) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.manualDisconnect = false
    if (hasGlobalConnector()) {
      const attempt = this.attempt = {}
      this.stopWatch()
      this.setData({ busy: true, error: "", message: "正在连接…" })
      this.armBusyWatchdog()
      try {
        const ok = await connector.reconnect(reason)
        if (this.hidden || attempt !== this.attempt) return
        if (ok) {
          const next = workspace.current()
          this.setData({
            connected: Boolean(next),
            busy: false,
            currentKind: next ? next.link.kind : "",
            currentLabel: next ? next.label() : "",
            step: "",
            message: "",
            error: "",
          })
          if (next && next.link.kind === "bluetooth") this.loadDeviceWifi()
          wx.showToast({ title: "相框已连接" })
          return
        }
        const state = connector.getState()
        this.setData({
          connected: false,
          currentKind: "",
          step: state.phase === "bt_off" ? "" : "bluetooth",
          message: state.errorMessage || "",
          error: state.errorMessage || "",
        })
      } finally {
        if (attempt === this.attempt) {
          this.attempt = null
          this.setData({ busy: false })
        }
      }
      const nextState = connector.getState()
      if (nextState.phase !== "bt_off" && this.data.step === "bluetooth") this.refresh()
      return
    }
    const attempt = this.attempt = {}
    this.stopWatch()
    this.setData({ busy: true, error: "", message: "正在连接…" })
    this.armBusyWatchdog()
    const saved = readStorage("lastFrame", {}) || {}
    const address = rememberedAddress(saved.identity)
    const targets = []
    const current = workspace.current()
    if (current) targets.push(() => current)
    if (saved.deviceId && (!current || current.link.kind !== "bluetooth")) targets.push(() => FrameSession.bluetooth(saved))
    if (saved.identity && address && (!current || current.link.kind !== "wifi")) targets.push(() => FrameSession.wifi(address))
    try {
      for (const create of targets) {
        if (this.attempt !== attempt || workspace.current() !== current) return
        let next
        try {
          next = create()
          if (saved.identity && next !== current) next.expectedIdentity = saved.identity
          // 电池浅睡下蓝牙建连加首包读取常超过 3.5 秒；仅局域网探活保持 3.5 秒快失败。
          const status = await withTimeout(
            next.status(next.link.kind === "bluetooth" ? 12000 : 3500),
            next.link.kind === "bluetooth" ? 30000 : 4500,
            "连接超时，请靠近相框后重试",
          )
          if (saved.identity && status.identity !== saved.identity) throw new Error("设备不匹配")
          // 冷启动时用户可能已经切到图库，允许同一台相框完成后台重连。
          if (attempt !== this.attempt || workspace.current() !== current) {
            if (next !== current) await next.close()
            return
          }
          workspace.open(next)
          if (this.hidden) return
          this.setData({ connected: true, busy: false, currentKind: next.link.kind, currentLabel: next.label(), step: "", message: "" })
          if (next.link.kind === "bluetooth") this.loadDeviceWifi()
          wx.showToast({ title: "相框已连接" })
          return
        } catch (error) {
          const kind = next ? next.link.kind : "init"
          console.warn("[connect] probe failed", kind, error.errCode || error.message || "unknown")
          if (next && next !== current) await next.close().catch(() => {})
        }
      }
      if (this.hidden || attempt !== this.attempt || workspace.current() !== current) return
      workspace.close()
      this.setData({ connected: false, currentKind: "", step: "bluetooth", message: "" })
    } finally {
      if (attempt === this.attempt) {
        this.attempt = null
        this.setData({ busy: false })
      }
    }
    this.refresh()
  },

  openConnect() {
    if (this.data.busy) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.manualDisconnect = false
    this.attempt = null
    this.stopWatch()
    // 用户主动打开连接面板视为重试意图，清掉上一次的失败计数。
    this.connectFailures = 0
    this.setData({ hasHistory: Boolean(readStorage("lastFrame", null)), step: "connect", afterReset: false, error: "", message: "", keyboardBottom: 0 })
  },

  /** 蓝牙关掉再打开后，用户点重试要能立刻重新连上。 */
  retryConnect() {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.manualDisconnect = false
    this.stopWatch()
    this.connectFailures = 0
    this.setData({ error: "", message: "", busy: false })
    this.refresh({ autoConnect: !this.data.connected && !workspace.current() })
  },

  choose(event) {
    const step = event.currentTarget.dataset.step
    this.connectFailures = 0
    this.setData({ step, error: "", message: "", keyboardBottom: 0 })
    if (step === "bluetooth") this.refresh({ autoConnect: !this.data.connected && !workspace.current() })
    else this.stopWatch()
  },

  closeSheet() {
    if (this.data.busy || this.data.wifiBusy) return
    this.wifiToken = (this.wifiToken || 0) + 1
    this.stopWatch()
    this.setData({ step: "", afterReset: false, firstGuide: false, error: "", message: "", keyboardBottom: 0 })
  },

  noop() {},

  onKeyboardHeight(event) {
    const height = Math.max(0, Math.round((event.detail && event.detail.height) || 0))
    this.setData({ keyboardBottom: height ? height + 12 : 0 })
  },

  editAddress(event) {
    const address = event.detail.value
    this.setData({ address, targetLabel: targetLabel(address), error: "" })
  },

  async connectWifi() {
    const address = this.data.address.trim()
    if (!address || this.data.busy) return
    // 手动选择优先于已发出的历史设备探测，不能等地址验证完才取消。
    this.attempt = null
    if (hasGlobalConnector()) connector.cancelPending()
    const request = this.addressRequest = {}
    const previous = workspace.current()
    let session
    this.setData({ busy: true, error: "" })
    try {
      session = FrameSession.wifi(address)
      await session.status(3500)
      if (request !== this.addressRequest || previous !== workspace.current()) return
      const isFirstConnection = !this.data.hasHistory
      rememberAddress(session.identity, address)
      removeStorage("lf-repair-guide")
      removeStorage("lf-forget-guide")
      workspace.open(session)
      this.setData({ step: "", keyboardBottom: 0, busy: false, afterReset: false, firstGuide: false, hasHistory: true })
      this.greetFirstConnection(isFirstConnection)
      this.resumeCurrent()
    } catch (error) {
      if (request === this.addressRequest && previous === workspace.current()) {
        this.setData({ error: userMessage(error, "没有连上相框，请检查网络后重试。") })
      }
    } finally {
      if (request === this.addressRequest) {
        this.addressRequest = null
        this.setData({ busy: false })
      }
      if (session && session !== workspace.current()) await session.close()
    }
  },

  onUnload() {
    this.onHide()
    if (this.unsubscribe) this.unsubscribe()
  },

  onHide() {
    live.detach(this)
    this.hidden = true
    this.wifiRead = null
    this.setData({ wifiLoading: false })
    clearTimeout(this.busyWatchdog)
    this.busyWatchdog = null
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.brokenImages = null
    this.pick = (this.pick || 0) + 1
    this.addressRequest = null
    this.setData({ busy: false, wifiBusy: false, step: "", afterReset: false, wifiPassword: "", homeWifiMessage: "" })
    bumpWifiToken(this)
    this.stopWatch()
    unsubscribePage(this)
    if (this.unsubSong) {
      this.unsubSong()
      this.unsubSong = null
    }
    if (this.data.keyboardBottom) this.setData({ keyboardBottom: 0 })
  },

  async loadDeviceWifi(reportError = false) {
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth") return null
    const read = this.wifiRead = {}
    const current = () => !this.hidden && this.wifiRead === read && session === workspace.current()
    this.setData({ wifiLoading: true })
    try {
      const wifi = await withTimeout(session.wifiStatus(8000), 9000, "读取 Wi-Fi 超时")
      if (!current()) return null
      this.setData({
        wifi,
        wifiSummary: wifiSummary(wifi),
        wifiBrief: wifiBrief(wifi),
        wifiLoading: false,
      })
      this.wifiLoadedFor = session
      return wifi
    } catch (error) {
      if (!current()) return null
      console.log("[wifi] status failed", error.message || error)
      const message = userMessage(error, "读取相框 Wi-Fi 失败，请检查连接后重试。")
      const brief = message.includes("暂不支持") ? "固件暂不支持" : "读取失败"
      this.setData({
        wifi: null,
        wifiSummary: brief,
        wifiBrief: brief,
        wifiLoading: false,
        wifiError: reportError ? message : "",
      })
      return null
    }
  },

  async openDeviceWifi() {
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth") return
    const token = (this.wifiToken = (this.wifiToken || 0) + 1)
    this.setData({
      step: "deviceWifi",
      wifiError: "",
      wifiMessage: "",
      showPassword: false,
      wifiPassword: "",
      homeWifiMessage: "",
      keyboardBottom: 0,
    })
    const ssid = this.data.wifiSsid
    const wifi = await this.loadDeviceWifi(true)
    if (token !== this.wifiToken || session !== workspace.current() || this.data.step !== "deviceWifi") return
    if (wifi && this.data.wifiSsid === ssid) this.setData({ wifiSsid: wifi.ssid || "" })
  },

  editWifiSsid(event) {
    this.setData({ wifiSsid: event.detail.value, wifiError: "" })
  },

  togglePassword() {
    this.setData({ showPassword: !this.data.showPassword })
  },

  editWifiPassword(event) {
    this.setData({ wifiPassword: event.detail.value, wifiError: "" })
  },

  hideDeviceWifi(message = "") {
    if (this.data.step !== "deviceWifi") return
    this.wifiToken = (this.wifiToken || 0) + 1
    this.setData({
      step: "",
      wifiBusy: false,
      wifiError: "",
      wifiMessage: "",
      wifiPassword: "",
      keyboardBottom: 0,
      homeWifiMessage: message,
    })
  },

  async saveDeviceWifi() {
    this.wifiRead = null
    this.setData({ wifiLoading: false })
    await submitWifiForm(this, {
      workspace,
      wifiApi,
      ssid: this.data.wifiSsid,
      password: this.data.wifiPassword,
      onStatus: (next) => {
        this.setData({ wifi: next, wifiSummary: wifiSummary(next), wifiBrief: wifiBrief(next) })
      },
      onConnected: (status) => {
        this.hideDeviceWifi(`已连接 ${status.ssid}，传图时自动使用 Wi-Fi`)
      },
    })
  },

  async refresh({ autoConnect = true } = {}) {
    this.stopWatch()
    this.pick = (this.pick || 0) + 1
    // 新一轮扫描会让旧连接结果失效；先解除旧尝试的 busy，避免旧结果被丢弃后界面永久卡在连接中。
    const scan = this.scan = {}
    this.setData({ scanning: true, busy: false, error: "", devices: [], message: "正在查找附近的相框…" })
    const watch = watchFrames((found) => {
      if (this.scan !== scan || !found.length || this.hidden) return
      this.setData({ devices: found })
      if (typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
      if (found.length > 1) {
        this.pick += 1
        this.setData({ busy: false, message: "找到多台相框，请选择一台。" })
        return
      }
      // 显式「重新查找」时保留完整扫描窗口，避免已连接的 A 板抢先自动建连截断附近的 B 板。
      if (!autoConnect) {
        this.setData({ message: "找到 1 台相框，正在继续查找附近设备…" })
        return
      }
      const saved = readStorage("lastFrame", null)
      if (saved && saved.deviceId && saved.deviceId !== found[0].deviceId) {
        this.setData({ message: "发现另一台相框，点击设备名称连接。" })
        return
      }
      // 连续失败后不再自动建连，避免设备不可达时反复打满蓝牙桥。
      if (!this.shouldRetryConnect()) {
        this.setData({ message: "连接相框失败，请检查蓝牙后手动重试。" })
        return
      }
      this.connectBluetooth(found[0], this.pick)
    })
    if (this.scan !== scan) {
      watch.stop()
      return
    }
    this.watch = watch
    try {
      await watch.ready
      if (this.watch !== watch) return
      await new Promise((resolve) => {
        this.finishWatch = resolve
        // 保护档每 5 秒广播一次，至少留出两个完整广播周期。
        this.watchTimer = setTimeout(resolve, 12000)
      })
      if (this.watch === watch && !this.data.devices.length) {
        this.setData({ message: "未找到相框，等白色慢闪后点「重新查找」。" })
      } else if (this.watch === watch && !autoConnect && this.data.devices.length === 1) {
        this.setData({ message: "找到 1 台相框，点击设备名称连接。" })
      }
    } catch (error) {
      if (this.watch === watch) this.setData({ error: bluetoothError(error) })
    } finally {
      if (this.watch === watch) this.stopWatch()
    }
  },

  async connectSelected(event) {
    const device = this.data.devices.find((item) => item.deviceId === event.currentTarget.dataset.id)
    if (device) await this.connectBluetooth(device)
  },

  async connectBluetooth(device, pick = this.pick) {
    if (this.data.busy) return
    console.log("[ble] pick", device.name, device.deviceId)
    this.setData({ busy: true, error: "", message: "正在连接相框…" })
    this.armBusyWatchdog()
    // 扫描和建连并发会占住手机蓝牙控制器，Android 上常表现为 createBLEConnection 超时。
    this.stopWatch()
    let session = null
    try {
      if (hasGlobalConnector() && typeof connector.connectDevice === "function") {
        const result = await connector.connectDevice(device, {
          shouldAccept: () => !this.hidden && pick === this.pick,
        })
        if (result.stale || this.hidden || pick !== this.pick) return
        if (!result.ok) throw result.error || new Error("连接相框失败")
        this.connectFailures = 0
        const isFirstConnection = !this.data.hasHistory
        const paired = result.session
        removeStorage("lf-repair-guide")
        removeStorage("lf-forget-guide")
        this.setData({ step: "", connected: true, busy: false, currentKind: "bluetooth", currentLabel: paired.label(), afterReset: false, firstGuide: false, hasHistory: true, keyboardBottom: 0 })
        this.greetFirstConnection(isFirstConnection)
        this.resumeCurrent()
        return
      }
      session = FrameSession.bluetooth(device)
      await withTimeout(session.status(), 30000, "连接超时，请靠近相框后重试")
      // 页面已经隐藏或选中的设备已经变了：这次成功不算数，也不能清零失败计数。
      if (this.hidden || pick !== this.pick) {
        session.close()
        return
      }
      this.connectFailures = 0
      const isFirstConnection = !this.data.hasHistory
      const paired = session
      removeStorage("lf-repair-guide")
      removeStorage("lf-forget-guide")
      workspace.open(paired)
      session = null
      this.setData({ step: "", connected: true, busy: false, currentKind: "bluetooth", currentLabel: paired.label(), afterReset: false, firstGuide: false, hasHistory: true, keyboardBottom: 0 })
      this.greetFirstConnection(isFirstConnection)
      this.resumeCurrent()
    } catch (error) {
      if (session) session.close()
      console.error("[ble] connect failed", error.errCode || "", error.errMsg || error.message || error)
      // 页面已经隐藏或选中的设备已经变了：旧结果不能污染当前界面的提示与计数。
      if (this.hidden || pick !== this.pick) return
      this.setData({ error: bluetoothError(error), message: "" })
      this.connectFailures = (this.connectFailures || 0) + 1
    } finally {
      // 旧的一轮结束时不能把新一轮的 busy 清掉。
      if (!this.hidden && pick === this.pick) this.setData({ busy: false })
    }
  },

  /**
   * 失败后要不要继续自动重连。
   *
   * 设备不可达时每次扫描回调都会再试一次蓝牙建连，连续失败会把相框桥占满，
   * 也让真正的连接请求发不出去。这里限制连续失败次数，之后需要用户主动重连。
   */
  shouldRetryConnect() {
    return (this.connectFailures || 0) < CONNECT_FAILURE_LIMIT
  },

  /** 底层桥或队列异常时兜底释放 busy，避免页面永久停在“正在连接…”。 */
  armBusyWatchdog() {
    clearTimeout(this.busyWatchdog)
    this.busyWatchdog = setTimeout(() => {
      this.busyWatchdog = null
      if (!this.data.busy || this.owner) return
      this.attempt = null
      this.pick = (this.pick || 0) + 1
      this.setData({ step: "bluetooth", busy: false, message: "", error: "连接超时，请检查相框后重试。" })
    }, 35000)
  },

  /** 意外断联后由全局连接器负责指数退避，连接页不再另起重复定时器。 */
  scheduleReconnect() {
    if (hasGlobalConnector()) return
    if (this.hidden || this.manualDisconnect || !readStorage("lastFrame", null)) return
    if (!this.shouldRetryConnect()) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.hidden || this.manualDisconnect || workspace.current() || this.data.busy || this.data.step) return
      this.quickConnect()
    }, 1200)
  },

  stopWatch() {
    this.scan = null
    if (this.data.scanning) this.setData({ scanning: false })
    if (this.finishWatch) this.finishWatch()
    this.finishWatch = null
    clearTimeout(this.watchTimer)
    if (this.watch) this.watch.stop()
    this.watch = null
  },

  enterOffline() {
    this.manualDisconnect = true
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.attempt = null
    this.stopWatch()
    if (hasGlobalConnector()) connector.setManualOffline(true)
    else workspace.open(null)
    wx.switchTab({ url: "/pages/compose/index" })
  },

  resumeCurrent() {
    this.stopWatch()
    wx.switchTab({ url: "/pages/compose/index" })
  },

  /** 点按缩略图强制重新拉取当前画面的封面，丢弃本地缓存后由 syncCover 重新请求。 */
  refreshCover() {
    if (this.data.coverLoading) return
    const path = this.data.liveImage
    if (!path) return this.retryCover()
    const thumb = require("../../frame/thumb")
    const key = this.portrait?.key
    const coverPath = key ? thumb.findCover(key) : ""
    if (!this.brokenImages) this.brokenImages = new Set()
    this.brokenImages.add(path)
    if (coverPath) this.brokenImages.add(coverPath)
    this.coverFailures = 0
    this.portrait = null
    this.setData({ liveImage: "", coverRetry: false })
    workspace.notify()
  },

  retryCover() {
    if (this.data.coverLoading || !this.data.coverRetry) return
    this.coverFailures = 0
    this.portrait = null
    workspace.notify()
  },

  coverError(event) {
    if (event.currentTarget.dataset.path !== this.data.liveImage) return
    if (!this.brokenImages) this.brokenImages = new Set()
    this.brokenImages.add(this.data.liveImage)
    this.setData({ liveImage: "" })
    if (!this.hidden) {
      if (event.currentTarget.dataset.path === this.portrait?.small) this.coverFailures++
      this.portrait = null
      workspace.notify()
    }
  },

  locateCurrent() {
    const session = workspace.current()
    if (!session) return this.openConnect()
    if (!this.data.diskBusy) session.focusFrame = this.data.livePending || this.data.liveCurrent
    this.openQuickGallery()
  },

  openQuickGallery() {
    this.stopWatch()
    wx.switchTab({ url: "/pages/gallery/index" })
  },
})

function bluetoothError(error) {
  return connector.classifyConnectionError(error).message
}
