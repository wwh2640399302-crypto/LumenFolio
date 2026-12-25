const { clearAllThumbCaches } = require("./thumb")

const KNOWN_KEYS = [
  "lastFrame",
  "lumenfolio-frame",
  "lumenfolio-frame-addresses",
  "lf-covers-v1",
  "lumenfolio-thumb-cache-v1",
  "lumenfolio-sim-url",
]

/** 恢复出厂后清空小程序本地状态，避免旧设备历史、图库和预览继续显示。 */
function clearMiniProgramCaches(options = {}) {
  const preserveResetEpochs = Boolean(options && options.preserveResetEpochs)
  const targetIdentity = options && typeof options.targetIdentity === "string" ? options.targetIdentity : ""
  const keys = new Set(KNOWN_KEYS)
  try {
    const info = wx.getStorageInfoSync && wx.getStorageInfoSync()
    for (const key of (info && info.keys) || []) keys.add(key)
  } catch {}
  for (const key of keys) {
    const name = String(key)
    if (preserveResetEpochs && name.startsWith("lumenfolio-reset-epoch-")) continue
    if (name === "lf-guide-seen") continue
    if (name.startsWith("lf-cover-tone-")) {
      if (!targetIdentity || name !== `lf-cover-tone-${targetIdentity}`) continue
    }
    try { wx.removeStorageSync(key) } catch {}
  }
  clearAllThumbCaches({ preserveActive: true })
}

function resetEpochKey(identity) {
  return "lumenfolio-reset-epoch-" + (identity || "global")
}

function handledResetEpoch(identity) {
  try {
    return Number(wx.getStorageSync(resetEpochKey(identity))) || 0
  } catch {
    return 0
  }
}

function rememberResetEpoch(identity, epoch) {
  try {
    wx.setStorageSync(resetEpochKey(identity), Number(epoch) || 0)
  } catch {}
}

module.exports = { clearMiniProgramCaches, handledResetEpoch, rememberResetEpoch }
