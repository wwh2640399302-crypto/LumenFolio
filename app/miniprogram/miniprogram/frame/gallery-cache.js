const { storageSnapshot, sameStorage } = require("./widget-target")

function localDateTag() {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, "0")
  const d = String(now.getDate()).padStart(2, "0")
  return `${y}-${m}-${d}`
}

function sessionScope(session) {
  return session ? String(session.identity || session.label() || "default") : ""
}

function thumbCacheKey(session, picture) {
  const id = picture && picture.id ? picture.id : ""
  const rev = picture && picture.revision ? picture.revision : ""
  const day = picture && (picture.isWidget || /^(weather|LF-(calendar|memo|countdown)(-\d{13})?)\.bin$/i.test(id)) ? `:${localDateTag()}` : ""
  const usb = session?.lastStatus?.usb_revision ?? session?.usb
  const epoch = session?.lastStatus?.factory_reset_epoch ?? session?.resetEpoch
  return `${sessionScope(session)}::${id}::${rev}${epoch ? ":reset" + epoch : ""}${day}${revisionTag(usb)}`
}
function revisionTag(usb) {
  return usb ? ":usb" + usb : ""
}

const uploadedPrefix = "lf-uploaded-v1:"
const prefix = "lf-gallery-v1:"
const currentPrefix = "lf-current-v1:"
const widgetsPrefix = "lf-widgets-v1:"

function readCurrent(identity) {
  try {
    const saved = wx.getStorageSync(currentPrefix + identity)
    if (saved?.identity === identity && typeof saved.current === "string") return saved
  } catch {}
  return null
}

/** 每台相框只保留最近一次清单。离线副本仅供浏览，设备回包决定可写状态。 */
function readGallery(identity) {
  try {
    const id = identity || wx.getStorageSync("lastFrame").identity
    const saved = id && wx.getStorageSync(prefix + id)
    if (saved && saved.identity === id && Array.isArray(saved.pictures) &&
        saved.pictures.every(item => item && typeof item.id === "string")) {
      const last = readCurrent(id)
      if (last && last.card === saved.card && last.usb === saved.usb &&
          (last.resetEpoch ?? 0) === (saved.resetEpoch ?? 0)) saved.current = last.current
      return saved
    }
  } catch {}
  return null
}

/** 仅已核实的列表携带完整存储标记。本地乐观修改在相框确认前只用于预览。 */
function saveGallery(session, data, storage = null) {
  if (!session?.identity || session.closed || session.resetting) return
  const { identity, lastStatus } = session
  if (storage && !sameStorage(storage, lastStatus)) return
  const pictures = data.pictures.map(({ id, name, revision, title, enabled, minutes, daily_minute }) =>
    ({ id, name, revision, title, enabled, minutes, daily_minute }))
  try {
    wx.setStorageSync(prefix + identity, {
      ...storageSnapshot(lastStatus), identity, generation: storage?.generation,
      pictures, next: data.next || "", sd: data.sd, sdMounted: data.sdMounted,
      updated: Date.now(), current: lastStatus?.current_frame,
    })
  } catch {}
}

// 仅记录真正完成刷新的画面，保留清单的同步时间与版本。
function rememberCurrent(identity, status) {
  if (!identity || typeof status?.current_frame !== "string" || status.mounted === false ||
      ["connected", "ejecting"].includes(status.usb_state)) return
  const last = readCurrent(identity)
  const resetEpoch = status.factory_reset_epoch ?? 0
  if (last && last.resetEpoch === resetEpoch && last.current === status.current_frame && last.card === status.card_id &&
      last.usb === status.usb_revision && last.version === status.gallery_version) return
  try {
    wx.setStorageSync(currentPrefix + identity, {
      identity, resetEpoch, current: status.current_frame, card: status.card_id,
      usb: status.usb_revision, version: status.gallery_version,
    })
  } catch {}
}

// 刚上传时图库可能尚未读取，或新照片在后续分页。只为最近一次上传保留版本映射。
async function cacheUpload(session, id, receipt, frame) {
  const { identity } = session
  if (!identity || !receipt.revision || receipt.gallery_version == null || receipt.card_id == null ||
      receipt.usb_revision == null || session.closed) return
  const data = require("./dither").frameThumbnail(frame)
  if (!data) return
  const { bmpFromThumb, writeThumbnail, cacheThumbnail } = require("./thumb")
  const bmp = bmpFromThumb(data, 600, 800)
  const picture = { id, revision: receipt.revision }
  const resetEpoch = session.lastStatus?.factory_reset_epoch ?? 0
  const current = () => !session.closed && !session.resetting && session.identity === identity &&
    (session.lastStatus?.factory_reset_epoch ?? 0) === resetEpoch
  const key = thumbCacheKey({ identity, usb: receipt.usb_revision, resetEpoch }, picture)
  await writeThumbnail(bmp, {
    kind: "thumb", autoReclaim: true,
    commit: path => current() && cacheThumbnail(null, key, path),
  })
  if (!current()) return
  try {
    wx.setStorageSync(uploadedPrefix + identity, {
      ...picture, resetEpoch, version: receipt.gallery_version, card: receipt.card_id, usb: receipt.usb_revision,
    })
    if (session.readState) session.readState.uploadKey = key
  } catch {}
}

function uploadedPicture(identity, id, card, usb, version, resetEpoch = 0) {
  try {
    const saved = wx.getStorageSync(uploadedPrefix + identity)
    if (saved && saved.id === id && saved.card === card && saved.usb === usb &&
        saved.version === version && (saved.resetEpoch ?? 0) === resetEpoch) return saved
  } catch {}
  return null
}

function readWidgets(identity) {
  try {
    const id = identity || wx.getStorageSync("lastFrame")?.identity
    const saved = id && wx.getStorageSync(widgetsPrefix + id)
    if (saved && saved.identity === id && Array.isArray(saved.items) &&
        saved.items.every(item => item && typeof item.id === "string")) {
      return saved
    }
  } catch {}
  return null
}

function saveWidgets(session, items) {
  if (!session?.identity || session.closed || session.resetting || !Array.isArray(items)) return
  const { identity, lastStatus } = session
  const snapshot = items.map((item) => ({
    id: item.id, revision: item.revision, kind: item.kind, title: item.title, label: item.label, hint: item.hint,
    icon: item.icon, rule: item.rule || null, registered: Boolean(item.registered),
    carousel: Boolean(item.carousel), template: Boolean(item.template),
    body: item.body, date: item.date, target: item.target, layout: item.layout,
    checked: item.checked, marks: item.marks, align: item.align, style: item.style, flow: item.flow,
  }))
  try {
    wx.setStorageSync(widgetsPrefix + identity, {
      ...storageSnapshot(lastStatus), identity, items: snapshot, updated: Date.now(),
    })
  } catch {}
}

function forgetWidgets(identity) {
  if (!identity) return
  try { wx.removeStorageSync(widgetsPrefix + identity) } catch {}
}

function forgetGallery(identity) {
  if (!identity) return
  try { wx.removeStorageSync(uploadedPrefix + identity) } catch {}
  try { wx.removeStorageSync(prefix + identity) } catch {}
  try { wx.removeStorageSync(currentPrefix + identity) } catch {}
  forgetWidgets(identity)
}

module.exports = { cacheUpload, uploadedPicture, thumbCacheKey, sessionScope, readGallery, readCurrent, saveGallery, rememberCurrent, readWidgets, saveWidgets, forgetWidgets, forgetGallery }
