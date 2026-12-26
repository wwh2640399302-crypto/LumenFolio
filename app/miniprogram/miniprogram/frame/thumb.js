const { bmpFromThumb } = require("./thumb-codec")

const MAX_THUMB_CACHE = 6
const MAX_COVERS = 16
const MAX_WEATHER_SLOTS = 2
const THUMB_CACHE_STORAGE = "lumenfolio-thumb-cache-v1"
const RING_STATE_STORAGE = "lf-ring-state-v1"
const THUMB_FILE_PATTERN = /^frame-thumb-\d+-\d+\.bmp$/
const RING_FILE_PATTERN = /^frame-thumb-[012]-\d+\.bmp$/
const UPLOAD_FILE_PATTERN = /^lumen-upload-\d+-\d+\.bin$/

// 每种持久索引增加一个周转槽，写新图时保留旧文件，提交索引后才回收。
const writing = new Set()
const deleting = new Set()
const RING_LIMITS = {
  thumb: { bucket: 0, count: MAX_THUMB_CACHE },
  cover: { bucket: 1, count: MAX_COVERS },
  weather: { bucket: 2, count: MAX_WEATHER_SLOTS },
}

function readRingState() {
  try {
    const raw = wx.getStorageSync(RING_STATE_STORAGE)
    if (raw && typeof raw === "object") {
      return {
        thumb: Number.isInteger(raw.thumb) ? raw.thumb : 0,
        cover: Number.isInteger(raw.cover) ? raw.cover : 0,
        weather: Number.isInteger(raw.weather) ? raw.weather : 0,
      }
    }
  } catch {}
  return { thumb: 0, cover: 0, weather: 0 }
}

function saveRingState(state) {
  try { wx.setStorageSync(RING_STATE_STORAGE, state) } catch {}
}

function allocateRingPath(kind = "thumb", extraProtected = new Set()) {
  const spec = RING_LIMITS[kind] || RING_LIMITS.thumb
  const root = wx.env.USER_DATA_PATH
  const state = readRingState()
  const key = kind in RING_LIMITS ? kind : "thumb"
  const occupied = new Set()
  if (key !== "weather" && typeof wx.getStorageSync === "function") {
    // 读取失败时停止写入，不能把未知索引当成空缓存。
    const entries = wx.getStorageSync(key === "cover" ? COVER_STORAGE : THUMB_CACHE_STORAGE)
    if (Array.isArray(entries)) {
      for (const entry of entries) occupied.add(entry?.path)
    }
  }
  const slots = spec.count + (occupied.size >= spec.count ? 1 : 0)
  for (let offset = 0; offset < slots; offset++) {
    const slot = (state[key] + offset) % slots
    const path = root + "/frame-thumb-" + spec.bucket + "-" + slot + ".bmp"
    if (occupied.has(path) || isProtectedFile(path, extraProtected)) continue
    state[key] = (slot + 1) % spec.count
    saveRingState(state)
    return path
  }
  throw new Error("预览缓存正在使用，请稍后重试")
}

function writeRingFile(path, data) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().writeFile({
      filePath: path,
      data,
      success: () => resolve(path),
      fail: (error) => reject(Object.assign(new Error(error.errMsg || "缩略图暂时无法保存"), error)),
    })
  })
}

/** 写入期间独占文件，索引提交失败时只丢弃新图。 */
async function writeThumbnail(data, options = {}) {
  const kind = typeof options === "string" ? options : (options.kind || "thumb")
  const extraProtected = (options && options.exclude) || new Set()
  const autoReclaim = Boolean(options && options.autoReclaim)
  const path = allocateRingPath(kind, extraProtected)
  writing.add(path)
  try {
    await writeWithReclaim(path, data, extraProtected, autoReclaim)
    if (options.commit && !options.commit(path)) {
      removeFile(path)
      throw new Error("预览缓存暂时无法更新，请稍后重试")
    }
    return path
  } finally {
    writing.delete(path)
  }
}

async function writeWithReclaim(path, data, extraProtected, autoReclaim) {
  try {
    return await writeRingFile(path, data)
  } catch (error) {
    const { isQuotaError } = require("./errors")
    if (!autoReclaim || !isQuotaError(error)) throw error
    // 自动环形收缩：先清孤立/旧随机文件与最旧未占用槽位，必要时逐级收紧直到写入成功。
    await reclaimThumbSpace(extraProtected, MAX_THUMB_CACHE + MAX_COVERS)
    try {
      return await writeRingFile(path, data)
    } catch (retryError) {
      if (!isQuotaError(retryError)) throw retryError
      await reclaimThumbSpace(extraProtected, 999)
      return writeRingFile(path, data)
    }
  }
}

// 记录正在上传或展示中的本地文件，避免空间回收与淘汰误删在途数据。
const activeFiles = new Map()
const pendingDelete = new Set()
let cacheVersion = 0

function retainFile(path) {
  if (!path) return
  pendingDelete.delete(path)
  activeFiles.set(path, (activeFiles.get(path) || 0) + 1)
}

function releaseFile(path) {
  if (!path) return
  const next = (activeFiles.get(path) || 0) - 1
  if (next > 0) {
    activeFiles.set(path, next)
    return
  }
  activeFiles.delete(path)
  if (pendingDelete.delete(path)) removeFile(path)
}

function isProtectedFile(path, extra) {
  return Boolean(path && (writing.has(path) || deleting.has(path) || activeFiles.has(path) || extra?.has(path)))
}

function getCacheVersion() {
  return cacheVersion
}

function unlinkSyncOrAsync(path) {
  if (!path) return Promise.resolve()
  try {
    const fs = wx.getFileSystemManager && wx.getFileSystemManager()
    if (!fs) return Promise.resolve()
    if (typeof fs.unlinkSync === "function") {
      try { fs.unlinkSync(path) } catch {}
      return Promise.resolve()
    }
    deleting.add(path)
    return new Promise(resolve => {
      const done = () => {
        deleting.delete(path)
        resolve()
      }
      try { fs.unlink({ filePath: path, success: done, fail: done }) } catch { done() }
    })
  } catch {
    return Promise.resolve()
  }
}

function fileExists(path) {
  if (!path) return false
  try {
    const fs = wx.getFileSystemManager && wx.getFileSystemManager()
    if (fs && typeof fs.accessSync === "function") {
      fs.accessSync(path)
    }
    return true
  } catch {
    return false
  }
}

// 首页小图独立限量，避免图库写回旧索引时覆盖新下载的封面。
const COVER_STORAGE = "lf-covers-v1"

function coverEntries(strict = false) {
  if (typeof wx === "undefined" || typeof wx.getStorageSync !== "function") return []
  try {
    const entries = wx.getStorageSync(COVER_STORAGE)
    const root = wx.env.USER_DATA_PATH + "/"
    if (Array.isArray(entries)) return entries.filter(entry =>
      typeof entry?.key === "string" && typeof entry.path === "string" &&
      entry.path.startsWith(root) && RING_FILE_PATTERN.test(entry.path.slice(root.length)))
  } catch (error) {
    if (strict) throw error
  }
  return []
}

function updateCovers(keep, added) {
  let entries
  try { entries = coverEntries(true) } catch { return false }
  const next = entries.filter(entry => keep(entry) && (!added || entry.path !== added.path))
  if (added) next.unshift(added)
  next.length = Math.min(next.length, MAX_COVERS)
  try {
    if (next.length) wx.setStorageSync(COVER_STORAGE, next)
    else if (typeof wx.removeStorageSync === "function") wx.removeStorageSync(COVER_STORAGE)
    else wx.setStorageSync(COVER_STORAGE, next)
  } catch {
    return false
  }
  // 先提交索引，写入失败时旧图依旧可用。
  for (const entry of entries) {
    if (!next.includes(entry) && entry.path !== added?.path) {
      if (isProtectedFile(entry.path)) pendingDelete.add(entry.path)
      else removeFile(entry.path)
    }
  }
  return true
}

function saveCover(identity, key, path) {
  return updateCovers(entry => entry.key !== key, { identity, key, path })
}

function findCover(key) {
  const entry = coverEntries().find(item => item.key === key)
  return entry && fileExists(entry.path) ? entry.path : ""
}

function findThumb(key) {
  try {
    const entries = wx.getStorageSync(THUMB_CACHE_STORAGE)
    const entry = Array.isArray(entries) && entries.find(item => item?.key === key)
    if (entry && fileExists(entry.path)) return entry.path
  } catch {}
  return ""
}

function loadThumbIndex(strict = false) {
  const map = new Map()
  if (typeof wx === "undefined" || typeof wx.getStorageSync !== "function") return map
  try {
    const raw = wx.getStorageSync(THUMB_CACHE_STORAGE)
    if (!Array.isArray(raw)) return map
    const fs = wx.getFileSystemManager?.()
    const root = wx.env?.USER_DATA_PATH
    let files
    if (root && fs?.readdirSync) {
      try { files = new Set(fs.readdirSync(root).map(name => root + "/" + name)) } catch {}
    }
    for (const entry of raw) {
      if (!entry || typeof entry.key !== "string" || typeof entry.path !== "string") continue
      if (root && (!entry.path.startsWith(root + "/") || !RING_FILE_PATTERN.test(entry.path.slice(root.length + 1)))) continue
      if (files ? files.has(entry.path) : fileExists(entry.path)) {
        map.delete(entry.key)
        map.set(entry.key, entry.path)
      }
    }
    while (map.size > MAX_THUMB_CACHE) map.delete(map.keys().next().value)
  } catch (error) {
    if (strict) throw error
  }
  return map
}

function saveThumbIndex(map) {
  if (typeof wx === "undefined" || typeof wx.setStorageSync !== "function") return false
  try {
    const entries = []
    for (const [key, path] of map.entries()) {
      entries.push({ key, path })
    }
    wx.setStorageSync(THUMB_CACHE_STORAGE, entries)
    cacheVersion++
    return true
  } catch {
    return false
  }
}

/** 图库下载和上传回填共用淘汰规则，重读持久索引合并写入，提交成功后才回收被替换文件。 */
function cacheThumbnail(index, key, path, displayed) {
  let next
  try { next = loadThumbIndex(true) } catch { return false }
  const previousPaths = new Set(next.values())
  for (const [oldKey, oldPath] of [...next.entries()]) {
    if (oldKey !== key && oldPath === path) next.delete(oldKey)
  }
  next.delete(key)
  next.set(key, path)
  while (next.size > MAX_THUMB_CACHE) next.delete(next.keys().next().value)
  if (!saveThumbIndex(next)) return false
  const retained = new Set(next.values())
  for (const oldPath of previousPaths) {
    if (retained.has(oldPath) || oldPath === path) continue
    if (oldPath === displayed || isProtectedFile(oldPath)) pendingDelete.add(oldPath)
    else removeFile(oldPath)
  }
  if (index) {
    index.clear()
    for (const [name, file] of next) index.set(name, file)
  }
  return true
}

function removeFile(path) {
  if (path && !deleting.has(path)) void unlinkSyncOrAsync(path)
}

/** 重读持久索引后按条件删除缩略图条目，提交成功后再回收文件，避免覆盖其他页面的新缓存。 */
function removeCachedThumbs(predicate, index = null, matchPath = "") {
  let persisted
  try { persisted = loadThumbIndex(true) } catch { return false }
  const removed = new Set()
  let changed = false
  for (const [key, path] of [...persisted.entries()]) {
    if (!predicate(key, path)) continue
    if (matchPath && path !== matchPath) continue
    persisted.delete(key)
    removed.add(path)
    changed = true
  }
  if (changed) {
    const committed = persisted.size
      ? saveThumbIndex(persisted)
      : (() => {
          if (typeof wx !== "undefined" && typeof wx.removeStorageSync === "function") {
            try { wx.removeStorageSync(THUMB_CACHE_STORAGE); return true } catch { return false }
          }
          return saveThumbIndex(persisted)
        })()
    if (!committed) return false
  }
  if (index) {
    index.clear()
    for (const [key, path] of persisted) index.set(key, path)
  }
  for (const path of removed) {
    if (isProtectedFile(path)) pendingDelete.add(path)
    else removeFile(path)
  }
  return changed || removed.size > 0
}

/** 设备已确认重置时，仅清理该设备的持久预览。 */
function forgetDeviceThumbs(identity) {
  if (!identity) return
  updateCovers(entry => entry.identity !== identity)
  removeCachedThumbs(key => key.startsWith(identity + "::"))
}

/** 空间不足时优先回收孤立缩略图与残留上传包，再淘汰最旧的未占用缓存，避免误删在途上传。 */
async function reclaimThumbSpace(extraProtected = new Set(), maxEvict = MAX_THUMB_CACHE, extraCandidates = []) {
  const tasks = []
  let removed = 0
  const index = loadThumbIndex(true)
  const covers = new Set(coverEntries(true).map(entry => entry.path))
  const indexedPaths = new Set(index.values())
  const seen = new Set()
  const reclaimOrphan = (path) => {
    if (!path || seen.has(path)) return
    const name = path.slice(path.lastIndexOf("/") + 1)
    if (!THUMB_FILE_PATTERN.test(name) && !UPLOAD_FILE_PATTERN.test(name)) return
    if (indexedPaths.has(path) || covers.has(path) || isProtectedFile(path, extraProtected)) return
    seen.add(path)
    pendingDelete.delete(path)
    tasks.push(unlinkSyncOrAsync(path))
    removed += 1
  }
  try {
    const fs = wx.getFileSystemManager && wx.getFileSystemManager()
    const root = wx.env && wx.env.USER_DATA_PATH
    if (fs && root && typeof fs.readdirSync === "function") {
      for (const file of fs.readdirSync(root)) reclaimOrphan(`${root}/${file}`)
    }
  } catch {}
  for (const path of extraCandidates) reclaimOrphan(path)
  const evicted = []
  for (const [key, path] of index) {
    if (removed + evicted.length >= maxEvict) break
    if (isProtectedFile(path, extraProtected)) continue
    index.delete(key)
    evicted.push(path)
  }
  if (evicted.length && saveThumbIndex(index)) {
    for (const path of evicted) tasks.push(unlinkSyncOrAsync(path))
    removed += evicted.length
  }
  if (maxEvict >= 999) {
    const coverList = coverEntries()
    const keepCovers = coverList.filter(entry => isProtectedFile(entry.path, extraProtected))
    if (keepCovers.length !== coverList.length && updateCovers(entry => isProtectedFile(entry.path, extraProtected))) {
      removed += coverList.length - keepCovers.length
    }
  }
  if (tasks.length) await Promise.all(tasks)
  return removed
}

/** 恢复出厂时清空小程序自己的全部预览缓存；preserveActive 为 true 时保留正在上传/展示的文件。 */
function clearAllThumbCaches(options = {}) {
  const preserveActive = Boolean(options && options.preserveActive)
  const extraProtected = options && options.exclude
  cacheVersion += 1
  if (!preserveActive) {
    try { wx.removeStorageSync(THUMB_CACHE_STORAGE) } catch {}
    try { wx.removeStorageSync(COVER_STORAGE) } catch {}
    try { wx.removeStorageSync(RING_STATE_STORAGE) } catch {}
  } else {
    const index = loadThumbIndex()
    for (const [key, path] of [...index.entries()]) {
      if (!isProtectedFile(path, extraProtected)) index.delete(key)
    }
    if (index.size) saveThumbIndex(index)
    else {
      try { wx.removeStorageSync(THUMB_CACHE_STORAGE) } catch {}
    }
    updateCovers(entry => isProtectedFile(entry.path, extraProtected))
  }
  try {
    const fs = wx.getFileSystemManager()
    const root = wx.env.USER_DATA_PATH
    const files = fs.readdirSync(root)
    for (const file of files) {
      if (THUMB_FILE_PATTERN.test(file) || UPLOAD_FILE_PATTERN.test(file)) {
        const path = `${root}/${file}`
        if (preserveActive && isProtectedFile(path, extraProtected)) continue
        pendingDelete.delete(path)
        unlinkSyncOrAsync(path)
      }
    }
  } catch {}
}

module.exports = {
  MAX_THUMB_CACHE,
  MAX_COVERS,
  getCacheVersion,
  retainFile,
  releaseFile,
  reclaimThumbSpace,
  unlinkSyncOrAsync,
  allocateRingPath,
  cacheThumbnail,
  removeCachedThumbs,
  coverEntries,
  findThumb,
  findCover,
  saveCover,
  forgetDeviceThumbs,
  clearAllThumbCaches,
  bmpFromThumb,
  writeThumbnail,
  removeFile,
  loadThumbIndex,
  saveThumbIndex,
}
