/**
 * 共享 Wi-Fi 配网表单逻辑（connect 页与 firmware 设置页共用）。
 * 内置 wifiToken 与 session 一致性守卫，避免 pollWifi 在关闭弹窗或切页后写入脏状态。
 */

const { userMessage } = require("./errors")

function bumpWifiToken(page) {
  const next = (page.wifiToken || 0) + 1
  page.wifiToken = next
  return next
}

function resetWifiDraftPatch(ssid = "") {
  return {
    showPassword: false,
    wifiSsid: ssid,
    wifiPassword: "",
    wifiError: "",
    wifiMessage: "",
  }
}

/**
 * 校验并提交 Wi-Fi 凭据，随后轮询连接结果；每一步均校验 token 与 session 是否仍有效。
 * @param {object} page 页面实例
 * @param {{
 *   workspace: object,
 *   ssid: string,
 *   password: string,
 *   onStatus?: (status: object) => void,
 *   onConnected?: (status: object, ssid: string) => void,
 *   onBefore?: () => void,
 *   onAfter?: () => void,
 *   timeoutMs?: number,
 * }} options
 */
async function submitWifiForm(page, options) {
  const { wifiFailure, validationError, pollWifi } = options.wifiApi || require("./wifi")
  const ws = options.workspace
  const session = ws.current()
  if (!session || session.link.kind !== "bluetooth" || page.data.wifiBusy) return false
  const ssid = String(options.ssid || "").trim()
  const password = String(options.password || "")
  const invalid = validationError(ssid, password)
  if (invalid) {
    page.setData({ wifiError: invalid })
    return false
  }
  const token = bumpWifiToken(page)
  const isCurrent = () => token === page.wifiToken && session === ws.current()
  page.setData({ wifiBusy: true, wifiError: "", wifiMessage: "正在保存…" })
  if (typeof options.onBefore === "function") options.onBefore()
  try {
    await session.configureWifi(ssid, password)
    if (!isCurrent()) return false
    page.setData({ wifiMessage: "已保存，相框正在连接…", wifiError: "" })
    let lastStatus = null
    const status = await pollWifi(
      session,
      (next) => {
        if (!isCurrent()) return
        lastStatus = next
        if (typeof options.onStatus === "function") options.onStatus(next)
      },
      { cancelled: () => !isCurrent(), timeoutMs: options.timeoutMs },
    )
    if (!isCurrent()) return false
    if (status && status.connected && status.ip) {
      if (typeof options.onConnected === "function") options.onConnected(status, ssid)
      return true
    }
    page.setData({
      wifiMessage: "",
      wifiError: wifiFailure(status || lastStatus, { timedOut: !status }),
    })
    return false
  } catch (error) {
    if (token === page.wifiToken) {
      page.setData({ wifiError: userMessage(error, "保存 Wi-Fi 失败，请检查相框连接后重试。") })
    }
    return false
  } finally {
    if (token === page.wifiToken) {
      page.setData({ wifiBusy: false })
      if (typeof options.onAfter === "function") options.onAfter()
    }
  }
}

module.exports = { bumpWifiToken, resetWifiDraftPatch, submitWifiForm }
