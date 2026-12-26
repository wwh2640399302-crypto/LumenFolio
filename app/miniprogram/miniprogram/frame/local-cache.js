const { clearAllThumbCaches, forgetDeviceThumbs } = require("./thumb")
const { forgetAddress } = require("./address-book")
const { forgetGallery } = require("./gallery-cache")
const { readStorage, removeStorage } = require("./storage")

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
  // 设备重置只影响对应的相框。身份缺失时跳过，避免误清其他设备。
  if (Object.prototype.hasOwnProperty.call(options, "targetIdentity")) {
    if (!targetIdentity) return
    const last = readStorage("lastFrame")
    if (last?.identity === targetIdentity) removeStorage("lastFrame")
    forgetAddress(targetIdentity)
    forgetGallery(targetIdentity)
    forgetDeviceThumbs(targetIdentity)
    removeStorage("lf-cover-tone-" + targetIdentity)
    if (!preserveResetEpochs) removeStorage(resetEpochKey(targetIdentity))
    return
  }
  require("./lan-auth").clearKeys()
  const keys = new Set(KNOWN_KEYS)
  try {
    const info = wx.getStorageInfoSync && wx.getStorageInfoSync()
    for (const key of (info && info.keys) || []) keys.add(key)
  } catch {}
  for (const key of keys) {
    const name = String(key)
    if (preserveResetEpochs && name.startsWith("lumenfolio-reset-epoch-")) continue
    if (name === "lf-guide-seen") continue
    if (name.startsWith("lf-cover-tone-")) continue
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
