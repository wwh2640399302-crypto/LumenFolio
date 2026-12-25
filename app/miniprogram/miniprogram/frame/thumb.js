/** 相框缩略图工具：支持 LTH1 / LTH2 无损压缩流与原始 RGB565 解码为 24 位 BMP，并管理本地临时文件。 */

const { inflateZlib } = require("./zlib")

const RED5 = Uint8Array.from({ length: 32 }, (_, value) => Math.round(value * 255 / 31))
const GREEN6 = Uint8Array.from({ length: 64 }, (_, value) => Math.round(value * 255 / 63))
const BLUE5 = RED5

function createBmpHeader(width, height, stride, bitCount = 24, paletteBytes = 0) {
  const offset = 54 + paletteBytes
  const image = new Uint8Array(offset + stride * height)
  const view = new DataView(image.buffer)
  image.set([0x42, 0x4d])
  view.setUint32(2, image.length, true)
  view.setUint32(10, offset, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, height, true)
  view.setUint16(26, 1, true)
  view.setUint16(28, bitCount, true)
  if (bitCount === 8) view.setUint32(46, 256, true)
  return image
}

function bmp(data, width, height) {
  const pixels = new Uint8Array(data)
  const row = width * 3
  const stride = Math.ceil(row / 4) * 4
  const image = createBmpHeader(width, height, stride, 24, 0)
  let source = 0
  for (let y = 0; y < height; y += 1) {
    let offset = 54 + (height - 1 - y) * stride
    for (let x = 0; x < width; x += 1) {
      const pixel = pixels[source] | (pixels[source + 1] << 8)
      image[offset] = BLUE5[pixel & 31]
      image[offset + 1] = GREEN6[(pixel >> 5) & 63]
      image[offset + 2] = RED5[(pixel >> 11) & 31]
      source += 2
      offset += 3
    }
  }
  return image.buffer
}

function bmp8FromIndexed(bytes, width, height, indices) {
  const w = bytes[4] | (bytes[5] << 8)
  const h = bytes[6] | (bytes[7] << 8)
  if (w !== width || h !== height) throw new Error("缩略图尺寸与预期不一致")
  const total = w * h
  if (indices.length !== total) throw new Error("缩略图索引长度异常")
  for (let i = 0; i < total; i += 1) {
    if (indices[i] >= 126) throw new Error("缩略图索引越界")
  }
  const stride = Math.ceil(w / 4) * 4
  const image = createBmpHeader(w, h, stride, 8, 1024)
  for (let i = 0; i < 126; i += 1) {
    const p = bytes[8 + i * 2] | (bytes[8 + i * 2 + 1] << 8)
    const entry = 54 + i * 4
    image[entry] = BLUE5[p & 31]
    image[entry + 1] = GREEN6[(p >> 5) & 63]
    image[entry + 2] = RED5[(p >> 11) & 31]
  }
  let src = 0
  for (let y = h - 1; y >= 0; y -= 1) {
    image.set(indices.subarray(src, src + w), 1078 + y * stride)
    src += w
  }
  return image.buffer
}

function decodePackBits(bytes, start, total) {
  const indices = new Uint8Array(total)
  let pos = start
  let pixel = 0
  while (pixel < total && pos < bytes.length) {
    const ctrl = bytes[pos++]
    if (ctrl <= 127) {
      const count = ctrl + 1
      for (let k = 0; k < count && pixel < total && pos < bytes.length; k += 1) {
        indices[pixel++] = bytes[pos++]
      }
    } else {
      const count = 257 - ctrl
      if (pos >= bytes.length) break
      const idx = bytes[pos++]
      const end = Math.min(total, pixel + count)
      indices.fill(idx, pixel, end)
      pixel = end
    }
  }
  if (pixel !== total) throw new Error("缩略图压缩流不完整")
  return indices
}

// LTH3 将 RGB565 分成 G、R-G/2、B-G/2 三个差分平面，每行从零重新累加。
function decodeCover(bytes, width, height) {
  if (width !== 60 || height !== 80) throw new Error("封面尺寸与预期不一致")
  const count = width * height
  const delta = inflateZlib(bytes.subarray(4), count * 3)
  if (delta.length !== count * 3) throw new Error("封面数据长度异常")
  const raw = new Uint8Array(count * 2)
  for (let row = 0; row < count; row += width) {
    let green = 0, red = 0, blue = 0
    for (let i = row; i < row + width; i++) {
      green = (green + delta[i]) & 63
      red = (red + delta[count + i]) & 31
      blue = (blue + delta[2 * count + i]) & 31
      const base = green >> 1
      const pixel = (((red + base) & 31) << 11) | (green << 5) | ((blue + base) & 31)
      raw[2 * i] = pixel & 255
      raw[2 * i + 1] = pixel >> 8
    }
  }
  return raw
}

function bmpFromThumb(data, width, height) {
  const bytes = new Uint8Array(data)
  if (bytes.length < width * height * 2 && bytes[0] === 76 && bytes[1] === 84 &&
      bytes[2] === 72 && bytes[3] === 51) {
    return bmp(decodeCover(bytes, width, height), width, height)
  }
  if (bytes.length >= 260 && bytes[0] === 0x4c && bytes[1] === 0x54 && bytes[2] === 0x48 &&
      (bytes[3] === 0x31 || bytes[3] === 0x32)) {
    const indices = bytes[3] === 0x32
      ? inflateZlib(bytes.subarray(260), width * height)
      : decodePackBits(bytes, 260, width * height)
    return bmp8FromIndexed(bytes, width, height, indices)
  }
  if (bytes.length !== width * height * 2) throw new Error("缩略图数据长度异常")
  return bmp(data, width, height)
}

const MAX_THUMB_CACHE = 6
const MAX_COVERS = 16
const MAX_WEATHER_SLOTS = 2
const THUMB_CACHE_STORAGE = "lumenfolio-thumb-cache-v1"
const RING_STATE_STORAGE = "lf-ring-state-v1"
const THUMB_FILE_PATTERN = /^frame-thumb-\d+-\d+\.bmp$/
const RING_FILE_PATTERN = /^frame-thumb-[012]-\d+\.bmp$/
const UPLOAD_FILE_PATTERN = /^lumen-upload-\d+-\d+\.bin$/

// 固定槽位环形缓存：缩略图 0-0..0-5（~2.8 MB），首页封面 1-0..1-15（~96 KB），
// 天气预览 2-0..2-1（交替写入并删除旧槽），上传临时包固定 0-0（用完即删）。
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
  const start = state[key] % spec.count
  for (let offset = 0; offset < spec.count; offset += 1) {
    const slot = (start + offset) % spec.count
    const path = `${root}/frame-thumb-${spec.bucket}-${slot}.bmp`
    if (isProtectedFile(path, extraProtected)) continue
    state[key] = (slot + 1) % spec.count
    saveRingState(state)
    return path
  }
  const fallbackSlot = start
  state[key] = (fallbackSlot + 1) % spec.count
  saveRingState(state)
  return `${root}/frame-thumb-${spec.bucket}-${fallbackSlot}.bmp`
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

async function writeThumbnail(data, options = {}) {
  const kind = typeof options === "string" ? options : (options.kind || "thumb")
  const extraProtected = (options && options.exclude) || new Set()
  const autoReclaim = Boolean(options && options.autoReclaim)
  const path = allocateRingPath(kind, extraProtected)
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
  return Boolean(path && ((activeFiles.get(path) || 0) > 0 || (extra && extra.has(path))))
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
    return new Promise((resolve) => {
      fs.unlink({ filePath: path, success: resolve, fail: resolve })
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

function coverEntries() {
  try {
    const entries = wx.getStorageSync(COVER_STORAGE)
    const root = wx.env.USER_DATA_PATH + "/"
    if (Array.isArray(entries)) return entries.filter(entry =>
      typeof entry?.key === "string" && typeof entry.path === "string" &&
      entry.path.startsWith(root) && RING_FILE_PATTERN.test(entry.path.slice(root.length)))
  } catch {}
  return []
}

function updateCovers(keep, added) {
  const entries = coverEntries()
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

function loadThumbIndex() {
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
  } catch {}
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
    return true
  } catch {
    return false
  }
}

/** 图库下载和上传回填共用淘汰规则，重读持久索引合并写入，提交成功后才回收被替换文件。 */
function cacheThumbnail(index, key, path, displayed) {
  const persisted = loadThumbIndex()
  const base = persisted.size > 0 || !index ? persisted : new Map(index)
  const previousPaths = new Set(base.values())
  if (index) {
    for (const oldPath of index.values()) previousPaths.add(oldPath)
  }
  const next = new Map(base)
  // 槽位被环形覆写时，同时清掉旧索引里指向该路径的过期键，防止显示错图。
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
  if (!path) return
  try {
    wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} })
  } catch {}
}

/** 重读持久索引后按条件删除缩略图条目，提交成功后再回收文件，避免覆盖其他页面的新缓存。 */
function removeCachedThumbs(predicate, index = null, matchPath = "") {
  const persisted = loadThumbIndex()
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
    for (const [key, path] of [...index.entries()]) {
      if (!predicate(key, path)) continue
      if (matchPath && path !== matchPath) continue
      index.delete(key)
      removed.add(path)
    }
    for (const [key, path] of persisted.entries()) {
      if (!index.has(key)) index.set(key, path)
    }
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
  const index = loadThumbIndex()
  const removed = []
  for (const [key, path] of index) {
    if (!key.startsWith(`${identity}::`)) continue
    index.delete(key)
    removed.push(path)
  }
  if (!saveThumbIndex(index)) return
  for (const path of removed) {
    if (isProtectedFile(path)) pendingDelete.add(path)
    else removeFile(path)
  }
}

/** 空间不足时优先回收孤立缩略图与残留上传包，再淘汰最旧的未占用缓存，避免误删在途上传。 */
async function reclaimThumbSpace(extraProtected = new Set(), maxEvict = MAX_THUMB_CACHE, extraCandidates = []) {
  const tasks = []
  let removed = 0
  const index = loadThumbIndex()
  const covers = new Set(coverEntries().map(entry => entry.path))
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
  let changed = false
  for (const [key, path] of [...index.entries()]) {
    if (removed >= maxEvict && tasks.length > 0) break
    if (isProtectedFile(path, extraProtected)) continue
    index.delete(key)
    tasks.push(unlinkSyncOrAsync(path))
    removed += 1
    changed = true
  }
  if (changed) {
    if (index.size) saveThumbIndex(index)
    else if (typeof wx.removeStorageSync === "function") {
      try { wx.removeStorageSync(THUMB_CACHE_STORAGE) } catch {}
    } else saveThumbIndex(index)
    cacheVersion += 1
  }
  if (maxEvict >= 999) {
    const coverList = coverEntries()
    const keepCovers = coverList.filter(entry => isProtectedFile(entry.path, extraProtected))
    if (keepCovers.length !== coverList.length) {
      updateCovers(entry => isProtectedFile(entry.path, extraProtected))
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
