const test = require("node:test")
const assert = require("node:assert/strict")
const {
  createConnector,
  classifyConnectionError,
  MAX_AUTO_RETRIES,
} = require("../miniprogram/frame/connector")

function makeWorkspace() {
  let current = null
  const hook = { onSessionChanged: null }
  const history = []
  return {
    history,
    attachConnector(h) { hook.onSessionChanged = h.onSessionChanged },
    current: () => current,
    open(next) {
      if (current && current !== next && current.close) current.close()
      current = next
      history.push({ action: "open", kind: next?.link?.kind || null })
      if (hook.onSessionChanged) hook.onSessionChanged(next)
    },
    close() {
      if (current && current.close) current.close()
      current = null
      history.push({ action: "close" })
      if (hook.onSessionChanged) hook.onSessionChanged(null)
    },
  }
}

function makeSession(kind, options = {}) {
  let closed = false
  return {
    link: { kind, connected: true, host: kind === "wifi" ? "192.168.1.100" : "127.0.0.1", deviceId: options.deviceId || "AA:BB:CC:DD:EE:02" },
    identity: options.identity || "aa:bb:cc:dd:ee:00",
    readState: options.readState || { marker: kind },
    lastStatus: { identity: options.identity || "aa:bb:cc:dd:ee:00", mounted: true, card_id: 10,
      storage_generation: 1, gallery_version: 3, usb_revision: 1, factory_reset_epoch: 1, ...options.status },
    wifiOrigin: options.wifiOrigin || (kind === "wifi" ? "manual" : ""),
    upgrading: false,
    onRequestOutcome: null,
    get closed() { return closed },
    activeKind() { return kind },
    async status() {
      if (options.statusFn) return options.statusFn()
      return this.lastStatus
    },
    async close() {
      closed = true
      if (options.onClose) options.onClose()
    },
  }
}

function makeFakeClock() {
  let time = 10000
  let nextId = 1
  const timers = new Map()
  return {
    now: () => time,
    setTimeout(fn, ms) {
      const id = nextId++
      timers.set(id, { fn, at: time + ms, ms })
      return id
    },
    clearTimeout(id) {
      timers.delete(id)
    },
    async advance(ms) {
      time += ms
      const due = [...timers.entries()].filter(([, t]) => t.at <= time).sort((a, b) => a[1].at - b[1].at)
      for (const [id, t] of due) {
        if (!timers.has(id)) continue
        timers.delete(id)
        t.fn()
        await new Promise((r) => setImmediate(r))
      }
    },
    pendingDelays: () => [...timers.values()].map((t) => t.ms),
  }
}

test("关闭手机蓝牙时断开 BLE 且不静默降级到纯 Wi-Fi", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  let wifiProbes = 0
  const conn = createConnector({
    workspace: ws,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isDevtools: () => true,
    getSavedFrame: () => ({ deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00" }),
    sessionApi: () => ({
      rememberedAddress: () => "192.168.1.100",
      FrameSession: {
        bluetooth: () => makeSession("bluetooth"),
        wifi: () => { wifiProbes += 1; return makeSession("wifi") },
      },
    }),
  })
  conn.start()
  const ble = makeSession("bluetooth")
  ws.open(ble)
  assert.equal(conn.getState().phase, "ble_ready")

  conn.handleAdapterState(false)
  await clock.advance(20000)
  assert.equal(ws.current(), null)
  assert.equal(ble.closed, true)
  assert.equal(conn.getState().phase, "bt_off")
  assert.equal(wifiProbes, 0, "must not silently fall back to pure Wi-Fi when BT turns off")
})

test("纯 Wi-Fi 降级态在蓝牙重新打开后无缝升回 BLE 并保留 readState", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  const sharedReadState = { cache: new Map([["pictures:sd:", "cached-list"]]) }
  const wifi = makeSession("wifi", { wifiOrigin: "fallback", readState: sharedReadState })
  const conn = createConnector({
    workspace: ws,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    btDebounceMs: 800,
    isDevtools: () => true,
    getSavedFrame: () => ({ deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00" }),
    sessionApi: () => ({
      rememberedAddress: () => "192.168.1.100",
      FrameSession: {
        bluetooth: () => makeSession("bluetooth"),
        wifi: () => wifi,
      },
    }),
  })
  conn.start()
  ws.open(wifi)
  conn.handleAdapterState(false)
  assert.equal(conn.getState().phase, "wifi_degraded")
  assert.equal(conn.getState().btAvailable, false)

  conn.handleAdapterState(true)
  // 防抖窗口内尚未发起切换
  assert.equal(ws.current().link.kind, "wifi")
  await clock.advance(850)
  assert.equal(ws.current().link.kind, "bluetooth")
  assert.equal(ws.current().readState, sharedReadState)
  assert.equal(wifi.closed, true)
  assert.equal(conn.getState().phase, "ble_ready")
  assert.equal(conn.getState().errorCode, "")
})

test("从 Wi-Fi 升回蓝牙时核对目标身份和全部存储代次", async () => {
  for (const status of [{ card_id: 11 }, { gallery_version: 4 }, { storage_generation: 2 },
    { usb_revision: 2 }, { factory_reset_epoch: 2 }, { mounted: false }, { card_id: undefined }]) {
    const ws = makeWorkspace()
    const wifi = makeSession("wifi")
    const ble = makeSession("bluetooth", { status })
    ws.open(wifi)
    const conn = createConnector({
      workspace: ws,
      getSavedFrame: () => ({ identity: wifi.identity, deviceId: ble.link.deviceId }),
      sessionApi: () => ({ FrameSession: { bluetooth: () => ble } }),
    })
    assert.equal(await conn.tryUpgradeToBle(), true)
    assert.equal(ws.current(), ble)
    assert.notEqual(ble.readState, wifi.readState)
  }
  const ws = makeWorkspace()
  const wifi = makeSession("wifi")
  ws.open(wifi)
  const conn = createConnector({
    workspace: ws,
    getSavedFrame: () => ({ identity: "bb:bb:bb:bb:bb:00", deviceId: "bb:bb:bb:bb:bb:02" }),
    sessionApi: () => assert.fail("不应连接上一次保存的其他设备"),
  })
  assert.equal(await conn.tryUpgradeToBle(), false)
  assert.equal(ws.current(), wifi)
})

test("局域网 OTA 期间拒绝蓝牙接管，包含蓝牙探测先开始的竞态", async () => {
  const ws = makeWorkspace()
  const wifi = makeSession("wifi")
  let finish
  const ble = makeSession("bluetooth", { statusFn: () => new Promise(resolve => { finish = resolve }) })
  const conn = createConnector({
    workspace: ws,
    getSavedFrame: () => ({ identity: wifi.identity, deviceId: ble.link.deviceId }),
    sessionApi: () => ({ FrameSession: { bluetooth: () => ble } }),
  })
  ws.open(wifi)
  wifi.upgrading = true
  assert.equal(await conn.tryUpgradeToBle(), false)
  assert.equal(finish, undefined)
  wifi.upgrading = false
  const pending = conn.tryUpgradeToBle()
  wifi.upgrading = true
  finish(ble.lastStatus)
  assert.equal(await pending, false)
  assert.equal(ble.closed, true)
  assert.equal(ws.current(), wifi)
  assert.equal(wifi.closed, false)
})

test("纯 Wi-Fi 降级态连续 2 次超时快退并清理死会话，单次成功会重置计数", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  const wifi = makeSession("wifi", { wifiOrigin: "fallback" })
  const conn = createConnector({
    workspace: ws,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isDevtools: () => true,
    getSavedFrame: () => ({ deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00" }),
    sessionApi: () => ({
      rememberedAddress: () => "192.168.1.100",
      FrameSession: {
        bluetooth: () => makeSession("bluetooth", { statusFn: async () => { throw new Error("timeout") } }),
        wifi: () => wifi,
      },
    }),
  })
  conn.start()
  ws.open(wifi)

  wifi.onRequestOutcome(false, new Error("request:fail timeout"))
  assert.equal(ws.current(), wifi, "first transient failure should not tear down yet")
  wifi.onRequestOutcome(true)
  assert.equal(conn.getState().wifiFailures, 0)

  wifi.onRequestOutcome(false, new Error("request:fail timeout"))
  wifi.onRequestOutcome(false, new Error("request:fail timeout"))
  assert.equal(ws.current(), null, "two consecutive failures must tear down dead Wi-Fi session")
  assert.equal(conn.getState().errorCode, "wifi_sleep")
  assert.match(conn.getState().errorMessage, /休眠/)
})

test("自动重连按指数退避最多 3 次后进入 paused 停止风暴", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  let attempts = 0
  const conn = createConnector({
    workspace: ws,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    backoffMs: [1500, 4000, 10000],
    isDevtools: () => true,
    getSavedFrame: () => ({ deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00" }),
    sessionApi: () => ({
      rememberedAddress: () => "",
      FrameSession: {
        bluetooth: () => makeSession("bluetooth", {
          statusFn: async () => { attempts += 1; throw new Error("timeout") },
        }),
        wifi: () => makeSession("wifi"),
      },
    }),
  })
  conn.start()
  await conn.reconnect("backoff")
  assert.equal(attempts, 1)
  assert.deepEqual(clock.pendingDelays(), [4000])

  await clock.advance(4000)
  assert.equal(attempts, 2)
  assert.deepEqual(clock.pendingDelays(), [10000])

  await clock.advance(10000)
  assert.equal(attempts, MAX_AUTO_RETRIES)
  assert.equal(conn.getState().phase, "paused")
  assert.deepEqual(clock.pendingDelays(), [])

  await clock.advance(60000)
  assert.equal(attempts, MAX_AUTO_RETRIES, "must not retry after hitting limit")
})

test("后台重连返回时即使新会话已断开，也不能重开旧设备", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  let finish
  const a = makeSession("bluetooth", { statusFn: () => new Promise(resolve => { finish = resolve }) })
  const b = makeSession("wifi", { identity: "aa:bb:cc:dd:ee:10" })
  const conn = createConnector({
    workspace: ws,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getSavedFrame: () => ({ deviceId: a.link.deviceId, identity: a.identity }),
    sessionApi: () => ({ FrameSession: { bluetooth: () => a } }),
  })
  conn.start()
  const pending = conn.reconnect("backoff")
  ws.open(b)
  const busy = conn.getState().connecting
  ws.close()
  finish(a.lastStatus)
  assert.equal(await pending, false)
  assert.equal(busy, false)
  assert.equal(ws.current(), null)
  assert.equal(a.closed, true)
  assert.deepEqual(clock.pendingDelays(), [1500])
})

test("手动选择另一台蓝牙相框后，旧探测失败不能下线新会话或安排重试", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  let fail
  const a = makeSession("bluetooth", { statusFn: () => new Promise((_, reject) => { fail = reject }) })
  const b = makeSession("bluetooth", { identity: "aa:bb:cc:dd:ee:10", deviceId: "AA:BB:CC:DD:EE:12" })
  const conn = createConnector({
    workspace: ws,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getSavedFrame: () => ({ deviceId: a.link.deviceId, identity: a.identity }),
    sessionApi: () => ({ FrameSession: { bluetooth: device => device.deviceId === a.link.deviceId ? a : b } }),
  })
  conn.start()
  const pending = conn.reconnect("backoff")
  assert.equal((await conn.connectDevice(b.link)).session, b)
  fail({ errCode: 10001 })
  assert.equal(await pending, false)
  assert.equal(ws.current(), b)
  assert.equal(a.closed, true)
  assert.equal(b.closed, false)
  assert.equal(conn.getState().btAvailable, true)
  assert.equal(conn.getState().errorCode, "")
  assert.deepEqual(clock.pendingDelays(), [])
})

test("主动离线屏蔽自动重连，手动重连恢复；迟到探测必须关闭", async () => {
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  let resolveSlow = null
  let slowSession = null
  const conn = createConnector({
    workspace: ws,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    isDevtools: () => true,
    getSavedFrame: () => ({ deviceId: "AA:BB:CC:DD:EE:02", identity: "aa:bb:cc:dd:ee:00" }),
    sessionApi: () => ({
      rememberedAddress: () => "",
      FrameSession: {
        bluetooth: () => {
          slowSession = makeSession("bluetooth", {
            statusFn: () => new Promise((resolve) => { resolveSlow = () => resolve({ identity: "aa:bb:cc:dd:ee:00" }) }),
          })
          return slowSession
        },
        wifi: () => makeSession("wifi"),
      },
    }),
  })
  conn.start()
  const p1 = conn.reconnect("manual")
  const p2 = conn.reconnect("status-tap")
  assert.equal(p1, p2, "concurrent reconnects must share one single-flight promise")

  // 在探测返回前用户切换为离线模式，迟到的会话必须被销毁。
  conn.setManualOffline(true)
  resolveSlow()
  await p1
  assert.equal(ws.current(), null)
  assert.equal(slowSession.closed, true)
  assert.equal(conn.getState().phase, "manual_offline")

  conn.handleAdapterState(false)
  conn.handleAdapterState(true)
  await clock.advance(5000)
  assert.equal(ws.current(), null, "manual offline must ignore bt-on auto reconnect")
})

test("classifyConnectionError 准确区分常见连接失败原因", () => {
  assert.equal(classifyConnectionError({ errCode: 10001 }).code, "bt_off")
  assert.equal(classifyConnectionError(new Error("auth deny")).code, "bt_auth")
  assert.equal(classifyConnectionError(new Error("location off")).code, "location_off")
  assert.equal(classifyConnectionError(new Error("request:fail timeout"), { kind: "wifi" }).code, "wifi_sleep")
  assert.equal(classifyConnectionError({ errCode: 10002 }).code, "frame_sleep")
  assert.equal(classifyConnectionError(new Error("Could not pair")).code, "bt_stale_pair")
  assert.equal(classifyConnectionError(new Error("设备不匹配")).code, "mismatch")
})

test("进入后台暂停心跳和自动重连，回到前台重新同步电量", async () => {
  const { FrameSession } = require("../miniprogram/frame/session")
  const ws = makeWorkspace()
  const clock = makeFakeClock()
  const conn = createConnector({
    workspace: ws,
    getSavedFrame: () => ({ identity: "A", deviceId: "B" }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    isDevtools: () => true,
  })
  const session = new FrameSession({ kind: "bluetooth", connected: true, close() {} })
  let hints = 0
  session.onStatusHint = () => { hints++ }
  conn.start()
  ws.open(session)
  conn.onAppHide()
  assert.equal(session.link.pauseKeepalive(), true)
  conn.onAppShow()
  assert.equal(session.link.pauseKeepalive(), false)
  assert.equal(hints, 1)
  conn.onAppHide()
  ws.close()
  conn.handleAdapterState(false)
  conn.handleAdapterState(true)
  assert.deepEqual(clock.pendingDelays(), [])
  conn.stop()
})
