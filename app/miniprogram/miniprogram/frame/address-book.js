const { readStorage, writeStorage, removeStorage } = require("./storage")

const STORAGE = "lumenfolio-frame"
const ADDRESSES = "lumenfolio-frame-addresses"

function readAddressMap() {
  const saved = readStorage(ADDRESSES, null)
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}
}

function rememberedAddress(identity = "") {
  const key = String(identity || "")
  const map = readAddressMap()
  if (key) {
    if (typeof map[key] === "string" && map[key]) return map[key]
    // 旧版本只存过一个地址，无法归属到具体设备；已有按设备记录时不再借用。
    if (Object.keys(map).length) return ""
  }
  const legacy = readStorage(STORAGE, "")
  return typeof legacy === "string" ? legacy : ""
}

function rememberAddress(identity, address) {
  if (address === undefined) {
    writeStorage(STORAGE, String(identity || ""))
    return
  }
  const key = String(identity || "")
  const value = String(address || "").trim()
  if (!value) return
  if (!key) {
    writeStorage(STORAGE, value)
    return
  }
  const map = readAddressMap()
  map[key] = value
  writeStorage(ADDRESSES, map)
  writeStorage(STORAGE, value)
}

function forgetAddress(identity) {
  const key = String(identity || "")
  if (!key) return
  const map = readAddressMap()
  require("./lan-auth").forgetKey(key)
  const previous = map[key]
  if (previous === undefined) return
  delete map[key]
  writeStorage(ADDRESSES, map)
  if (readStorage(STORAGE, "") === previous) removeStorage(STORAGE)
}

module.exports = { rememberedAddress, rememberAddress, forgetAddress }
