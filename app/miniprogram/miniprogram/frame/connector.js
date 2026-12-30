/**
 * 全局连接状态机：统一管理 BLE 主控通道、纯 Wi-Fi 降级通道、
 * 系统蓝牙开关监听、单飞重连、指数退避与明晰错误分类。
 *
 * 设计不变量：
 * 1. 全应用同一时刻最多只有一个建连/升级 promise（inflight 单飞锁）。
 * 2. 每次主动断开、蓝牙关闭、切换设备或开始新一轮尝试都会推进 epoch；
 *    旧世代迟到的成功会话必须立即 close()，严禁污染 workspace 或计数。
 * 3. 手机蓝牙关闭期间绝不循环重试；也绝不悄悄降级为“假在线”的纯 Wi-Fi。
 * 4. 仅在明确降级（wifi_degraded）且连续 2 次网络/超时失败时快退清理死会话，
 *    避免用户在相框已休眠后对着“假在线”页面盲点缩略图。
 * 5. 自动重连采用有限指数退避（1.5s -> 4s -> 10s，最多 3 次）；
 *    耗尽后进入 paused，仅由显式事件（回前台、蓝牙重开、用户点按操作）恢复。
 */

const workspace = require("./workspace")
const { storageSnapshot, isFreshStorage } = require("./widget-target")
const { userMessage } = require("./errors")
const { withTimeout } = require("./async")
const { readStorage } = require("./storage")

const BACKOFF_MS = [1500, 4000, 10000]
const MAX_AUTO_RETRIES = BACKOFF_MS.length
const MAX_WIFI_DEGRADED_FAILURES = 2
const BT_RESTORE_DEBOUNCE_MS = 800
const APP_SHOW_THROTTLE_MS = 5000
const NON_RETRYABLE_ERROR_CODES = new Set(["bt_off", "bt_auth", "location_off", "bt_stale_pair", "mismatch"])
const BLE_STATUS_TIMEOUT_MS = 12000
const BLE_CONNECT_TIMEOUT_MS = 30000
const WIFI_STATUS_TIMEOUT_MS = 3500
const WIFI_CONNECT_TIMEOUT_MS = 4500

function isDevtools() {
  try {
    return typeof wx !== "undefined" && Boolean(wx.getSystemInfoSync) &&
      wx.getSystemInfoSync().platform === "devtools"
  } catch {
    return false
  }
}

function isNetworkOrTimeoutError(error) {
  if (!error || error.cancelled) return false
  if (typeof error.status === "number" && error.status > 0) return false
  const text = String((error && (error.errMsg || error.message)) || "")
  return /timeout|timed out|request:fail|ERR_CONNECTION|ERR_INTERNET_DISCONNECTED|无法连接|未响应|中断|断开/i.test(text)
}

function isBluetoothOffError(error) {
  if (!error) return false
  if (error.errCode === 10001 || error.code === 10001) return true
  const text = String((error && (error.errMsg || error.message)) || "")
  return /not available|adapter.*not.*init|蓝牙.*关闭|bluetooth.*off/i.test(text)
}

function classifyConnectionError(error, context = {}) {
  const code = error && (error.errCode || error.code)
  const raw = String((error && (error.errMsg || error.message)) || "")
  if (context.btAvailable === false || isBluetoothOffError(error)) {
    return { code: "bt_off", message: "手机蓝牙已关闭，打开后将自动重连" }
  }
  if (/auth deny|authorize/i.test(raw)) {
    return { code: "bt_auth", message: "请允许小程序使用蓝牙后再连接相框" }
  }
  if (/location/i.test(raw)) {
    return { code: "location_off", message: "请打开手机定位后再查找相框" }
  }
  if (/Unreachable|Could not (read|write) characteristic|Could not pair/i.test(raw)) {
    return {
      code: "bt_stale_pair",
      message: "蓝牙通道不可用。若刚恢复出厂，请在系统蓝牙中忽略旧相框后长按重刷键 2 秒重新配对",
    }
  }
  if (/设备不匹配|连上了另一台/.test(raw)) {
    return { code: "mismatch", message: "连到了另一台相框，请从连接面板手动选择" }
  }
  if (context.kind === "wifi" || context.phase === "wifi_degraded") {
    if (isNetworkOrTimeoutError(error) || code === 10002) {
      return {
        code: "wifi_sleep",
        message: "相框 Wi-Fi 已休眠，请打开手机蓝牙或短按相框按键唤醒",
      }
    }
  }
  if (code === 10002 || /timeout|timed out|超时|未发现/i.test(raw)) {
    return {
      code: "frame_sleep",
      message: "未联系到相框，可能已休眠；请短按相框按键唤醒后重试",
    }
  }
  return {
    code: "unknown",
    message: userMessage(error, "未联系到相框，请检查手机蓝牙与相框电量后重试。"),
  }
}

function loadSessionApi() {
  return require("./session")
}

function readSavedFrame() {
  const saved = readStorage("lastFrame", null)
  return saved && typeof saved === "object" && (saved.deviceId || saved.identity) ? saved : null
}

function isWifiOnlySession(session) {
  return Boolean(session && session.link && session.link.kind === "wifi")
}

function isDegradedWifi(session, btAvailable) {
  if (!isWifiOnlySession(session)) return false
  if (btAvailable === false) return true
  if (session.wifiOrigin === "fallback") return true
  return Boolean(readSavedFrame()?.deviceId)
}

function createConnector(deps = {}) {
  const ws = deps.workspace || workspace
  const getSessionApi = deps.sessionApi || loadSessionApi
  const getSaved = deps.getSavedFrame || readSavedFrame
  const isDev = deps.isDevtools || isDevtools
  const schedule = deps.setTimeout || ((fn, ms) => setTimeout(fn, ms))
  const cancelTimer = deps.clearTimeout || ((id) => clearTimeout(id))
  const now = deps.now || (() => Date.now())
  const backoffTable = deps.backoffMs || BACKOFF_MS
  const btDebounceMs = deps.btDebounceMs ?? BT_RESTORE_DEBOUNCE_MS
  const appShowThrottleMs = deps.appShowThrottleMs ?? APP_SHOW_THROTTLE_MS

  const listeners = new Set()
  let background = false
  let started = false
  let epoch = 0
  let inflight = null
  let retryTimer = null
  let btTimer = null
  let adapterListener = null
  let lastAttemptAt = 0
  let lastFailAt = 0
  let failures = 0
  let wifiFailures = 0
  let btAvailable = true
  let manualOffline = false
  let upgrading = false
  let lastErrorCode = ""
  let lastErrorMessage = ""

  function clearRetryTimer() {
    if (retryTimer !== null) {
      cancelTimer(retryTimer)
      retryTimer = null
    }
  }

  function clearBtTimer() {
    if (btTimer !== null) {
      cancelTimer(btTimer)
      btTimer = null
    }
  }

  function computePhase() {
    const session = ws.current()
    if (session) {
      if (session.link && session.link.kind === "bluetooth") {
        if (session.upgrading) return "ble_ready"
        if (session.link.connected === false) return btAvailable ? "offline" : "bt_off"
        return session.activeKind && session.activeKind() === "wifi" ? "ble_wifi" : "ble_ready"
      }
      if (isWifiOnlySession(session)) {
        return isDegradedWifi(session, btAvailable) ? "wifi_degraded" : "ble_wifi"
      }
    }
    if (manualOffline) return "manual_offline"
    if (inflight) return "connecting"
    if (!btAvailable) return "bt_off"
    if (failures >= backoffTable.length) return "paused"
    return "offline"
  }

  function buildState() {
    const session = ws.current()
    const phase = computePhase()
    const hasHistory = Boolean(getSaved())
    return {
      phase,
      connected: Boolean(session && !(session.link?.kind === "bluetooth" && session.link.connected === false)),
      connecting: Boolean(inflight) && !upgrading,
      upgrading,
      btAvailable,
      background,
      manualOffline,
      hasHistory,
      failures,
      wifiFailures,
      errorCode: lastErrorCode,
      errorMessage: lastErrorMessage,
      session,
      canRetry: Boolean(hasHistory && !inflight && !manualOffline),
    }
  }

  function emit() {
    const state = buildState()
    for (const listener of [...listeners]) {
      try { listener(state) } catch {}
    }
  }

  function setError(code, message) {
    lastErrorCode = code || ""
    lastErrorMessage = message || ""
  }

  function clearError() {
    lastErrorCode = ""
    lastErrorMessage = ""
  }

  function attachSessionOutcome(session) {
    if (!session || typeof session !== "object") return
    session.onRequestOutcome = (ok, error) => {
      if (ws.current() !== session || session.closed) return
      if (ok) {
        wifiFailures = 0
        if (lastErrorCode === "wifi_sleep") clearError()
        emit()
        return
      }
      noteRequestFailure(session, error)
    }
  }

  function noteRequestFailure(session, error) {
    if (!session || ws.current() !== session || session.closed) return
    if (session.upgrading || !error || error.cancelled) return
    if (isWifiOnlySession(session) && isNetworkOrTimeoutError(error)) {
      wifiFailures += 1
      if (wifiFailures >= MAX_WIFI_DEGRADED_FAILURES) {
        wifiFailures = 0
        const nextError = !btAvailable
          ? { code: "bt_off", message: "手机蓝牙已关闭且相框 Wi-Fi 已休眠，打开蓝牙后将自动重连" }
          : { code: "wifi_sleep", message: "相框 Wi-Fi 已休眠，请打开手机蓝牙或短按相框按键唤醒" }
        setError(nextError.code, nextError.message)
        ws.close()
        if (btAvailable && !manualOffline && failures < backoffTable.length) {
          scheduleAutoRetry("wifi-lost")
        }
        emit()
        return
      }
      const info = classifyConnectionError(error, { kind: "wifi", phase: computePhase(), btAvailable })
      setError(info.code, info.message)
      emit()
      return
    }
    if (isBluetoothOffError(error)) {
      handleAdapterState(false)
    }
  }

  function onSessionChanged(session) {
    if (session) {
      session.background = background
      manualOffline = false
      failures = 0
      wifiFailures = 0
      clearRetryTimer()
      if (!(isWifiOnlySession(session) && session.wifiOrigin === "fallback")) {
        clearError()
      }
      attachSessionOutcome(session)
    } else if (!manualOffline && !inflight && btAvailable && getSaved() &&
               !NON_RETRYABLE_ERROR_CODES.has(lastErrorCode)) {
      // 意外断链且蓝牙仍开启：由上层决定有限次指数退避。
      scheduleAutoRetry("unexpected-drop")
    }
    emit()
  }

  function scheduleAutoRetry(reason = "backoff") {
    clearRetryTimer()
    if (background || manualOffline || !btAvailable || ws.current() || inflight || !getSaved()) return
    if (failures >= backoffTable.length) {
      if (!lastErrorMessage) {
        setError("frame_sleep", "未联系到相框，请短按相框按键唤醒后点按状态重试")
      }
      emit()
      return
    }
    const waitMs = backoffTable[Math.min(failures, backoffTable.length - 1)]
    retryTimer = schedule(() => {
      retryTimer = null
      if (background || manualOffline || !btAvailable || ws.current() || inflight || !getSaved()) return
      reconnect(reason)
    }, waitMs)
  }

  function resetLimit() {
    failures = 0
    clearRetryTimer()
    if (lastErrorCode === "frame_sleep" || lastErrorCode === "wifi_sleep" || lastErrorCode === "unknown") {
      clearError()
    }
    emit()
  }

  function setManualOffline(flag) {
    manualOffline = Boolean(flag)
    clearRetryTimer()
    clearBtTimer()
    if (manualOffline) {
      epoch += 1
      inflight = null
      upgrading = false
      clearError()
      ws.close()
    }
    emit()
  }

  function canFallbackToWifi(reason) {
    if (!btAvailable) return false
    // 只有用户显式点击重试/启动探活且蓝牙不可达时，才允许临时进入显式降级 Wi-Fi。
    return reason === "manual" || reason === "status-tap" || reason === "launch" || reason === "gallery-retry"
  }

  async function probeSession(create, saved, myEpoch) {
    let next = null
    try {
      next = create()
      if (saved?.identity) next.expectedIdentity = saved.identity
      const isBle = next.link && next.link.kind === "bluetooth"
      const status = await withTimeout(
        next.status(isBle ? BLE_STATUS_TIMEOUT_MS : WIFI_STATUS_TIMEOUT_MS),
        isBle ? BLE_CONNECT_TIMEOUT_MS : WIFI_CONNECT_TIMEOUT_MS,
        isBle ? "连接超时，请靠近相框后重试" : "相框 Wi-Fi 未响应",
      )
      if (myEpoch !== epoch) {
        await next.close?.().catch(() => {})
        return { stale: true, session: null, error: null }
      }
      if (saved?.identity && status?.identity !== saved.identity) {
        throw new Error("设备不匹配")
      }
      return { stale: false, session: next, error: null }
    } catch (error) {
      if (next) await next.close?.().catch(() => {})
      return { stale: myEpoch !== epoch, session: null, error }
    }
  }

  /**
   * 尝试从纯 Wi-Fi 降级态无缝升级回 BLE 主控通道。
   * 仅同一台相框且完整存储快照一致时复用原会话缓存。
   * 升级失败时保留当前仍可用的 Wi-Fi 会话不破坏用户浏览。
   */
  function tryUpgradeToBle(reason = "bt-on") {
    const existing = ws.current()
    const saved = getSaved()
    if (!isWifiOnlySession(existing) || existing.upgrading || !saved?.deviceId || !saved.identity ||
        saved.identity !== existing.identity || !btAvailable || manualOffline) {
      return Promise.resolve(false)
    }
    if (inflight) return inflight
    const myEpoch = (epoch += 1)
    const api = getSessionApi()
    upgrading = true
    emit()
    const task = (async () => {
      try {
        const result = await probeSession(() => api.FrameSession.bluetooth(saved), saved, myEpoch)
        if (result.stale) return false
        if (!result.session) {
          if (isBluetoothOffError(result.error)) {
            btAvailable = false
            setError("bt_off", "手机蓝牙已关闭，打开后将自动重连")
          }
          return false
        }
        const current = ws.current()
        if (current !== existing || existing.closed || existing.upgrading) {
          await result.session.close?.().catch(() => {})
          return false
        }
        if (existing.readState && existing.lastStatus?.mounted && result.session.lastStatus?.mounted &&
            isFreshStorage(storageSnapshot(existing.lastStatus), result.session.lastStatus)) {
          result.session.readState = existing.readState
        }
        clearError()
        failures = 0
        wifiFailures = 0
        ws.open(result.session)
        return true
      } finally {
        if (myEpoch === epoch) {
          upgrading = false
          inflight = null
          emit()
        }
      }
    })()
    inflight = task
    return task
  }

  function cancelPending() {
    clearRetryTimer()
    clearBtTimer()
    epoch += 1
    inflight = null
    upgrading = false
  }

  function connectDevice(device, options = {}) {
    if (!device) {
      return Promise.resolve({ ok: false, stale: false, session: null, error: new Error("设备无效") })
    }
    clearRetryTimer()
    clearBtTimer()
    manualOffline = false
    failures = 0
    wifiFailures = 0
    const myEpoch = (epoch += 1)
    const api = getSessionApi()
    const shouldAccept = typeof options.shouldAccept === "function" ? options.shouldAccept : () => true
    const task = (async () => {
      try {
        const result = await probeSession(() => api.FrameSession.bluetooth(device), null, myEpoch)
        if (result.stale || myEpoch !== epoch) return { ok: false, stale: true, session: null, error: null }
        if (!result.session) {
          if (shouldAccept()) {
            if (isBluetoothOffError(result.error)) {
              btAvailable = false
              setError("bt_off", "手机蓝牙已关闭，打开后将自动重连")
            } else {
              const info = classifyConnectionError(result.error, { kind: "bluetooth", btAvailable })
              setError(info.code, info.message)
            }
          }
          return { ok: false, stale: false, session: null, error: result.error }
        }
        if (!shouldAccept()) {
          await result.session.close?.().catch(() => {})
          return { ok: false, stale: true, session: null, error: null }
        }
        clearError()
        ws.open(result.session)
        return { ok: true, stale: false, session: result.session, error: null }
      } finally {
        if (myEpoch === epoch) {
          inflight = null
          upgrading = false
          emit()
        }
      }
    })()
    inflight = task
    upgrading = false
    emit()
    return task
  }

  function reconnect(reason = "manual") {
    const isManual = reason === "manual" || reason === "status-tap" || reason === "gallery-retry"
    const existing = ws.current()
    if (existing) {
      if (isWifiOnlySession(existing) && btAvailable && (isManual || reason === "bt-on")) {
        return tryUpgradeToBle(reason)
      }
      return Promise.resolve(true)
    }
    if (inflight) return inflight
    const saved = getSaved()
    if (!saved) {
      if (isManual) setError("no_device", "尚未配对相框，请先在首页连接设备")
      emit()
      return Promise.resolve(false)
    }
    if (manualOffline && !isManual) return Promise.resolve(false)
    if (isManual) {
      manualOffline = false
      failures = 0
      clearRetryTimer()
      clearError()
    } else if (failures >= backoffTable.length) {
      emit()
      return Promise.resolve(false)
    }

    const api = getSessionApi()
    const address = api.rememberedAddress ? api.rememberedAddress(saved.identity) : ""
    const targets = []
    if (saved.deviceId && btAvailable) {
      targets.push({ kind: "bluetooth", create: () => api.FrameSession.bluetooth(saved) })
    }
    if (saved.identity && address && (canFallbackToWifi(reason) || (!btAvailable && isManual))) {
      targets.push({
        kind: "wifi",
        create: () => {
          const s = api.FrameSession.wifi(address)
          s.wifiOrigin = "fallback"
          return s
        },
      })
    }
    if (!targets.length) {
      if (!btAvailable) setError("bt_off", "手机蓝牙已关闭，打开后将自动重连")
      emit()
      return Promise.resolve(false)
    }

    const myEpoch = (epoch += 1)
    lastAttemptAt = now()
    clearRetryTimer()
    const task = (async () => {
      let lastErr = null
      let lastKind = targets[0].kind
      let shouldSchedule = false
      try {
        for (const target of targets) {
          if (myEpoch !== epoch || ws.current()) return Boolean(ws.current())
          lastKind = target.kind
          const result = await probeSession(target.create, saved, myEpoch)
          if (result.stale || myEpoch !== epoch) return false
          if (result.session) {
            failures = 0
            wifiFailures = 0
            if (target.kind === "wifi") {
              ws.open(result.session)
              setError(
                btAvailable ? "wifi_degraded" : "bt_off",
                btAvailable
                  ? "蓝牙暂不可用，当前仅局域网连接；相框休眠后需蓝牙或按键唤醒"
                  : "手机蓝牙已关闭，当前仅局域网连接；打开蓝牙后自动恢复",
              )
              emit()
            } else {
              clearError()
              ws.open(result.session)
            }
            return true
          }
          lastErr = result.error
          if (isBluetoothOffError(lastErr)) {
            btAvailable = false
            // 非手动触发时立即停止，不静默降级为纯 Wi-Fi。
            if (!isManual) break
          }
        }
        if (myEpoch !== epoch) return false
        lastFailAt = now()
        if (!isBluetoothOffError(lastErr) && btAvailable) failures += 1
        const info = classifyConnectionError(lastErr, { kind: lastKind, btAvailable })
        setError(info.code, info.message)
        shouldSchedule = !manualOffline && btAvailable && failures < backoffTable.length && reason !== "launch"
        return false
      } finally {
        if (myEpoch === epoch) {
          inflight = null
          if (shouldSchedule) scheduleAutoRetry("backoff")
          emit()
        }
      }
    })()
    inflight = task
    emit()
    return task
  }

  function handleAdapterState(available) {
    const next = Boolean(available)
    if (next === btAvailable) return
    btAvailable = next
    clearBtTimer()
    if (!next) {
      clearRetryTimer()
      const current = ws.current()
      if (current && current.link && current.link.kind === "bluetooth" && !current.upgrading) {
        epoch += 1
        inflight = null
        upgrading = false
        setError("bt_off", "手机蓝牙已关闭，打开后将自动重连")
        ws.close()
      } else if (isWifiOnlySession(current)) {
        setError("bt_off", "手机蓝牙已关闭，当前仅局域网连接；打开蓝牙后自动恢复")
      } else {
        epoch += 1
        inflight = null
        upgrading = false
        setError("bt_off", "手机蓝牙已关闭，打开后将自动重连")
      }
      emit()
      return
    }
    // 蓝牙重新打开：防抖 800ms 后自动单次恢复或升级回 BLE。
    emit()
    if (background || manualOffline || !getSaved()) return
    btTimer = schedule(() => {
      btTimer = null
      if (!btAvailable || manualOffline) return
      const current = ws.current()
      if (isWifiOnlySession(current)) {
        tryUpgradeToBle("bt-on")
      } else if (!current && !inflight) {
        failures = 0
        reconnect("bt-on")
      }
    }, btDebounceMs)
  }

  /** 隐藏后停掉自动重试与保活，正在传输的请求由原会话收尾。 */
  function onAppHide() {
    background = true
    clearRetryTimer()
    clearBtTimer()
    const session = ws.current()
    if (session) session.background = true
    emit()
  }

  function onAppShow() {
    if (background) {
      background = false
      const session = ws.current()
      if (session) {
        session.background = false
        // 从后台返回时刷新可见页，避免继续展示挂起前的电量和刷新状态。
        if (!session.upgrading && session.onStatusHint) session.onStatusHint()
      }
      emit()
    }
    if (!btAvailable && typeof wx !== "undefined" && !isDev() && typeof wx.getBluetoothAdapterState === "function") {
      wx.getBluetoothAdapterState({
        success: (res) => {
          if (res && typeof res.available === "boolean") handleAdapterState(res.available)
        },
        fail: () => {},
      })
      return
    }
    if (manualOffline || !btAvailable || !getSaved()) return
    const current = ws.current()
    if (isWifiOnlySession(current)) {
      if (now() - lastAttemptAt >= appShowThrottleMs) tryUpgradeToBle("app-show")
      return
    }
    if (current || inflight) return
    if (now() - lastFailAt < appShowThrottleMs) return
    failures = 0
    reconnect("app-show")
  }

  function start() {
    if (started) return
    started = true
    if (typeof ws.attachConnector === "function") {
      ws.attachConnector({ onSessionChanged })
    }
    if (typeof wx !== "undefined" && !isDev()) {
      if (typeof wx.onBluetoothAdapterStateChange === "function") {
        adapterListener = (res) => handleAdapterState(res && res.available)
        wx.onBluetoothAdapterStateChange(adapterListener)
      }
      if (typeof wx.getBluetoothAdapterState === "function") {
        wx.getBluetoothAdapterState({
          success: (res) => {
            if (res && typeof res.available === "boolean") handleAdapterState(res.available)
          },
          fail: () => {},
        })
      }
    }
    emit()
  }

  function stop() {
    started = false
    clearRetryTimer()
    clearBtTimer()
    if (adapterListener && typeof wx !== "undefined" && typeof wx.offBluetoothAdapterStateChange === "function") {
      wx.offBluetoothAdapterStateChange(adapterListener)
    }
    adapterListener = null
  }

  function subscribe(listener) {
    listeners.add(listener)
    try { listener(buildState()) } catch {}
    return () => listeners.delete(listener)
  }

  return {
    start,
    stop,
    subscribe,
    getState: buildState,
    reconnect,
    connectDevice,
    cancelPending,
    tryUpgradeToBle,
    resetLimit,
    setManualOffline,
    noteRequestFailure,
    handleAdapterState,
    onAppShow,
    onAppHide,
    onSessionChanged,
    classifyConnectionError,
    isNetworkOrTimeoutError,
  }
}

const connector = createConnector()

module.exports = {
  ...connector,
  createConnector,
  classifyConnectionError,
  isNetworkOrTimeoutError,
  isBluetoothOffError,
  BACKOFF_MS,
  MAX_AUTO_RETRIES,
  MAX_WIFI_DEGRADED_FAILURES,
}
