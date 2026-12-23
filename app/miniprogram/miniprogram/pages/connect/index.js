const live = require("../../frame/live")
const { updateInfo } = require("../../frame/firmware")
const { FrameSession, rememberAddress, rememberedAddress } = require("../../frame/session")
const { watchFrames } = require("../../frame/link")
const workspace = require("../../frame/workspace")
const { wifiSummary, wifiBrief, wifiFailure, validationError, pollWifi } = require("../../frame/wifi")
const { userMessage } = require("../../frame/errors")
const connector = require("../../frame/connector")

/** 连续建连失败达到该次数后停止自动重连，等待用户主动重试。 */
const CONNECT_FAILURE_LIMIT = 3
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
  { name: "六色条", tone: "print-stripe" },
  { name: "彩点", tone: "print-dots" },
  { name: "晨山", tone: "print-ridge" },
  { name: "拼布", tone: "print-quilt" },
  { name: "落日", tone: "print-dusk" },
  { name: "唱片", tone: "print-vinyl" },
]
const COVER_OPTIONS = [...COVER_COLORS, ...COVER_PATTERNS]

function withTimeout(promise, ms, message) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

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
    afterReset: false,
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
      { title: "六色纹理", choices: COVER_PATTERNS },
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
    const identity = session?.identity || wx.getStorageSync("lastFrame")?.identity || ""
    if (identity !== this.coverIdentity) {
      this.coverIdentity = identity
      const saved = identity && wx.getStorageSync("lf-cover-tone-" + identity)
      const color = COVER_OPTIONS.find(item => item.tone === saved) || COVER_COLORS[0]
      if (this.data.step === "appearance") this.closeSheet()
      this.setData({ coverTone: color.tone, patterned: COVER_PATTERNS.includes(color), deviceSuffix: identity.slice(-5).replace(":", "").toUpperCase() })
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

  /** 只在主动配对或输入地址后展示。按相框和恢复出厂次数去重，自动重连不打扰用户。 */
  welcome(session) {
    if (!session.identity || this.hidden || this.data.busy || this.data.wifiBusy || workspace.current() !== session) return false
    const key = "lf-guide-v1-" + session.identity
    const epoch = String(session.lastStatus?.factory_reset_epoch || 0)
    try {
      if (wx.getStorageSync(key) === epoch) return false
      wx.setStorageSync(key, epoch)
    } catch {
      // 存储不可用时仍然允许查看教学。
    }
    this.openGuide()
    return true
  },

  openGuide() {
    if (this.data.busy || this.data.wifiBusy) return
    this.stopWatch()
    this.setData({ step: "guide", guideTab: "keys", keyboardBottom: 0 })
  },

  guideSection(event) {
    this.setData({ guideTab: event.currentTarget.dataset.id })
  },

  openFirmware() {
    const session = workspace.current()
    if (!session) return
    session.openFirmware = true
    wx.switchTab({ url: "/pages/firmware/index" })
  },

  onLoad() {
    const saved = wx.getStorageSync("lastFrame") || {}
    const address = rememberedAddress(saved.identity)
    this.setData({ address, targetLabel: targetLabel(address) })
  },

  onShow() {
    live.observe(this, workspace, true)
    this.hidden = false
    this.manualDisconnect = false
    if (!this.unsubscribe) {
      this.unsubscribe = workspace.subscribe((session) => {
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
        this.wifiToken = (this.wifiToken || 0) + 1
        if (!session) {
          this.attempt = null
          this.setData({ busy: false })
        }
        const saved = wx.getStorageSync("lastFrame") || {}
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
    }
    const current = workspace.current()
    this.owner = current
    const currentKind = current ? current.link.kind : ""
    this.setData({
      hasHistory: !!wx.getStorageSync("lastFrame"),
      connected: Boolean(current),
      currentLabel: current ? current.label() : "",
      currentKind,
      busy: current ? false : this.data.busy,
      message: current ? "" : this.data.message,
      error: current ? "" : this.data.error,
    })
    // 回到连接页视为一次新的尝试：蓝牙关掉再打开后要能重新连上。
    this.connectFailures = 0
    if (!current && wx.getStorageSync("lf-repair-guide")) {
      try { wx.removeStorageSync("lf-repair-guide") } catch {}
      this.setData({ step: "connect", afterReset: true, hasHistory: false, busy: false })
      return
    }
    if (currentKind === "bluetooth") this.loadDeviceWifi()
    if (!current && !this.attempt && wx.getStorageSync("lastFrame")) {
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
    const saved = wx.getStorageSync("lastFrame") || {}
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
    this.setData({ hasHistory: !!wx.getStorageSync("lastFrame"), step: "connect", error: "", message: "", keyboardBottom: 0 })
  },

  /** 蓝牙关掉再打开后，用户点重试要能立刻重新连上。 */
  retryConnect() {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.manualDisconnect = false
    this.stopWatch()
    this.connectFailures = 0
    this.setData({ error: "", message: "", busy: false })
    this.refresh()
  },

  choose(event) {
    const step = event.currentTarget.dataset.step
    this.connectFailures = 0
    this.setData({ step, error: "", message: "", keyboardBottom: 0 })
    if (step === "bluetooth") this.refresh()
    else this.stopWatch()
  },

  closeSheet() {
    if (this.data.busy || this.data.wifiBusy) return
    this.wifiToken = (this.wifiToken || 0) + 1
    this.stopWatch()
    this.setData({ step: "", error: "", message: "", keyboardBottom: 0 })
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
    const request = this.addressRequest = {}
    const previous = workspace.current()
    let session
    this.setData({ busy: true, error: "" })
    try {
      session = FrameSession.wifi(address)
      await session.status(3500)
      if (request !== this.addressRequest || previous !== workspace.current()) return
      rememberAddress(session.identity, address)
      workspace.open(session)
      this.setData({ step: "", keyboardBottom: 0, busy: false, afterReset: false, hasHistory: true })
      if (!this.welcome(session)) this.resumeCurrent()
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
    if (this.coverCache) require("../../frame/thumb").removeFile(this.coverCache.path)
    this.onHide()
    if (this.unsubscribe) this.unsubscribe()
  },

  onHide() {
    live.detach(this)
    this.hidden = true
    clearTimeout(this.busyWatchdog)
    this.busyWatchdog = null
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.brokenImages = null
    this.pick = (this.pick || 0) + 1
    this.addressRequest = null
    this.setData({ busy: false, wifiBusy: false, step: "", wifiPassword: "", homeWifiMessage: "" })
    this.wifiToken = (this.wifiToken || 0) + 1
    this.stopWatch()
    if (this.data.keyboardBottom) this.setData({ keyboardBottom: 0 })
  },

  async loadDeviceWifi(reportError = false) {
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth") return null
    this.setData({ wifiLoading: true })
    try {
      const wifi = await withTimeout(session.wifiStatus(8000), 9000, "读取 Wi-Fi 超时")
      if (session !== workspace.current()) return null
      this.setData({
        wifi,
        wifiSummary: wifiSummary(wifi),
        wifiBrief: wifiBrief(wifi),
        wifiLoading: false,
      })
      return wifi
    } catch (error) {
      if (session !== workspace.current()) return null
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
    const wifi = await this.loadDeviceWifi(true)
    if (token !== this.wifiToken || session !== workspace.current() || this.data.step !== "deviceWifi") return
    if (wifi) this.setData({ wifiSsid: wifi.ssid || "" })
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
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth" || this.data.wifiBusy) return
    const ssid = this.data.wifiSsid.trim()
    const password = this.data.wifiPassword
    const invalid = validationError(ssid, password)
    if (invalid) {
      this.setData({ wifiError: invalid })
      return
    }
    const token = (this.wifiToken = (this.wifiToken || 0) + 1)
    this.setData({ wifiBusy: true, wifiError: "", wifiMessage: "正在保存…" })
    try {
      await session.configureWifi(ssid, password)
      if (token !== this.wifiToken || session !== workspace.current()) return
      this.setData({ wifiMessage: "已保存，相框正在连接…", wifiError: "" })
      let lastStatus = null
      const status = await pollWifi(
        session,
        (next) => {
          lastStatus = next
          this.setData({ wifi: next, wifiSummary: wifiSummary(next), wifiBrief: wifiBrief(next) })
        },
        { cancelled: () => token !== this.wifiToken },
      )
      if (token !== this.wifiToken) return
      if (session !== workspace.current()) return
      if (status && status.connected && status.ip) {
        this.hideDeviceWifi(`已连接 ${status.ssid}，传图时自动使用 Wi-Fi`)
        return
      }
      this.setData({
        wifiMessage: "",
        wifiError: wifiFailure(status || lastStatus, { timedOut: !status }),
      })
    } catch (error) {
      if (token === this.wifiToken) {
        this.setData({ wifiError: userMessage(error, "保存 Wi-Fi 失败，请检查相框连接后重试。") })
      }
    } finally {
      if (token === this.wifiToken) this.setData({ wifiBusy: false })
    }
  },

  async refresh() {
    this.stopWatch()
    this.pick = (this.pick || 0) + 1
    // 新一轮扫描会让旧连接结果失效；先解除旧尝试的 busy，避免旧结果被丢弃后界面永久卡在连接中。
    const scan = this.scan = {}
    this.setData({ scanning: true, busy: false, error: "", devices: [], message: "正在查找附近的相框…" })
    const watch = watchFrames((found) => {
      if (this.scan !== scan || !found.length || this.hidden) return
      this.setData({ devices: found })
      if (found.length > 1) {
        this.pick += 1
        this.setData({ busy: false, message: "找到多台相框，请选择一台。" })
        return
      }
      const saved = wx.getStorageSync("lastFrame")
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
        this.setData({ message: "未找到相框，等白灯慢闪后点「重新查找」。" })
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
      session = FrameSession.bluetooth(device)
      await withTimeout(session.status(), 30000, "连接超时，请靠近相框后重试")
      // 页面已经隐藏或选中的设备已经变了：这次成功不算数，也不能清零失败计数。
      if (this.hidden || pick !== this.pick) {
        session.close()
        return
      }
      this.connectFailures = 0
      const paired = session
      workspace.open(paired)
      session = null
      this.setData({ step: "", connected: true, busy: false, currentKind: "bluetooth", currentLabel: paired.label(), afterReset: false, hasHistory: true, keyboardBottom: 0 })
      if (this.welcome(paired)) {
        this.loadDeviceWifi()
        return
      }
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
    if (this.hidden || this.manualDisconnect || !wx.getStorageSync("lastFrame")) return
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
    if (this.coverCache?.path === this.data.liveImage) {
      require("../../frame/thumb").removeFile(this.coverCache.path)
      this.coverCache = null
    }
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
