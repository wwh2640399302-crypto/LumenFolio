/** 安全的微信本地存储读写封装，避免存储异常或环境缺失导致页面中断。 */

function readStorage(key, fallback = null) {
  if (typeof wx === "undefined" || typeof wx.getStorageSync !== "function") return fallback
  try {
    const value = wx.getStorageSync(key)
    return value === undefined || value === "" ? fallback : value
  } catch {
    return fallback
  }
}

function writeStorage(key, value) {
  if (typeof wx === "undefined" || typeof wx.setStorageSync !== "function") return false
  try {
    wx.setStorageSync(key, value)
    return true
  } catch {
    return false
  }
}

function removeStorage(key) {
  if (typeof wx === "undefined" || typeof wx.removeStorageSync !== "function") return false
  try {
    wx.removeStorageSync(key)
    return true
  } catch {
    return false
  }
}

module.exports = { readStorage, writeStorage, removeStorage }
