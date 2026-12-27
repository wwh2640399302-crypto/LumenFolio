const workspace = require("../../frame/workspace")
const connector = require("../../frame/connector")
const { formatBattery, formatEnvironment } = require("../../frame/protocol")

Component({
  properties: {
    showEnvironment: { type: Boolean, value: true },
  },

  data: {
    connected: false,
    state: "offline",
    refreshing: false,
    connectionText: "未连接",
    hintText: "",
    hintScroll: false,
    batteryText: "",
    environmentText: "",
  },

  pageLifetimes: {
    show() {
      this.visible = true
      if (!this.unsubscribe) {
        this.unsubscribe = workspace.subscribe(() => {
          if (!this.visible) return
          const changed = this.observed !== workspace.current()
          this.syncFromSession()
          if (changed) this.start()
        })
      }
      if (!this.unsubscribeConn) {
        this.unsubscribeConn = connector.subscribe(() => {
          if (this.visible) this.syncFromSession()
        })
      }
      this.syncFromSession()
      this.start()
    },
    hide() {
      this.visible = false
      this.detachHints()
      if (this.unsubscribe) {
        this.unsubscribe()
        this.unsubscribe = null
      }
      if (this.unsubscribeConn) {
        this.unsubscribeConn()
        this.unsubscribeConn = null
      }
      this.stop()
    },
  },

  lifetimes: {
    attached() {
      // 首帧渲染前先对齐会话状态，避免新打开菜单页先闪一帧「未连接」。
      this.syncFromSession()
    },
    detached() {
      this.visible = false
      this.detachHints()
      if (this.unsubscribe) {
        this.unsubscribe()
        this.unsubscribe = null
      }
      if (this.unsubscribeConn) {
        this.unsubscribeConn()
        this.unsubscribeConn = null
      }
      this.stop()
    },
  },

  methods: {
    pollIntervalMs() {
      const session = workspace.current()
      const busy = session?.lastStatus?.display_state === "busy" || session?.lastStatus?.weather_busy
      if (session?.link?.statusNotify) {
        // 刷屏结束有独立通知，电池供电时只需低频复核，倒计时由页面本地更新。
        if (session.lastStatus?.charge === "idle") return busy ? 10000 : 180000
        return busy ? 3000 : 45000
      }
      if (busy) return 3000
      return session && session.activeKind() === "bluetooth" ? 10000 : 5000
    },

    scheduleNext(delayMs = this.pollIntervalMs()) {
      this.stop()
      if (!this.visible) return
      const generation = this.pollGeneration || 0
      this.timer = setTimeout(async () => {
        this.timer = null
        if (!this.visible || generation !== (this.pollGeneration || 0)) return
        await this.refresh(false)
        if (this.visible && generation === (this.pollGeneration || 0)) {
          this.scheduleNext()
        }
      }, Math.max(500, delayMs))
    },

    start() {
      this.stop()
      const generation = this.pollGeneration || 0
      const session = workspace.current()
      if (!session) return
      const interval = this.pollIntervalMs()
      const age = session.lastStatusAt ? Date.now() - session.lastStatusAt : Infinity
      if (age < interval) {
        this.scheduleNext(interval - age)
        return
      }
      this.refresh(false).finally(() => {
        if (this.visible && generation === (this.pollGeneration || 0)) {
          this.scheduleNext()
        }
      })
    },

    stop() {
      this.pollGeneration = (this.pollGeneration || 0) + 1
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
    },

    detachHints() {
      clearTimeout(this.hintTimer)
      this.hintTimer = null
      this.pendingHint = false
      if (this.observed && this.observed.onStatusHint === this.hint) this.observed.onStatusHint = null
      this.observed = null
    },

    describeState(session, conn) {
      if (!session) {
        if (conn.phase === "connecting") {
          return { connected: false, state: "refreshing", text: "正在连接…", hint: "正在唤醒并探测相框" }
        }
        if (conn.phase === "bt_off") {
          return { connected: false, state: "error", text: "蓝牙已关闭", hint: "打开手机蓝牙后自动重连" }
        }
        if (conn.phase === "paused") {
          return { connected: false, state: "error", text: "未连接 · 点按重试", hint: conn.errorMessage || "短按相框按键唤醒后重试" }
        }
        if (conn.phase === "manual_offline") {
          return { connected: false, state: "offline", text: "离线模式", hint: conn.hasHistory ? "点按重新连接相框" : "" }
        }
        return {
          connected: false,
          state: conn.errorMessage ? "error" : "offline",
          text: conn.hasHistory ? "未连接 · 点按重连" : "未连接",
          hint: conn.errorMessage || "",
        }
      }

      if (conn.phase === "wifi_degraded") {
        const btOff = !conn.btAvailable
        return {
          connected: true,
          state: session.statusError ? "error" : "degraded",
          text: btOff ? "仅 Wi-Fi（蓝牙已关）" : "仅 Wi-Fi（降级）",
          hint: btOff ? "打开蓝牙自动切回" : "点按尝试切回蓝牙",
        }
      }

      const kind = session.activeKind() === "bluetooth" ? "蓝牙" : "Wi-Fi"
      const linkDown = session.link.kind === "bluetooth" && session.link.connected === false
      const hasError = Boolean(session.statusError || linkDown)
      return {
        connected: !linkDown,
        state: hasError ? "error" : "online",
        text: hasError ? `${kind}异常` : `${kind}已连接`,
        hint: hasError ? "点按刷新或重连" : "",
      }
    },

    syncFromSession() {
      const session = workspace.current()
      const conn = connector.getState()
      if (this.observed !== session) {
        this.detachHints()
        if (session) {
          this.observed = session
          this.hint = () => {
            if (session.background) return
            if (this.hintTimer) return
            this.hintTimer = setTimeout(() => {
              this.hintTimer = null
              if (!this.visible || workspace.current() !== session) return
              const queueBusy = Boolean(session.link && session.link.queue && session.link.queue.pending > 0)
              if (this.polling || session.statusPending || session.prewarming || session.preparing ||
                  session.previewBusy > 0 || session.borrowingWifi > 0 || session.upgrading || queueBusy) {
                this.pendingHint = true
                return
              }
              this.pendingHint = false
              this.scheduleNext(500)
            }, 250)
          }
          session.onStatusHint = this.hint
        }
      }
      const view = this.describeState(session, conn)
      const last = session ? session.lastStatus : null
      const next = {
        connected: view.connected,
        state: view.state,
        refreshing: conn.phase === "connecting" || Boolean(this.data.refreshing && view.connected),
        connectionText: view.text,
        hintText: view.hint,
        hintScroll: Boolean(view.hint && view.hint.length > 12),
        batteryText: session ? formatBattery(last, true) : "",
        environmentText: session && last ? formatEnvironment(last) : "",
      }
      const patch = {}
      for (const key of Object.keys(next)) {
        if (this.data[key] !== next[key]) patch[key] = next[key]
      }
      if (Object.keys(patch).length > 0) this.setData(patch)
    },

    async tapStatus() {
      const session = workspace.current()
      const conn = connector.getState()
      if (!session) {
        if (conn.phase === "connecting") {
          wx.showToast({ title: "正在连接相框…", icon: "none" })
          return
        }
        if (conn.phase === "bt_off") {
          wx.showToast({ title: "请先打开手机蓝牙，开启后将自动重连", icon: "none" })
          return
        }
        if (!conn.hasHistory) {
          wx.switchTab({ url: "/pages/connect/index" })
          return
        }
        this.setData({ refreshing: true })
        try {
          const ok = await connector.reconnect("status-tap")
          if (!this.visible) return
          if (ok) {
            this.syncFromSession()
            this.start()
            wx.showToast({ title: "相框已连接", icon: "none" })
          } else {
            const next = connector.getState()
            wx.showToast({ title: next.errorMessage || "未联系到相框，请短按按键唤醒", icon: "none", duration: 2600 })
          }
        } finally {
          if (this.visible) {
            this.setData({ refreshing: false })
            this.syncFromSession()
          }
        }
        return
      }
      if (conn.phase === "wifi_degraded") {
        if (!conn.btAvailable) {
          wx.showToast({ title: "手机蓝牙已关闭，当前仅局域网连接", icon: "none" })
          this.refresh(true)
          return
        }
        this.setData({ refreshing: true })
        try {
          const upgraded = await connector.tryUpgradeToBle("status-tap")
          if (!this.visible) return
          if (upgraded) {
            wx.showToast({ title: "已切回蓝牙连接", icon: "none" })
            return
          }
          await this.refresh(true)
        } finally {
          if (this.visible) this.setData({ refreshing: false })
        }
        return
      }
      this.refresh(true)
    },

    async refresh(manual = false) {
      if (!this.visible) return
      const session = workspace.current()
      if (!session) {
        this.syncFromSession()
        return
      }
      if (session.upgrading || session.background) return
      // 蓝牙通道繁忙或正在切换局域网时跳过定时轮询，避免争抢 GATT 串行队列和射频时隙。
      const queueBusy = Boolean(session.link && session.link.queue && session.link.queue.pending > 0)
      if (!manual && (session.prewarming || session.preparing || session.previewBusy > 0 ||
          session.borrowingWifi > 0 || queueBusy)) return
      if (this.polling && !manual) return

      this.polling = true
      if (manual) this.setData({ refreshing: true })
      this.syncFromSession()
      try {
        await session.liveStatus(8000)
        if (!this.visible || workspace.current() !== session) return
        this.syncFromSession()
        if (manual) wx.showToast({ title: "状态已刷新", icon: "none" })
      } catch (error) {
        if (!this.visible || workspace.current() !== session) return
        this.syncFromSession()
        if (manual) {
          const next = connector.getState()
          wx.showToast({ title: next.errorMessage || "刷新失败，请稍后重试", icon: "none", duration: 2400 })
        }
      } finally {
        this.polling = false
        if (this.visible && this.data.refreshing) this.setData({ refreshing: false })
        if (this.visible && this.pendingHint && this.hint) {
          this.pendingHint = false
          this.scheduleNext(500)
        }
      }
    },
  },
})
