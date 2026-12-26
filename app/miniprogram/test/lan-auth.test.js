const test = require("node:test")
const assert = require("node:assert/strict")
const { createHmac } = require("node:crypto")
const { FrameSession, forgetAddress } = require("../miniprogram/frame/session")
const { lanRequest, rememberKey, forgetKey } = require("../miniprogram/frame/lan-auth")

const id = "11:22:33:44:55:66"
const key = "ab".repeat(32)
const nonce = "cd".repeat(16)
const base = () => "http://frame:8080"
const challenge = async () => ({ status: 401, headers: { "X-Lumen-Challenge": id + "/" + nonce } })
const provision = { headers: { "x-lumen-key": id + "/" + key } }

test("蓝牙状态只向授权模块交付密钥，首次 Wi-Fi 状态先取挑战，忘记设备后不能使用旧密钥", async t => {
  const storage = new Map()
  global.wx = {
    getStorageSync: name => storage.get(name),
    setStorageSync: (name, value) => storage.set(name, value),
    removeStorageSync: name => storage.delete(name),
  }
  t.after(() => { forgetKey(id); delete global.wx })
  const ble = new FrameSession({ kind: "bluetooth", request: async () => ({
    ...provision, status: 200, body: Buffer.from(JSON.stringify({ id })),
  }) })
  const status = await ble.status()
  assert.ok(!JSON.stringify(status).includes(key))
  const link = { base }
  const send = async options => {
    assert.ok(options.headers["X-Lumen-Auth"])
    return { status: 200 }
  }
  const probe = () => lanRequest(link, "GET", base() + "/ota/status", {}, challenge, send)
  await probe()
  assert.equal(link.lanIdentity, id)
  forgetAddress(id)
  await assert.rejects(probe(), /蓝牙/)
})

test("上传与删除签入完整 URI，保留原请求头，授权失败不重发正文", async t => {
  rememberKey(id, provision)
  t.after(() => forgetKey(id))
  const link = { base, lanIdentity: id }
  const path = "/widget?source=sd&id=LF-memo.bin"
  let writes = 0
  for (const method of ["POST", "DELETE"]) {
    const expected = createHmac("sha256", Buffer.from(key, "hex")).update(nonce + "\n" + method + "\n" + path).digest("hex")
    await assert.rejects(lanRequest(link, method, base() + path, { headers: { target: "A" } }, challenge, async ({ headers }) => {
      writes++
      assert.equal(headers["X-Lumen-Auth"], nonce + "/" + expected)
      assert.equal(headers.target, "A")
      return { status: 401 }
    }), /蓝牙/)
  }
  assert.equal(writes, 2)
  link.lanIdentity = "aa:aa:aa:aa:aa:aa"
  await assert.rejects(lanRequest(link, "POST", base() + path, {}, challenge, assert.fail), /身份/)
  await assert.rejects(lanRequest(link, "POST", base() + path, {}, async () => ({ status: 200 }), assert.fail), /授权/)
})

test("旧固件仍能返回状态，首次升级提示改用蓝牙", async () => {
  const status = { status: 200, body: "legacy" }
  assert.equal(await lanRequest({ base }, "GET", base() + "/ota/status", {}, async () => status, assert.fail), status)
  const session = new FrameSession({ kind: "wifi" })
  session.lastStatus = { build: 5003, mounted: true }
  await assert.rejects(session.upgrade(new ArrayBuffer(0), () => {}), /蓝牙/)
})
