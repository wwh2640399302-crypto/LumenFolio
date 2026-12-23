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

/** 按需并行加载双分包中的思源宋体（WOFF2，覆盖 GB2312），合并并发请求且失败后允许重试。 */
function ensureMemoSong() {
  if (loaded) return Promise.resolve(true)
  if (inflight) return inflight
  inflight = Promise.all([
    require.async("../memo-font-a/song.js"),
    require.async("../memo-font-b/song.js"),
  ])
    .then(([partA, partB]) => {
      const a = typeof partA === "string" ? partA : partA?.default
      const b = typeof partB === "string" ? partB : partB?.default
      if (!a || !b) throw new Error("宋体字库分包无效")
      return loadFontFace(`url("data:font/woff2;base64,${a}${b}")`)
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
