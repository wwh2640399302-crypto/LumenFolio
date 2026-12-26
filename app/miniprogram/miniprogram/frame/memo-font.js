const { SONG_FAMILY } = require("./widget")

const TEMP_FONT_NAME = "lf-memo-song.woff2"
let loaded = false
let inflight = null
const listeners = new Set()

function notifyReady() {
  for (const fn of Array.from(listeners)) {
    try { fn() } catch {}
  }
}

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

function writeTempFont(base64) {
  return new Promise((resolve, reject) => {
    const userDir = typeof wx !== "undefined" && wx?.env?.USER_DATA_PATH
    const fs = typeof wx !== "undefined" && typeof wx.getFileSystemManager === "function"
      ? wx.getFileSystemManager()
      : null
    if (!userDir || !fs || typeof fs.writeFile !== "function") {
      reject(new Error("当前环境不支持写入本地字体文件"))
      return
    }
    const filePath = `${userDir}/${TEMP_FONT_NAME}`
    const options = {
      filePath,
      data: typeof wx.base64ToArrayBuffer === "function" ? wx.base64ToArrayBuffer(base64) : base64,
      success: () => resolve(filePath),
      fail: (err) => reject(new Error(err?.errMsg || "宋体字库临时文件写入失败")),
    }
    if (typeof wx.base64ToArrayBuffer !== "function") options.encoding = "base64"
    fs.writeFile(options)
  })
}

function cleanupTempFont() {
  const userDir = typeof wx !== "undefined" && wx?.env?.USER_DATA_PATH
  const fs = typeof wx !== "undefined" && typeof wx.getFileSystemManager === "function"
    ? wx.getFileSystemManager()
    : null
  if (!userDir || !fs || typeof fs.unlink !== "function") return
  try {
    fs.unlink({
      filePath: `${userDir}/${TEMP_FONT_NAME}`,
      fail() {},
    })
  } catch {}
}

function loadWithFallback(base64) {
  return loadFontFace(`url("data:font/woff2;base64,${base64}")`)
    .then((res) => {
      cleanupTempFont()
      return res
    })
    .catch(async (primaryError) => {
      let filePath = ""
      try {
        filePath = await writeTempFont(base64)
      } catch {
        throw primaryError
      }
      const ok = await loadFontFace(`url("${filePath}")`)
      // 已成功注册到字体引擎后回收临时文件，避免长期挤占小程序 10 MB 本地配额。
      cleanupTempFont()
      return ok
    })
}

/** 按需并行加载双分包中的思源宋体（WOFF2，覆盖 GB2312），合并并发请求且失败后允许重试。 */
function ensureMemoSong() {
  if (loaded) return Promise.resolve(true)
  if (inflight) return inflight
  if (typeof require.async !== "function") {
    return Promise.reject(new Error("当前环境不支持按需加载宋体字库"))
  }
  inflight = Promise.all([
    require.async("../memo-font-a/song.js"),
    require.async("../memo-font-b/song.js"),
  ])
    .then(([partA, partB]) => {
      const a = typeof partA === "string" ? partA : partA?.default
      const b = typeof partB === "string" ? partB : partB?.default
      if (!a || !b) throw new Error("宋体字库分包无效")
      return loadWithFallback(`${a}${b}`)
    })
    .then(() => {
      loaded = true
      notifyReady()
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

function requestMemoSong() {
  if (loaded) return Promise.resolve(true)
  return ensureMemoSong().catch(() => false)
}

function subscribeMemoSong(page) {
  if (!page || typeof page.setData !== "function") return () => {}
  if (Boolean(page.data && page.data.songReady) !== loaded) page.setData({ songReady: loaded })
  if (loaded) return () => {}
  const onReady = () => {
    listeners.delete(onReady)
    if (!page.hidden && !page.pageHidden) page.setData({ songReady: true })
  }
  listeners.add(onReady)
  return () => listeners.delete(onReady)
}

module.exports = { ensureMemoSong, isMemoSongReady, requestMemoSong, subscribeMemoSong, cleanupTempFont }
