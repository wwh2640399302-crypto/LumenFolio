const { clearAllThumbCaches, forgetDeviceThumbs } = require("./thumb")
const { forgetAddress } = require("./address-book")
const { forgetGallery } = require("./gallery-cache")
const { readStorage, removeStorage, writeStorage } = require("./storage")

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
    try {
      for (const key of wx.getStorageInfoSync().keys || []) {
        if (key.startsWith("lf-draft:" + targetIdentity + "/")) removeStorage(key)
      }
    } catch {}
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
  const epoch = readStorage(resetEpochKey(identity), 0)
  return Number.isInteger(epoch) && epoch > 0 && epoch <= 0xffffffff ? epoch : 0
}

/** @brief 提交回执与重连状态共用同一代次。迟到的回包不能清掉新建清单或回退水位。 */
function applyResetEpoch(identity, epoch) {
  if (!identity || !Number.isInteger(epoch) || epoch <= 0 || epoch > 0xffffffff ||
      epoch <= handledResetEpoch(identity)) return false
  clearMiniProgramCaches({ preserveResetEpochs: true, targetIdentity: identity })
  writeStorage(resetEpochKey(identity), epoch)
  return true
}

module.exports = { clearMiniProgramCaches, applyResetEpoch }
