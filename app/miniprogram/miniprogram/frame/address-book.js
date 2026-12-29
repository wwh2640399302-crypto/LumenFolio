const { readStorage, writeStorage } = require("./storage")

const ADDRESSES = "lumenfolio-frame-addresses"

function readAddressMap() {
  const saved = readStorage(ADDRESSES, null)
  return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {}
}

function rememberedAddress(identity = "") {
  const key = String(identity || "")
  if (!key) return ""
  const map = readAddressMap()
  return typeof map[key] === "string" ? map[key] : ""
}

function rememberAddress(identity, address) {
  const key = String(identity || "")
  const value = String(address || "").trim()
  if (!key || !value) return
  const map = readAddressMap()
  map[key] = value
  writeStorage(ADDRESSES, map)
}

function forgetAddress(identity) {
  const key = String(identity || "")
  if (!key) return
  const map = readAddressMap()
  require("./lan-auth").forgetKey(key)
  if (map[key] === undefined) return
  delete map[key]
  writeStorage(ADDRESSES, map)
}

module.exports = { rememberedAddress, rememberAddress, forgetAddress }
