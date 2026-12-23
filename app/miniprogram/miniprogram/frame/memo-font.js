const { SONG_FAMILY } = require("./widget")

let loaded = false
let inflight = null

function loadFontFace(source) {
  return new Promise((resolve, reject) => {
    if (typeof wx === "undefined" || typeof wx.loadFontFace !== "function") {
      reject(new Error("当前环境不支持加载宋体字库"))
      return
    }
    wx.loadFontFace({
      global: true,
      family: SONG_FAMILY,
      source,
      scopes: ["webview", "native"],
      success: () => resolve(true),
      fail: (err) => reject(new Error(err?.errMsg || "宋体字库加载失败，请重试")),
    })
  })
}

/** 按需加载独立分包中的思源宋体（WOFF2），合并并发请求且失败后允许重试。 */
function ensureMemoSong() {
  if (loaded) return Promise.resolve(true)
  if (inflight) return inflight
  inflight = Promise.resolve()
    .then(() => require.async("../memo-font/song.js"))
    .then((mod) => {
      const base64 = typeof mod === "string" ? mod : mod?.default
      if (!base64) throw new Error("宋体字库分包无效")
      return loadFontFace(`url("data:font/woff2;base64,${base64}")`)
    })
    .then(() => {
      loaded = true
      return true
    })
    .catch((err) => {
      inflight = null
      throw err instanceof Error ? err : new Error("宋体字库加载失败，请重试")
    })
  return inflight
}

function isMemoSongReady() {
  return loaded
}

module.exports = { ensureMemoSong, isMemoSongReady }
