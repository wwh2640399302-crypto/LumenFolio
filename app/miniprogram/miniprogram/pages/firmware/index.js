const live = require("../../frame/live")
const { durationLabel, chooseDuration, promptCustomDuration } = require("../../frame/duration")
const DURATION_PRESETS = [
  { minutes: 5, label: "5分" },
  { minutes: 15, label: "15分" },
  { minutes: 30, label: "30分" },
  { minutes: 60, label: "1h" },
  { minutes: 120, label: "2h" },
]
const { applyResetEpoch } = require("../../frame/local-cache")
const workspace = require("../../frame/workspace")
const connector = require("../../frame/connector")
const { inspectFirmware } = require("../../frame/protocol")
const { release, shortReleaseName, currentVersionLabel, updateInfo, loadFirmware } = require("../../frame/firmware")
const wifiApi = require("../../frame/wifi")
const { wifiBrief, standbyInfo, usbDiskInfo } = wifiApi
const { userMessage } = require("../../frame/errors")
const { rememberedAddress, forgetAddress } = require("../../frame/session")
const { playlistChanged, clearPlaylist, syncPlaylist } = require("../../frame/playlist-form")
const { readStorage, writeStorage, removeStorage } = require("../../frame/storage")
const { subscribeSession, unsubscribePage } = require("../../frame/page-session")
const { bumpWifiToken, submitWifiForm } = require("../../frame/wifi-form")
const { isFreshStorage, storageSnapshot, frameVolumeGuard } = require("../../frame/widget-target")
const memoFont = require("../../frame/memo-font")

function bluetoothMacFromIdentity(identity) {
  const parts = String(identity || "").trim().toLowerCase().split(":")
  if (parts.length !== 6 || parts.some((part) => !/^[0-9a-f]{2}$/.test(part))) return ""
  const last = Number.parseInt(parts[5], 16)
  if (!Number.isFinite(last) || last > 253) return ""
  parts[5] = (last + 2).toString(16).padStart(2, "0")
  return parts.join(":").toUpperCase()
}

function currentLanIp(session, wifi) {
  if (wifi && wifi.ip) return String(wifi.ip)
  if (session?.lanSession?.link?.host) return String(session.lanSession.link.host)
  if (session?.link?.kind === "wifi" && session.link.host) return String(session.link.host)
  return rememberedAddress(session?.identity || "")
}

Page({
  data: {
    connected: false,
    playlist: null,
    duration: "30 分钟",
    durationPresets: DURATION_PRESETS,
    isCustomDuration: false,
    playlistError: "",
    playlistBusy: false,
    connectionKind: "",
    connectionLabel: "",
    wifi: null,
    wifiBrief: "",
    standbyMode: null,
    standbyShort: "",
    standbyDesc: "",
    usbDiskMode: null,
    usbDiskShort: "",
    usbDiskDesc: "",
    usbDiskState: "",
    usbDiskStateLabel: "",
    usbDiskMessage: "",
    usbDiskError: "",
    usbBusy: false,
    wifiSsid: "",
    showPassword: false,
    wifiPassword: "",
    wifiBusy: false,
    wifiError: "",
    wifiMessage: "",
    wifiDirty: false,

    currentVersion: "",
    currentVersionText: "",
    bundledVersionText: shortReleaseName(release.name, release.version),
    release,
    update: {},
    selected: "",
    version: "",
    progress: "",
    otaPercent: -1,
    error: "",
    resetBusy: false,
    resetMessage: "",
    resetError: "",
    factoryExpanded: false,
    hasHistory: false,
    busy: false,
    upgradeBlocked: false,
    upgradeBlockReason: "",
    openSection: "",
    deviceName: "",
    deviceNameDraft: "",
    deviceNameEditing: false,
    deviceNameBusy: false,
    deviceNameError: "",
    deviceNameMessage: "",
    footerText: "Rev 0.7.1 Designed by HankW & Dengdxx",
  },

  onShow() {
    live.observe(this, workspace)
    this.pageHidden = false
    if (this.unsubSong) this.unsubSong()
    this.unsubSong = typeof memoFont.subscribeMemoSong === "function" ? memoFont.subscribeMemoSong(this) : null
    if (workspace.current() && typeof memoFont.requestMemoSong === "function") memoFont.requestMemoSong()
    subscribeSession(this, workspace, (session) => {
      if (session !== this.pageSession || Boolean(session) !== this.data.connected) {
        this.bindSession(session)
      }
    })
    const current = workspace.current()
    if (current !== this.pageSession || Boolean(current) !== this.data.connected) {
      this.bindSession(current)
    }
  },

  bindSession(session) {
    this.pageSession = session
    const keepConfirmed = !session && Boolean(this.confirmedOta)
    if (session) this.confirmedOta = ""
    const connectionKind = session ? session.link.kind : ""
    this.setData({
      connected: Boolean(session),
      connectionKind,
      connectionLabel: session ? session.label() : "",
      ...(keepConfirmed ? {} : {
        currentVersion: session && session.lastStatus ? session.lastStatus.version || "" : "",
        currentVersionText: session && session.lastStatus ? currentVersionLabel(session.lastStatus) : "",
      }),
      resetBusy: Boolean(session?.resetting),
    })
    if (this.owner !== session) {
      this.filePick = null
      this.dialog = null
      this.owner = session
      clearPlaylist(this)
      this.wifiSession = null
      this.wifiToken = (this.wifiToken || 0) + 1
      this.image = null
      this.setData({
        resetMessage: "",
        selected: "", version: "", error: "",
        ...(keepConfirmed ? {} : { progress: "", otaPercent: -1 }),
        deviceName: "", deviceNameEditing: false, deviceNameDraft: "", deviceNameBusy: false,
        deviceNameError: "", deviceNameMessage: "",
        wifiDirty: false, showPassword: false, wifiPassword: "", wifiBusy: false, wifiError: "",
        wifi: null, wifiSsid: "", wifiMessage: "",
        usbDiskMode: null, usbDiskShort: "", usbDiskDesc: "", usbDiskState: "",
        usbDiskStateLabel: "", usbDiskMessage: "", usbDiskError: "", usbBusy: false,
      })
    }
    if (!session) {
      this.wifiToken = (this.wifiToken || 0) + 1
      this.setData({
        wifi: null,
        playlist: null,
        wifiDirty: false, showPassword: false,
        wifiBusy: false,
        wifiPassword: "",
        wifiError: "",
        wifiMessage: "",
        deviceInfo: [],
        usbDiskMode: null,
        usbDiskShort: "",
        usbDiskDesc: "",
        usbDiskState: "",
        usbDiskStateLabel: "",
        usbDiskMessage: "",
        usbDiskError: "",
        usbBusy: false,
      })
      this.applyWifi(null, {
        error: "",
        wifiError: "",
        wifiMessage: "",
        deviceInfo: [],
        usbDiskMode: null,
        usbDiskShort: "",
        usbDiskDesc: "",
        usbDiskState: "",
        usbDiskStateLabel: "",
        usbDiskMessage: "",
        usbDiskError: "",
        usbBusy: false,
        wifiDirty: false, showPassword: false,
        wifiPassword: "",
      })
      this.refreshUpgradeLock(null)
      return
    }
    if (!(this.data.playlist && !this.data.playlistBusy && this.playlistSession === session &&
        isFreshStorage(this.playlistStorage, session.lastStatus))) {
      this.setData({ playlistError: "", resetMessage: "" })
      this.syncPlaylist()
    } else if (this.data.resetMessage) {
      this.setData({ resetMessage: "" })
    }
    if (session.openFirmware) {
      session.openFirmware = false
      this.setData({ openSection: "ota" }, () => wx.pageScrollTo({ selector: "#ota", duration: 200 }))
    }
    if (connectionKind === "bluetooth") {
      const needWifi = !this.data.wifi || this.wifiSession !== session ||
        Boolean(this.data.wifiError) || this.data.openSection === "wifi" || this.data.openSection === "usb"
      if (needWifi) this.loadWifi()
    } else {
      this.applyWifi(null, {
        wifiError: "",
        wifiMessage: "",
        wifiDirty: false, showPassword: false,
        wifiPassword: "",
      })
    }
    this.refreshUpgradeLock(session.lastStatus)
  },

  onUnload() {
    this.filePick = null
    this.dialog = null
    this.pageHidden = true
    live.detach(this)
    clearTimeout(this.usbTimer)
    bumpWifiToken(this)
    unsubscribePage(this)
  },

  onHide() {
    this.dialog = null
    live.detach(this)
    this.pageHidden = true
    this.confirmedOta = ""
    unsubscribePage(this)
    if (this.unsubSong) {
      this.unsubSong()
      this.unsubSong = null
    }
    clearTimeout(this.usbTimer)
    this.pageSession = null
    this.playlistTicket = (this.playlistTicket || 0) + 1
    bumpWifiToken(this)
    const isResetting = Boolean(this.owner?.resetting || this.data.resetBusy)
    if (!isResetting) this.resetToken = (this.resetToken || 0) + 1
    if ((!isResetting && (this.data.resetMessage || this.data.resetError)) ||
        this.data.wifiDirty || this.data.wifiBusy || this.data.wifiPassword || this.data.showPassword ||
        this.data.wifiError || this.data.wifiMessage || this.data.usbDiskMessage ||
        this.data.usbDiskError || this.data.usbBusy) {
      this.setData({
        ...(isResetting ? {} : { resetMessage: "", resetError: "", resetBusy: false }),
        wifiDirty: false, showPassword: false,
        wifiBusy: false,
        wifiPassword: "",
        wifiError: "",
        wifiMessage: "",
        deviceInfo: [],
        usbDiskMode: null,
        usbDiskShort: "",
        usbDiskDesc: "",
        usbDiskState: "",
        usbDiskStateLabel: "",
        usbDiskMessage: "",
        usbDiskError: "",
        usbBusy: false,
      })
    }
  },

  goConnect() {
    wx.switchTab({ url: "/pages/connect/index" })
  },

  toggleFactoryWarn() {
    if (!this.data.connected || this.data.connectionKind !== "bluetooth") {
      wx.showToast({ title: "请先通过蓝牙连接相框后再恢复出厂", icon: "none" })
      return
    }
    this.setData({ factoryExpanded: !this.data.factoryExpanded })
  },

  // 只接收当前页面最近一次确认。原生文件选择器单独跟踪，允许正常返回。
  beginDialog(session) {
    const ticket = this.dialog = {}
    return () => this.dialog === ticket && !this.pageHidden && session === workspace.current() &&
      !this.data.busy && !this.data.resetBusy && !session?.resetting && !session?.upgrading
  },

  forgetDevice() {
    if (this.data.busy || this.data.resetBusy) {
      wx.showToast({ title: "正在处理任务，请完成后再操作", icon: "none" })
      return
    }
    const session = workspace.current()
    const saved = readStorage("lastFrame", {}) || {}
    const identity = (session && session.identity) || saved.identity || ""
    const label = (session && session.label && session.label()) || saved.name || "这台相框"
    const currentDialog = this.beginDialog(session)
    wx.showModal({
      title: "忘记设备",
      content: `确定清除本机保存的「${label}」配对记录与局域网地址吗？不会删除相框里的照片和设置，下次需重新查找配对。`,
      confirmText: "忘记设备",
      success: ({ confirm }) => {
        if (!confirm || !currentDialog()) return
        const last = readStorage("lastFrame", {}) || {}
        if (last.identity !== saved.identity || last.deviceId !== saved.deviceId) return
        if (identity) forgetAddress(identity)
        removeStorage("lastFrame")
        writeStorage("lf-forget-guide", true)
        connector.setManualOffline(true)
        this.setData({ hasHistory: false, factoryExpanded: false, openSection: "" })
        wx.showToast({ title: "已忘记设备", icon: "none" })
      },
    })
  },

  disconnectCurrent() {
    if (this.data.busy || this.data.resetBusy) {
      wx.showToast({ title: "正在处理任务，请完成后再断开", icon: "none" })
      return
    }
    const currentDialog = this.beginDialog(workspace.current())
    wx.showModal({
      title: "断开连接",
      content: "断开后将进入离线模式，不再自动重连。需要时可随时点按顶部状态栏重新连接。",
      confirmText: "断开",
      success: ({ confirm }) => {
        if (!confirm || !currentDialog()) return
        connector.setManualOffline(true)
        wx.showToast({ title: "已断开连接", icon: "none" })
      },
    })
  },

  upgradeLockReason(status = this.pageSession?.lastStatus) {
    if (!this.pageSession) return "未连接相框"
    return this.maintenanceLockReason(status)
  },

  /** 升级和恢复出厂都需要相框空闲且供电稳定，二次确认后重新检查。 */
  maintenanceLockReason(status) {
    if (this.data.busy) return "正在升级，请等待完成"
    if (this.data.resetBusy || this.pageSession?.resetting || this.owner?.resetting) return "正在恢复出厂"
    if (this.data.wifiBusy) return "正在修改 Wi-Fi 或待机设置"
    if (this.data.usbBusy) return "正在切换 USB 连接模式"
    if (this.data.playlistBusy) return "正在同步轮播设置"
    if (this.data.deviceNameBusy) return "正在保存设备名称"
    if (this.data.diskBusy || live.diskBusy(status)) return "电脑正在管理 SD 卡，请先在电脑上安全弹出"
    if (status?.phase === "rollback_failed") return "相框回退失败，请通过 USB 恢复"
    if (status?.pending_verify) return "相框正在验证新固件"
    if (status?.phase && status.phase !== "idle") return "相框正在执行固件任务"
    if (status?.display_state === "starting") return "相框正在启动"
    if (status?.display_state === "busy") return "相框正在刷新画面"
    if (status?.weather_busy) return "相框正在更新天气"
    if (status?.pending_frame) return "相框有待处理画面"
    if (["protect", "shutdown"].includes(status?.power_mode) &&
        !["charging", "full"].includes(status?.charge)) return "相框电量过低，请接通电源"
    return ""
  },

  refreshUpgradeLock(status) {
    const reason = this.upgradeLockReason(status)
    if (this.data.upgradeBlocked !== Boolean(reason) || this.data.upgradeBlockReason !== reason) {
      this.setData({ upgradeBlocked: Boolean(reason), upgradeBlockReason: reason })
    }
  },

  onFrameStatus(session, status, wasLocked) {
    if (session !== this.pageSession || Boolean(session) !== this.data.connected) this.bindSession(session)
    const savedName = (readStorage("lastFrame", {}) || {}).name || ""
    const deviceName = status?.device_name || status?.project ||
      this.data.deviceName || savedName || "LumenFolio"
    const nameUpdate = this.data.deviceNameEditing ? {} : { deviceNameDraft: deviceName }
    this.setData({
      currentVersion: status?.version || "",
      currentVersionText: currentVersionLabel(status),
      update: updateInfo(status),
      deviceName,
      ...nameUpdate,
    })
    const restored = this.missingCard && status?.mounted === true
    this.missingCard = status?.mounted === false
    const changed = session && playlistChanged(this, session)
    if (this.data.diskBusy) {
      clearTimeout(this.usbTimer)
      this.usbTimer = null
    } else if (session && wasLocked && (!this.data.wifi || this.data.openSection === "usb")) {
      this.loadWifi()
    }
    if (this.data.diskBusy || this.missingCard) {
      if (this.playlistStorage || this.data.playlist) clearPlaylist(this)
    } else if (session && (changed || ((wasLocked || restored) && !this.data.playlistBusy))) {
      this.syncPlaylist()
    }
    this.refreshUpgradeLock(status)
    this.renderDeviceInfo(session, status)
  },

  renderDeviceInfo(session, status) {
    if (!status) {
      this.setData({ deviceInfo: [] })
      return
    }
    const bleMac = bluetoothMacFromIdentity(session?.identity || status.id)
    const lanIp = currentLanIp(session, this.data.wifi)
    const capacity = status.battery_capacity_mah
    const remaining = capacity > 0 && Number.isFinite(status.battery_percent)
      ? Math.round(capacity * status.battery_percent / 100) : null
    const deviceInfo = [
      ["固件版本", currentVersionLabel(status) || "未知"],
      ["屏幕", "1200 × 1600 · 六色电子纸"],
      ["连接", session?.link?.kind === "bluetooth" ? "蓝牙" : "Wi-Fi"],
      ...(bleMac ? [["蓝牙 MAC", bleMac]] : []),
      ...(lanIp ? [["IP 地址", lanIp]] : []),
      ["相框时间", status.rtc ? new Date(status.rtc * 1000).toLocaleString() : "等待校时"],
      ["供电", status.charge === "charging" ? "充电中" : status.charge === "full" ? "已充满" : "电池供电"],
      ...(remaining != null ? [["电量估算", "约 " + remaining + " / " + capacity + " mAh"]] : []),
      ["存储", this.data.diskBusy ? "电脑占用" : status.mounted === false ? "未挂载" : status.mounted ? "已挂载" : "未知"],
    ]
    this.setData({ deviceInfo })
  },

  editDeviceName() {
    if (this.data.diskBusy) return
    if (this.data.connectionKind !== "bluetooth") {
      this.setData({ deviceNameError: "设备改名需通过蓝牙连接相框" })
      return
    }
    this.setData({
      deviceNameEditing: true,
      deviceNameDraft: this.data.deviceName,
      deviceNameError: "",
      deviceNameMessage: "",
    })
  },

  changeDeviceName(event) {
    this.setData({ deviceNameDraft: event.detail.value, deviceNameError: "" })
  },

  cancelDeviceName() {
    this.setData({
      deviceNameEditing: false,
      deviceNameDraft: this.data.deviceName,
      deviceNameError: "",
    })
  },

  async saveDeviceName() {
    if (this.data.diskBusy) return
    const session = this.pageSession
    if (!session || session.link.kind !== "bluetooth" || this.data.deviceNameBusy) return
    const name = String(this.data.deviceNameDraft || "").trim()
    if (!name) {
      this.setData({ deviceNameError: "设备名称不能为空" })
      return
    }
    this.setData({ deviceNameBusy: true, deviceNameError: "", deviceNameMessage: "" })
    this.refreshUpgradeLock()
    try {
      const saved = await session.renameDevice(name)
      if (session !== this.pageSession) return
      this.setData({
        deviceName: saved,
        deviceNameDraft: saved,
        deviceNameEditing: false,
        deviceNameMessage: "设备名称已更新，蓝牙名称与 TF 卷标已同步。",
      })
    } catch (error) {
      if (session !== this.pageSession) return
      this.setData({ deviceNameError: userMessage(error, "修改设备名称失败，请检查相框连接后重试。") })
    } finally {
      if (session === this.owner) {
        this.setData({ deviceNameBusy: false })
        this.refreshUpgradeLock()
      }
    }
  },

  async copyDiagnostics() {
    const session = workspace.current()
    const status = session?.lastStatus
    if (!status || this.copyingHistory) return
    // 复制白名单诊断信息（含用户要求的蓝牙 MAC 与 IP），不带出照片名和凭据。
    const keys = ["version", "build", "reset_reason", "display_state", "display_result", "power_mode",
      "battery_mv", "battery_percent", "charge", "battery_capacity_mah", "standby_mode",
      "uptime_s", "light_sleep_s", "sleep_cyc", "panel_s", "mounted", "storage_generation", "usb_state", "usb_error", "last_error"]
    const lines = keys.filter(key => status[key] != null).map(key => key + "=" + status[key])
    const bleMac = bluetoothMacFromIdentity(session?.identity || status.id)
    const lanIp = currentLanIp(session, this.data.wifi)
    if (bleMac) lines.push("ble_mac=" + bleMac)
    if (lanIp) lines.push("ip=" + lanIp)
    if (status.battery_capacity_mah && session.batteryHistory && !session.upgrading) {
      this.copyingHistory = true
      try {
        const history = await session.batteryHistory().catch(() => null)
        if (this.pageHidden || workspace.current() !== session) return
        for (const key of ["filtered_mv", "baseline_mv", "ble_interval_us", "ble_latency",
          "ble_conn_s", "ble_conn_count", "ble_updates"]) {
          if (Number.isSafeInteger(history?.[key])) lines.push(key + "=" + history[key])
        }
        for (const key of ["slp_state_s", "slp_state_cyc"]) {
          const values = history?.[key]
          if (Array.isArray(values) && values.length === 3 && values.every(Number.isSafeInteger)) {
            lines.push(key + "=" + values.join("/"))
          }
        }
        if (Number.isInteger(history?.charge_pins) && history.charge_pins >= 0 && history.charge_pins <= 3) {
          lines.push("charge_pins=" + history.charge_pins)
        }
        if (Array.isArray(history?.samples)) {
          if (Number.isInteger(history.estimated_ma10) && history.discharge_s > 0) {
            lines.push("estimated_avg_ma=" + history.estimated_ma10 / 10, "discharge_s=" + history.discharge_s)
          }
          const shutdown = history.last_shutdown
          if (Array.isArray(shutdown) && shutdown.length === 3 && shutdown.every(Number.isInteger)) {
            lines.push("last_shutdown_age_s=" + shutdown[0], "last_shutdown_mv=" + shutdown[1],
              "last_shutdown_percent=" + shutdown[2])
          }
          lines.push("age_s,mV,percent,plugged")
          for (const row of history.samples) {
            if (!Array.isArray(row) || row.length !== 4) continue
            const [age, mv, percent, plugged] = row
            if (![age, mv, plugged].every(Number.isInteger)) continue
            if (percent !== null && !Number.isInteger(percent)) continue
            lines.push(row.join(","))
          }
        }
        if (Array.isArray(history?.charge_events) && history.charge_events.length) {
          const states = new Set(["unknown", "charging", "full", "idle"])
          const validEvents = []
          for (const row of history.charge_events) {
            if (!Array.isArray(row) || row.length !== 7) continue
            const [age, mv, percent, pins, state, pending, edge] = row
            if (![age, mv, pins, pending, edge].every(Number.isInteger)) continue
            if (percent !== null && (!Number.isInteger(percent) || percent < 0 || percent > 100)) continue
            if (pins < 0 || pins > 3 || !states.has(state)) continue
            if (![0, 1].includes(pending) || ![0, 1].includes(edge)) continue
            validEvents.push([age, mv, percent === null ? "" : percent, pins, state, pending, edge].join(","))
          }
          if (validEvents.length) {
            lines.push("charge_age_s,mV,percent,pins,state,pending,edge", ...validEvents)
          }
        }
      } finally {
        this.copyingHistory = false
      }
    }
    if (this.pageHidden || session !== workspace.current()) return
    wx.setClipboardData({ data: ["LumenFolio", ...lines].join("\n") })
  },

  toggleSection(event) {
    const section = event.currentTarget.dataset.section
    const next = this.data.openSection === section ? "" : section
    if (this.data.openSection === "wifi") {
      if (this.data.wifiBusy) return
      this.cancelWifiEdit()
    }
    this.setData({ openSection: next })
    clearTimeout(this.usbTimer)
    if ((next === "usb" || next === "wifi") && this.pageSession && !this.data.wifiBusy) this.loadWifi()
    if (next === "info" && this.pageSession) this.pageSession.liveStatus().catch(() => {})
    if (next === "ota" && this.pageSession && !this.data.busy) this.pageSession.liveStatus().catch(() => {})
    if (next === "factory") this.setData({ hasHistory: Boolean(readStorage("lastFrame", null)), factoryExpanded: false })
  },

  applyWifi(wifi, extra = {}) {
    const standby = standbyInfo(wifi)
    const usb = usbDiskInfo(wifi)
    this.setData({
      wifi,
      wifiBrief: wifi ? wifiBrief(wifi, true) : "",
      standbyMode: standby.mode,
      standbyShort: standby.short,
      standbyDesc: standby.desc,
      usbDiskMode: usb.mode,
      usbDiskShort: usb.short,
      usbDiskDesc: usb.desc,
      usbDiskState: usb.state,
      usbDiskStateLabel: usb.stateLabel,
      usbDiskMessage: usb.message,
      usbDiskError: usb.error,
      ...extra,
    })
    if (this.pageSession && this.pageSession.lastStatus) {
      this.renderDeviceInfo(this.pageSession, this.pageSession.lastStatus)
    }
    clearTimeout(this.usbTimer)
    // 仅在展开的磁盘设置中跟踪异步握手与安全弹出，避免后台持续占用 BLE。
    if (this.data.openSection === "usb" && this.pageSession && !this.data.diskBusy &&
        (usb.mode === 1 || usb.state === "ejecting" || usb.state === "connected")) {
      this.usbTimer = setTimeout(() => {
        if (this.pageSession && !this.data.usbBusy) this.loadWifi()
      }, 3000)
    }
  },

  syncPlaylist(rule) {
    return syncPlaylist(this, workspace, rule, 10000)
  },

  applyPlaylist(playlist) {
    this.setData({
      playlist,
      duration: durationLabel(playlist.minutes),
      isCustomDuration: !DURATION_PRESETS.some((item) => item.minutes === Number(playlist.minutes)),
    })
  },

  retryPlaylist() {
    if (!this.data.playlistBusy && !this.data.busy) this.syncPlaylist()
  },

  togglePlaylist(event) {
    if (!this.data.playlist || this.data.playlistBusy || this.data.busy) return
    this.syncPlaylist({ enabled: event.detail.value, minutes: this.data.playlist.minutes })
  },

  chooseDefault(custom = false) {
    const ticket = this.playlistTicket
    const session = workspace.current()
    if (!session || !this.data.playlist || this.data.diskBusy || this.data.playlistBusy || this.data.busy) return
    const active = () => !this.pageHidden && session === workspace.current() && ticket === this.playlistTicket &&
      this.data.playlist && !this.data.playlistBusy && !this.data.busy && !this.data.diskBusy
    const save = minutes => this.syncPlaylist({ enabled: this.data.playlist.enabled, minutes })
    if (custom === true) promptCustomDuration(save, active)
    else chooseDuration(false, save, active)
  },

  selectPresetDuration(event) {
    const session = workspace.current()
    if (!session || !this.data.playlist || this.data.diskBusy || this.data.playlistBusy || this.data.busy) return
    const raw = event.currentTarget.dataset.minutes
    if (raw === "custom") return this.chooseDefault(true)
    const minutes = Number(raw)
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes === Number(this.data.playlist.minutes)) return
    this.syncPlaylist({ enabled: this.data.playlist.enabled, minutes })
  },

  forgetWifi() {
    const session = workspace.current()
    const wifi = this.data.wifi
    if (!session || session.link.kind !== "bluetooth" || !wifi || (!wifi.configured && !wifi.connected)) return
    if (this.data.wifiBusy || this.data.usbBusy || this.data.diskBusy || this.data.busy || this.data.resetBusy) return
    const wifiToken = this.wifiToken
    const name = wifi.ssid || "当前网络"
    const currentDialog = this.beginDialog(session)
    wx.showModal({
      title: "断开网络",
      content: `确定让相框断开并清除「${name}」吗？清除后可通过蓝牙重新配网。`,
      confirmText: "断开网络",
      confirmColor: "#DE5240",
      success: async ({ confirm }) => {
        if (!confirm || !currentDialog() || wifiToken !== this.wifiToken || this.data.wifiBusy ||
            this.data.usbBusy || this.data.diskBusy || this.data.wifi?.ssid !== wifi.ssid) return
        const token = this.wifiToken = (this.wifiToken || 0) + 1
        this.setData({ wifiBusy: true, wifiError: "", wifiMessage: "正在断开网络…" })
        this.refreshUpgradeLock()
        try {
          const next = await session.forgetWifi()
          if (token !== this.wifiToken || session !== workspace.current()) return
          if (session.identity) forgetAddress(session.identity)
          this.applyWifi(next, {
            wifiDirty: false,
            showPassword: false,
            wifiSsid: "",
            wifiPassword: "",
            wifiError: "",
            wifiMessage: "已断开并清除保存的网络",
          })
        } catch (error) {
          if (token === this.wifiToken) {
            this.setData({ wifiMessage: "", wifiError: userMessage(error, "断开 Wi-Fi 失败，请检查连接后重试。") })
          }
        } finally {
          if (token === this.wifiToken) {
            this.setData({ wifiBusy: false })
            this.refreshUpgradeLock()
          }
        }
      },
    })
  },

  async selectStandbyMode(event) {
    const mode = Number(event.currentTarget.dataset.mode)
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth" || this.data.wifiBusy || this.data.busy || ![0, 1].includes(mode)) return
    if (mode === this.data.standbyMode || this.data.usbBusy) return
    const token = this.wifiToken = (this.wifiToken || 0) + 1
    this.setData({ wifiBusy: true, wifiError: "" })
    this.refreshUpgradeLock()
    try {
      const wifi = await session.wireless(`standby=${mode}`)
      if (token === this.wifiToken && session === workspace.current()) this.applyWifi(wifi)
    } catch (error) {
      if (token !== this.wifiToken || session !== workspace.current()) return
      this.setData({ wifiError: userMessage(error, "切换蓝牙待机模式失败，请稍后重试。") })
    } finally {
      if (token === this.wifiToken) {
        this.setData({ wifiBusy: false })
        this.refreshUpgradeLock()
      }
    }
  },

  async selectUsbDiskMode(event) {
    const mode = Number(event.currentTarget.dataset.mode)
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth" || this.data.usbBusy || this.data.wifiBusy || this.data.busy || ![0, 1].includes(mode)) return
    if (mode === this.data.usbDiskMode) return
    clearTimeout(this.usbTimer)
    this.usbTimer = null
    const token = (this.wifiToken = (this.wifiToken || 0) + 1)
    this.setData({ usbBusy: true, usbDiskError: "", usbDiskMessage: "" })
    this.refreshUpgradeLock()
    try {
      const wifi = await session.wireless(`usb_disk=${mode}`)
      if (token !== this.wifiToken || session !== workspace.current()) return
      const info = usbDiskInfo(wifi)
      let message = ""
      if (mode === 0 && (info.state === "connected" || info.state === "ejecting")) {
        message = "设置已保存，请先在电脑上安全弹出磁盘。"
      } else if (mode === 1) {
        message = "已开启，连接电脑后会先确认 USB 握手。"
      }
      this.applyWifi(wifi, { usbDiskMessage: message || info.message })
    } catch (error) {
      if (token !== this.wifiToken || session !== workspace.current()) return
      this.setData({ usbDiskError: userMessage(error, "切换 USB 连接模式失败，请稍后重试。") })
    } finally {
      if (token === this.wifiToken) {
        this.setData({ usbBusy: false })
        this.refreshUpgradeLock()
      }
    }
  },

  async loadWifi() {
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth" || this.data.usbBusy || this.data.wifiBusy || this.data.diskBusy) return
    const token = this.wifiToken = (this.wifiToken || 0) + 1
    this.setData({ wifiError: "" })
    try {
      const wifi = await session.wifiStatus()
      if (this.data.wifiDirty) return
      if (token !== this.wifiToken || session !== workspace.current()) return
      this.wifiSession = session
      this.applyWifi(wifi, {
        wifiSsid: wifi.ssid || "",
        wifiError: "",
      })
    } catch (error) {
      if (token !== this.wifiToken || session !== workspace.current()) return
      if (this.data.wifiDirty) return
      this.applyWifi(null, {
        wifiError: userMessage(error, "读取相框 Wi-Fi 失败，请检查连接后重试。"),
      })
    }
  },

  cancelWifiEdit() {
    if (this.data.wifiBusy) return
    this.wifiToken = (this.wifiToken || 0) + 1
    this.setData({
      wifiDirty: false, showPassword: false,
      wifiSsid: (this.data.wifi && this.data.wifi.ssid) || "",
      wifiPassword: "",
      wifiError: "",
      wifiMessage: "",
    })
  },

  editWifiSsid(event) {
    this.setData({ wifiDirty: true, wifiSsid: event.detail.value, wifiError: "", wifiMessage: "" })
  },

  togglePassword() {
    this.setData({ showPassword: !this.data.showPassword })
  },

  editWifiPassword(event) {
    this.setData({ wifiDirty: true, wifiPassword: event.detail.value, wifiError: "", wifiMessage: "" })
  },

  async saveWifi() {
    if (this.data.usbBusy || this.data.busy || !this.data.wifiDirty || this.data.diskBusy || this.data.resetBusy) return
    await submitWifiForm(this, {
      workspace,
      wifiApi,
      ssid: this.data.wifiSsid,
      password: this.data.wifiPassword,
      onBefore: () => this.refreshUpgradeLock(),
      onAfter: () => this.refreshUpgradeLock(),
      onStatus: (next) => this.applyWifi(next),
      onConnected: (status, ssid) => {
        this.setData({
          wifiDirty: false, showPassword: false,
          wifiSsid: status.ssid || ssid,
          wifiPassword: "",
          wifiError: "",
          wifiMessage: `已连接 ${status.ssid}，传图时自动使用 Wi-Fi`,
        })
      },
    })
  },

  chooseLocal() {
    if (this.data.upgradeBlocked || this.data.diskBusy || this.data.liveBusy) return
    const owner = workspace.current()
    const capacity = Number(owner?.lastStatus?.capacity) || 4 * 1024 * 1024
    const ticket = this.filePick = {}
    const active = () => this.filePick === ticket && owner && owner === workspace.current() &&
      !this.data.busy && !this.data.resetBusy
    wx.chooseMessageFile({
      count: 1,
      type: "file",
      success: (result) => {
        if (!active()) return
        const file = result.tempFiles && result.tempFiles[0]
        if (!file) return
        if (!file.size || file.size < 288) {
          this.image = null
          this.setData({ selected: "", version: "", error: "文件为空或不完整，不是有效的固件镜像。" })
          return
        }
        if (file.size > capacity) {
          this.image = null
          this.setData({ selected: "", version: "", error: "固件文件过大，超过相框升级分区容量。" })
          return
        }
        wx.getFileSystemManager().readFile({
          filePath: file.path,
          success: (read) => {
            if (active()) this.useImage(read.data, file.name)
          },
          fail: () => { if (active()) this.setData({ error: "这个固件文件无法读取，请重新发送后重试。" }) },
        })
      },
    })
  },

  useImage(data, name) {
    try {
      const owner = workspace.current()
      const maxBytes = Number(owner?.lastStatus?.capacity) || 4 * 1024 * 1024
      const firmware = inspectFirmware(data, { requireChecksum: true, maxBytes })
      this.image = data
      this.setData({ selected: name, version: firmware.version, progress: "", error: "" })
    } catch (error) {
      this.image = null
      this.setData({
        selected: "",
        version: "",
        error: userMessage(error, "固件校验失败，请确认文件完整且适用于此相框。"),
      })
    }
  },

  confirmUpgrade(event) {
    const bundled = event.currentTarget.dataset.source === "bundled"
    const session = workspace.current()
    const image = this.image
    if (!session || this.data.upgradeBlocked || this.data.diskBusy || this.data.liveBusy) return
    if (bundled ? !updateInfo(session.lastStatus).available : !image) return
    const version = bundled ? shortReleaseName(release.name, release.version) : this.data.version
    const currentDialog = this.beginDialog(session)
    wx.showModal({
      title: "确认升级",
      content: `升级到 ${version}。升级期间保持相框供电和小程序打开。`,
      confirmText: "开始升级",
      success: (result) => { if (result.confirm && currentDialog() && image === this.image) this.upgrade(bundled) },
    })
  },

  confirmFactoryReset() {
    const session = workspace.current()
    if (!session || session.link.kind !== "bluetooth" || this.data.resetBusy) return
    if (this.data.diskBusy) {
      wx.showToast({ title: "请先在电脑上安全弹出相框磁盘", icon: "none" })
      return
    }
    const reason = this.maintenanceLockReason(session.lastStatus)
    if (reason) {
      wx.showToast({ title: reason, icon: "none" })
      return
    }
    const target = frameVolumeGuard(storageSnapshot(session.lastStatus))
    const currentDialog = this.beginDialog(session)
    wx.showModal({
      title: "恢复出厂",
      content: `目标相框 ${session.identity || this.data.connectionLabel}。将恢复全部设备设置默认值，删除普通照片与小组件文件，保留和风天气凭据并清除天气位置确认。请先备份照片，完成后需重新配网。`,
      confirmText: "继续",
      success: (first) => {
        if (!first.confirm || !currentDialog()) return
        wx.showModal({
          title: "再次确认恢复出厂",
          content: "警告：照片和组件内容将永久删除，配对和网络设置会清除。已备份并确认清除吗？",
          confirmText: "确认清除",
          confirmColor: "#D94F3D",
          success: (second) => { if (second.confirm && currentDialog()) this.factoryReset(session, target) },
        })
      },
    })
  },

  async factoryReset(session, target) {
    if (target !== undefined && (!target || !session.lastStatus?.mounted ||
        target !== frameVolumeGuard(storageSnapshot(session.lastStatus)))) {
      wx.showToast({ title: "请重新确认 SD 卡", icon: "none" })
      return
    }
    if (session !== workspace.current()) {
      wx.showToast({ title: "连接已变化，请重新确认", icon: "none" })
      return
    }
    if (!session || session.link.kind !== "bluetooth" || this.data.resetBusy || session.resetting ||
        this.maintenanceLockReason(session.lastStatus)) return
    const token = (this.resetToken = (this.resetToken || 0) + 1)
    this.confirmedOta = ""
    session.resetting = true
    this.setData({ resetBusy: true, resetError: "", resetMessage: "正在恢复出厂，相框即将重启…" })
    this.refreshUpgradeLock()
    const targetIdentity = session.identity
    const previousEpoch = session.lastStatus?.factory_reset_epoch ?? 0
    try {
      const receipt = await session.factoryReset(target)
      // 预留代次以相框回执为准，回执未携带时只用请求前的快照推算。
      applyResetEpoch(targetIdentity, receipt?.factory_reset_epoch ?? previousEpoch + 1)
      if (session !== workspace.current() && workspace.current()) return
      try { wx.setStorageSync("lf-repair-guide", true) } catch {}
      if (session === workspace.current()) workspace.close()
      if (token !== this.resetToken) return
      this.setData({
        resetMessage: "相框将重启。请先在手机系统蓝牙中忽略旧相框，再按图重新配对。",
        deviceName: "LumenFolio",
        deviceNameDraft: "LumenFolio",
        wifi: null,
        wifiBrief: "",
        wifiSsid: "",
        wifiPassword: "",
        wifiError: "",
        wifiMessage: "",
        wifiDirty: false, showPassword: false,
      })
      wx.showToast({ title: "已提交恢复出厂", icon: "none" })
    } catch (error) {
      if (session === workspace.current() && token === this.resetToken) {
        this.setData({
          resetMessage: "",
          resetError: userMessage(error, "恢复出厂失败，请检查相框连接后重试。"),
        })
      }
    } finally {
      session.resetting = false
      if (token === this.resetToken) {
        this.setData({ resetBusy: false })
        this.refreshUpgradeLock()
      }
    }
  },

  async upgrade(bundled) {
    if (this.data.upgradeBlocked || this.data.diskBusy || this.data.liveBusy) return
    const session = workspace.current()
    if (!session) return
    this.filePick = null
    this.confirmedOta = ""
    this.setData({ busy: true, error: "", progress: bundled ? "正在加载并校验固件…" : "正在检查相框…", otaPercent: -1 })
    this.refreshUpgradeLock()
    try {
      const image = bundled ? await loadFirmware() : this.image
      if (session !== workspace.current()) throw new Error("连接已变化，请重新选择相框")
      const version = await session.upgrade(image, progress => {
        if (session !== workspace.current()) return
        const match = /(\d{1,3})%/.exec(String(progress || ""))
        const otaPercent = match ? Math.min(100, Number(match[1])) : (String(progress || "").includes("等待相框重启") ? 100 : -1)
        this.setData({ progress, otaPercent })
      }, bundled ? release : null)
      const current = workspace.current()
      if (current && current !== session) return
      const reconnecting = !current
      this.confirmedOta = reconnecting ? version : ""
      this.image = null
      const displayVersion = bundled ? shortReleaseName(release.name, version) : version
      this.setData({
        selected: "",
        version: "",
        currentVersion: version,
        currentVersionText: displayVersion,
        progress: reconnecting ? `新固件 ${displayVersion} 已启动并确认，正在重连蓝牙…` : `新固件 ${displayVersion} 已启动并确认`,
        otaPercent: 100,
      })
    } catch (error) {
      if (session !== workspace.current()) return
      this.setData({ progress: "", otaPercent: -1, error: userMessage(error, "升级没有完成，请保持相框供电后重试。") })
    } finally {
      this.setData({ busy: false })
      this.refreshUpgradeLock()
    }
  },
})
