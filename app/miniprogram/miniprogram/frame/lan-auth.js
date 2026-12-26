/** 局域网鉴权。密钥仅由加密蓝牙状态响应交付，不写入页面或诊断数据。 */
const { readStorage, writeStorage, removeStorage } = require("./storage")
const { sha256 } = require("./sha256")
const { requestPath } = require("./http")
const { parseMac } = require("./protocol")

const keys = new Map()
const prefix = "lf-lan-key-"
const pairMessage = "请先通过蓝牙连接这台相框，授权局域网访问"

function identityError() {
  return Object.assign(new Error("局域网设备与预期相框身份不一致，请重新连接"), { identityMismatch: true })
}

function header(response, name) {
  const headers = response.headers || {}
  const key = Object.keys(headers).find(k => k.toLowerCase() === name)
  return key ? String(headers[key]) : ""
}

function rememberKey(identity, response) {
  const [id, key] = header(response, "x-lumen-key").split("/")
  if (!identity || id !== identity || !/^[0-9a-f]{64}$/.test(key || "")) return
  if (keys.get(id) === key) return
  keys.set(id, key)
  writeStorage(prefix + id, key)
}

function forgetKey(identity) {
  keys.delete(identity)
  removeStorage(prefix + identity)
}

function decodeHex(hex) {
  return Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16))
}

/** RFC 2104 HMAC-SHA256。固定 32 字节密钥，消息为 ASCII 挑战、方法及已转义的路径。 */
function sign(key, message) {
  const secret = decodeHex(key)
  const inner = new Uint8Array(64 + message.length)
  const outer = new Uint8Array(64 + 32)
  for (let i = 0; i < 64; i++) {
    const byte = secret[i] || 0
    inner[i] = byte ^ 0x36
    outer[i] = byte ^ 0x5c
  }
  for (let i = 0; i < message.length; i++) inner[64 + i] = message.charCodeAt(i)
  outer.set(decodeHex(sha256(inner.buffer)), 64)
  return sha256(outer.buffer)
}

/** 首次只用只读状态探测。后续在发请求体之前取新挑战，写操作最多发送一次。 */
async function lanRequest(link, method, url, options, request, send) {
  const path = requestPath(url)
  const status = method === "GET" && path === "/ota/status"
  if (!link.lanIdentity && !status) return send(options)
  const probe = await request("GET", link.base() + "/ota/status", {
    signal: options.signal, timeout: Math.min(options.timeout || 5000, 5000),
  })
  if (probe.status !== 401) {
    if (link.lanIdentity) throw new Error("相框授权状态已变化，请通过蓝牙重新连接")
    return probe
  }
  const [id, nonce] = header(probe, "x-lumen-challenge").split("/")
  if (!parseMac(id) || !/^[0-9a-f]{32}$/.test(nonce || "")) throw new Error(pairMessage)
  const expected = link.lanIdentity || link.expectedIdentity
  if (expected && expected !== id) throw identityError()
  const key = keys.get(id) || readStorage(prefix + id, "")
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(pairMessage)
  const proof = nonce + "/" + sign(key, nonce + "\n" + method + "\n" + path)
  const result = await send({ ...options, headers: { ...options.headers, "X-Lumen-Auth": proof } })
  if (result.status === 401) throw new Error(pairMessage)
  if (status && result.status === 200) link.lanIdentity = id
  return result
}

module.exports = { rememberKey, forgetKey, clearKeys: () => keys.clear(), lanRequest, identityError }
