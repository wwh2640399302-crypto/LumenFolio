const test = require("node:test")
const assert = require("node:assert/strict")
const { FrameSession } = require("../miniprogram/frame/session")
const workspace = require("../miniprogram/frame/workspace")

function loadPage(name) {
  let page
  global.Page = definition => { page = definition }
  const id = require.resolve("../miniprogram/pages/" + name + "/index")
  delete require.cache[id]
  require(id)
  page.setData = changes => Object.assign(page.data, changes)
  return page
}

test("恢复出厂第二次确认前切换相框，两个设备都不写入", () => {
  let writes = 0
  let confirm
  global.wx = { showModal: options => { confirm = options.success }, showToast() {} }
  const page = loadPage("firmware")
  let current = { link: { kind: "bluetooth" }, identity: "A", factoryReset() { writes++ } }
  workspace.current = () => current
  page.confirmFactoryReset()
  confirm({ confirm: true })
  current = { ...current, identity: "B" }
  confirm({ confirm: true })
  assert.equal(writes, 0)
})

function otaImage() {
  const image = new ArrayBuffer(288)
  const data = Buffer.from(image)
  data[0] = 233
  data.writeUInt32LE(0xabcd5432, 32)
  data.write("same", 48)
  data.write("LumenFolio", 80)
  data.fill(0xaa, 176, 208)
  return image
}

const beforeOta = {
  identity: "A", hardware: "Board1", project: "LumenFolio", version: "same", image_id: "bb".repeat(32),
  running_partition: "ota_1", boot_partition: "ota_1", update_partition: "ota_0", capacity: 4194304,
  build: 6012, pending_verify: false, ready: true, phase: "idle", display_state: "idle",
}
const verifying = {
  ...beforeOta, image_id: "aa".repeat(32), running_partition: "ota_0", boot_partition: "ota_0",
  update_partition: "ota_1", build: 6020, pending_verify: true, phase: "pending_verify",
}

test("OTA 重启后分区、设备、构建、自检或阶段异常时均停止确认", async () => {
  const image = otaImage()
  const target = { version: "same", build: 6020, size: image.byteLength, imageId: verifying.image_id,
    project: "LumenFolio", hardware: "Board1" }
  for (const [patch, message] of [
    [{ display_state: "dead" }, /显示初始化失败/],
    [{ display_state: undefined }, /显示自检/],
    [{ phase: "idle" }, /验证状态/],
    [{ phase: "rollback_failed" }, /回退失败/],
    [{ pending_verify: false }, /验证状态/],
    [{ pending_verify: undefined, phase: "idle" }, /验证状态/],
    [{ identity: "B" }, /变化/],
    [{ hardware: "Board2" }, /不一致/],
    [{ project: "other" }, /不一致/],
    [{ build: 6012 }, /不一致/],
    [{ version: "other" }, /不一致/],
    [{ image_id: beforeOta.image_id }, /不一致/],
    [{ boot_partition: "ota_1" }, /不一致/],
    [{ running_partition: "ota_1" }, /不一致/],
  ]) {
    const paths = []
    const session = new FrameSession({ kind: "wifi", request: async (_, path) => {
      paths.push(path)
      return { status: 202, body: Buffer.from("{}") }
    } })
    session.status = async () => paths.length ? { ...verifying, ...patch } : beforeOta
    await assert.rejects(session.sendFirmware(image, () => {}, target), message)
    assert.deepEqual(paths, ["/ota"])
  }
})

test("OTA 上传回执不能改写目标槽，关闭后的回包也不能确认", async () => {
  for (const receipt of [{ update_partition: "ota_1" }, { boot_partition: "ota_1" }, {}]) {
    const paths = []
    const session = new FrameSession({ kind: "wifi", request: async (_, path) => {
      paths.push(path)
      return { status: 202, body: Buffer.from(JSON.stringify(receipt)) }
    } })
    session.status = async () => {
      if (!paths.length) return beforeOta
      session.closed = true
      return verifying
    }
    await assert.rejects(session.sendFirmware(otaImage(), () => {}), Object.keys(receipt).length ? /回执/ : /连接已变化/)
    assert.deepEqual(paths, ["/ota"])
  }
})

test("Wi-Fi OTA 重启换址后经原蓝牙核对，确认回执丢失时查状态且仅上传一次", async t => {
  t.mock.method(global, "setTimeout", fn => { queueMicrotask(fn) })
  const paths = []
  const wifi = new FrameSession({ kind: "wifi", request: async (_, path) => {
    paths.push(path)
    return { status: 202, body: Buffer.from('{"boot_partition":"ota_0","update_partition":"ota_0"}') }
  } })
  let probes = 0
  wifi.status = async () => {
    if (!probes++) return beforeOta
    throw new Error("STA 地址变化")
  }
  let confirmation
  const owner = new FrameSession({ kind: "bluetooth", connected: true, request: async (_, path, options) => {
    paths.push(path)
    confirmation = options.headers
    throw new Error("response lost")
  } })
  owner.identity = "A"
  owner.lanSession = wifi
  owner.transport = async () => wifi
  const statuses = [
    { ...verifying, ready: false, display_state: "starting" },
    verifying,
    { ...verifying, phase: "idle", pending_verify: false },
  ]
  owner.status = async () => {
    if (!statuses.length) throw Object.assign(new Error("多余的确认"), { identityMismatch: true })
    return owner.recordStatus(statuses.shift())
  }
  assert.equal(await owner.upgrade(otaImage(), () => {}), "same")
  assert.equal(probes, 3)
  assert.deepEqual(paths, ["/ota", "/ota/confirm"])
  assert.equal(confirmation["X-OTA-Partition"], "ota_0")
  assert.equal(confirmation["X-OTA-Image"], verifying.image_id)
  assert.equal(confirmation["X-OTA-Version"], verifying.version)
  assert.equal(owner.lastStatus.build, 6020)
  assert.equal(owner.lastStatus.pending_verify, false)
  assert.equal(owner.lanSession, null)
})

test("OTA 自检尚未完成就回退，立即结束等待且不确认", async t => {
  t.mock.method(global, "setTimeout", fn => { queueMicrotask(fn) })
  const session = new FrameSession({ kind: "wifi", request: async () => ({ status: 202, body: Buffer.from("{}") }) })
  const statuses = [beforeOta, { ...verifying, ready: false }, beforeOta]
  session.status = async () => statuses.shift()
  session.confirm = () => assert.fail("启动自检未通过")
  await assert.rejects(session.sendFirmware(otaImage(), () => {}), /自动回退/)
})

test("换图后清除旧预览，上一台设备分页不能回填", async () => {
  const page = loadPage("gallery")
  let finish
  const a = {
    identity: "A", refreshStorage: async () => ({ sd: {} }),
    refreshPictures: async () => ({ pictures: [{ id: "a.bin", revision: "2" }], next: "p" }),
    pictures: () => new Promise(resolve => { finish = resolve }),
  }
  let current = a
  workspace.current = () => current
  Object.assign(page.data, { selected: "a.bin", preview: "old.bmp", pictures: [{ id: "a.bin", revision: "1" }] })
  await page.refreshWifi(a, a, true)
  assert.equal(page.data.preview, "")
  const pending = page.more()
  current = { identity: "B" }
  page.data.pictures = [{ id: "b.bin" }]
  finish({ pictures: [{ id: "old.bin" }] })
  await pending
  assert.deepEqual(page.data.pictures, [{ id: "b.bin" }])
})

test("Wi-Fi OTA 确认后蓝牙暂未恢复时保留已确认版本与重连提示", async () => {
  const savedCurrent = workspace.current
  try {
    const channel = {
      lastStatus: { version: "0.5.5", build: 5005, running_partition: "ota_1", ready: true, pending_verify: false },
      sendFirmware: async () => "0.5.5",
    }
    const session = new FrameSession({ kind: "bluetooth", request: async () => ({ status: 200, body: Buffer.from("{}") }) })
    session.lastStatus = { version: "0.5.4", build: 5004 }
    session.requireStorage = () => {}
    session.lanSession = channel
    session.transport = async () => channel
    const statusTimeouts = []
    session.status = async (timeout) => {
      statusTimeouts.push(timeout)
      throw new Error("蓝牙连接已断开")
    }
    const version = await session.upgrade(new ArrayBuffer(16), () => {})
    assert.equal(version, "0.5.5")
    assert.equal(session.lastStatus.version, "0.5.5")
    assert.ok(statusTimeouts[0] >= 15000)
    assert.equal(statusTimeouts.length, 2)

    const page = loadPage("firmware")
    const fakeSession = {
      link: { kind: "bluetooth" },
      lastStatus: { version: "0.5.4", build: 5004 },
      upgrade: async () => {
        current = null
        page.bindSession(null)
        return "0.5.5"
      },
    }
    let current = fakeSession
    workspace.current = () => current
    page.owner = fakeSession
    page.pageSession = fakeSession
    page.image = new ArrayBuffer(16)
    page.data.upgradeBlocked = false
    page.data.diskBusy = false
    page.data.liveBusy = false
    await page.upgrade(false)
    assert.equal(page.data.currentVersion, "0.5.5")
    assert.equal(page.data.otaPercent, 100)
    assert.match(page.data.progress, /0\.5\.5.*正在重连蓝牙/)
    page.bindSession(null)
    assert.equal(page.data.currentVersion, "0.5.5")
    assert.match(page.data.progress, /0\.5\.5.*正在重连蓝牙/)
    page.bindSession({ link: { kind: "bluetooth" }, label: () => "My Folio", lastStatus: { version: "0.5.5" } })
    assert.equal(page.confirmedOta, "")
    assert.equal(page.data.progress, "")
  } finally {
    workspace.current = savedCurrent
  }
})

test("刷新使后页失效，上传完成再次淘汰并行读，空模板免等回执", async () => {
  let generation = 1
  let finish
  const session = new FrameSession({ kind: "bluetooth", request: () => new Promise(resolve => { finish = resolve }) })
  session.readPictures = async () => ({ pictures: [generation] })
  await session.pictures("sd", "p")
  generation++
  await session.refreshPictures("sd")
  assert.deepEqual((await session.pictures("sd", "p")).pictures, [2])
  const sending = session.sendFrame(new ArrayBuffer(10), "sd", "LF-calendar.bin", () => {}, true)
  await session.pictures("sd")
  generation++
  finish({ status: 202, body: Buffer.from(JSON.stringify({ id: 0, queued: false })) })
  assert.deepEqual(await sending, { queued: false })
  assert.deepEqual((await session.pictures("sd")).pictures, [3])
})

test("备忘录同设备重连保留草稿，切板清空", () => {
  const page = loadPage("widgets")
  page.pageHidden = true
  page.owner = { identity: "A" }
  page.editStorage = { identity: "A", card: 1 }
  page.setData({ kind: "memo", body: "草稿" })
  page.bindSession(null)
  page.bindSession({ identity: "A", lastStatus: { card_id: 1 } })
  assert.equal(page.data.body, "草稿")
  page.bindSession({ identity: "B" })
  assert.equal(page.data.body, "")
})

test("恢复出厂两次确认之间换卡会取消", () => {
  let confirm
  let writes = 0
  global.wx = { showModal: options => { confirm = options.success }, showToast() {} }
  const page = loadPage("firmware")
  const lastStatus = { mounted: true, card_id: 1, usb_revision: 0, storage_generation: 1 }
  const session = { link: { kind: "bluetooth" }, lastStatus, factoryReset() { writes++ } }
  workspace.current = () => session
  page.confirmFactoryReset()
  confirm({ confirm: true })
  lastStatus.card_id = 2
  confirm({ confirm: true })
  assert.equal(writes, 0)
})

test("照片锁定上传前的卡，切换通道期间换卡取消发送", async () => {
  const session = new FrameSession({ kind: "bluetooth" })
  session.lastStatus = { card_id: 7, usb_revision: 1, storage_generation: 2 }
  session.transport = async () => session
  session.syncClock = async () => { session.lastStatus.card_id = 8 }
  session.sendFrame = async () => assert.fail("旧请求不应写入新卡")
  await assert.rejects(session.uploadFrame(new ArrayBuffer(16), "sd", "a.bin"), /SD 卡已变化/)
  session.link.request = async (method, path, options) => {
    assert.equal(path, "/frame/transfer")
    assert.equal(options.headers["X-Lumen-Frame-Target"], "8/1/2")
    return { status: 409, body: Buffer.from("changed") }
  }
  delete session.sendFrame
  await assert.rejects(session.uploadFrame(new ArrayBuffer(16), "sd", "a.bin"), /changed/)
})

test("未挂载重连保留编辑内容，页面重建恢复本地草稿，文件冲突时另存", () => {
  const cache = new Map()
  global.wx = {
    getStorageSync: key => cache.get(key), setStorageSync: (key, value) => cache.set(key, value),
    removeStorageSync: key => cache.delete(key), showModal: opts => opts.success({ confirm: true }),
  }
  const volume = { identity: "A", card: 11, generation: 1, resetEpoch: 0 }
  const page = loadPage("widgets")
  page.listStorage = volume
  page.owner = { identity: "A" }
  page.open("memo", { id: "memo.bin", revision: "v1" })
  page.updateMemo({ body: "draft", checked: [0] })
  page.pageHidden = true
  page.bindSession({ identity: "A", lastStatus: { mounted: false } })
  assert.equal(page.data.body, "draft")
  const reopened = loadPage("widgets")
  reopened.listStorage = volume
  reopened.open("memo", { id: "memo.bin", revision: "v2" })
  assert.equal(reopened.data.body, "draft")
  assert.deepEqual(reopened.data.checked, [0])
  assert.equal(reopened.data.editing, "")
  reopened.clearDraft()
  assert.equal(cache.size, 0)
})

test("组件补登记失败仍向编辑器传递刚写入的修订号", async () => {
  const session = new FrameSession({ kind: "bluetooth" })
  session.transport = async () => session
  session.syncClock = async () => {}
  session.sendFrame = async () => {
    throw Object.assign(new Error("saved"), { saved: true, id: "memo.bin", registered: false, revision: "new" })
  }
  session.registerWidget = async () => { throw new Error("timeout") }
  await assert.rejects(session.saveWidget(null, "memo.bin", null, { guard: "1/2/3/4/old" }),
    { saved: true, registered: false, revision: "new" })
})

test("新备忘录登记失败后再次保存沿用同一文件和新修订号", async () => {
  global.wx = { nextTick: fn => fn() }
  const widget = require("../miniprogram/frame/widget")
  const { storageSnapshot } = require("../miniprogram/frame/widget-target")
  const original = widget.encode
  const page = loadPage("widgets")
  const status = { identity: "A", card_id: 1, usb_revision: 0, storage_generation: 1, gallery_version: 5 }
  const ids = []
  const session = {
    identity: "A", status: async () => status,
    widgets: async () => ({ widgets: [{ id: ids[0], exists: true, revision: "r2" }] }),
    async saveWidget(frame, id, progress, signal) {
      ids.push(id)
      if (ids.length === 1) {
        status.gallery_version++
        throw Object.assign(new Error("saved"), { saved: true, registered: false, revision: "r2" })
      }
      assert.equal(signal.guard, "1/0/1/6/r2")
      return { registered: true, queued: false, revision: "r3" }
    },
  }
  workspace.current = () => session
  page.owner = page.pageSession = session
  page.editStorage = storageSnapshot(status)
  page.setData({ kind: "memo", body: "draft", previewReady: true })
  page.model = () => ({ kind: "memo", layout: "grid", body: "draft", marks: [] })
  widget.encode = () => new ArrayBuffer(16)
  try {
    await page.save()
    await page.save()
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
    assert.equal(page.editRevision, "r3")
  } finally {
    widget.encode = original
  }
})

test("草稿确认时换卡，恢复与丢弃都不能修改新卡或清除原稿", () => {
  const cache = new Map()
  let reply
  global.wx = {
    getStorageSync: key => cache.get(key), setStorageSync: (key, value) => cache.set(key, value),
    removeStorageSync: key => cache.delete(key), showModal: o => { reply = o.success },
  }
  const session = { identity: "A", lastStatus: { identity: "A", mounted: true, card_id: 1 } }
  workspace.current = () => session
  const page = loadPage("widgets")
  page.pageSession = session
  page.listStorage = { identity: "A", card: 1 }
  const item = { id: "memo.bin", revision: "v1" }
  page.open("memo", item)
  page.updateMemo({ body: "card A" })
  page.flushDraft()
  const reopened = loadPage("widgets")
  reopened.pageSession = session
  reopened.listStorage = page.listStorage
  reopened.open("memo", { ...item, revision: "v2" })
  session.lastStatus.card_id = 2
  reopened.listStorage = { identity: "A", card: 2 }
  reply({ confirm: true })
  reply({ cancel: true })
  assert.equal(reopened.data.kind, "")
  assert.equal(cache.size, 1)
  assert.equal(cache.get(page.draftKey).content.body, "card A")
})

function offlineMemoFixture() {
  const cache = new Map()
  global.wx = {
    getStorageSync: key => cache.get(key), setStorageSync: (key, value) => cache.set(key, value),
    removeStorageSync: key => cache.delete(key), showModal: options => options.success({ confirm: true }),
  }
  function open(identity) {
    const session = identity ? { identity, lastStatus: { identity, mounted: true, card_id: 1 } } : null
    workspace.current = () => session
    const page = loadPage("widgets")
    page.preview = () => {}
    page.loadItems = () => {}
    page.pageSession = session
    page.open("memo")
    return page
  }
  return { open, cache }
}

test("已连接时恢复离线稿，后续编辑只在确认的相框恢复", () => {
  const { open, cache } = offlineMemoFixture()
  const offline = open()
  offline.updateMemo({ body: "offline" })
  offline.back()
  const a = open("A")
  assert.equal(a.data.body, "offline")
  assert.equal(cache.has("lf-draft:offline"), false)
  a.updateMemo({ body: "A only" })
  a.back()
  assert.equal(open("B").data.body, "")
  assert.equal(open("A").data.body, "A only")
})

test("自动重连时保留同一张卡原有的新建稿和恢复稿", () => {
  const { open } = offlineMemoFixture()
  const a = open("A")
  a.updateMemo({ body: "first" })
  a.back()
  const offline = open()
  offline.updateMemo({ body: "second" })
  offline.bindSession(a.pageSession)
  offline.back()
  assert.equal(open("B").data.body, "")
  const latest = open("A")
  assert.equal(latest.data.body, "second")
  latest.clearDraft()
  assert.equal(open("A").data.body, "first")
})

test("迁移写入失败时保留原离线稿，恢复空间后重试只写相框稿", () => {
  const { open, cache } = offlineMemoFixture()
  const offline = open()
  offline.updateMemo({ body: "original" })
  offline.flushDraft()
  const write = wx.setStorageSync
  wx.setStorageSync = () => { throw new Error("quota") }
  const a = open("A")
  assert.equal(a.data.kind, "")
  assert.match(a.data.error, /空间/)
  offline.bindSession(a.pageSession)
  offline.updateMemo({ body: "private" })
  wx.setStorageSync = write
  offline.back()
  assert.equal(cache.has("lf-draft:offline"), false)
  assert.equal(open("B").data.body, "")
  assert.equal(open("A").data.body, "private")
})

test("离线草稿连接后迁移，存储满时返回保留编辑器和原稿", () => {
  const cache = new Map()
  global.wx = {
    getStorageSync: key => cache.get(key), setStorageSync: (key, value) => cache.set(key, value),
    removeStorageSync: key => cache.delete(key),
  }
  const page = loadPage("widgets")
  page.preview = () => {}
  page.open("memo")
  page.updateMemo({ body: "offline" })
  page.flushDraft()
  assert.equal(cache.get("lf-draft:offline").content.body, "offline")
  const session = { identity: "A", lastStatus: { identity: "A", mounted: true, card_id: 1 } }
  workspace.current = () => session
  page.bindSession(session)
  assert.equal(cache.has("lf-draft:offline"), false)
  assert.equal(cache.get(page.draftKey).content.body, "offline")
  wx.setStorageSync = () => { throw new Error("quota") }
  page.updateMemo({ body: "changed" })
  page.back()
  assert.equal(page.data.kind, "memo")
  assert.equal(page.data.body, "changed")
  assert.match(page.data.error, /空间/)
  assert.equal(cache.get(page.draftKey).content.body, "offline")
})

test("确认落盘后显示失败或回执断开仍保留组件修订号", async () => {
  for (const failure of ["failed", "offline"]) {
    const session = new FrameSession({ kind: "bluetooth", async request(method) {
      if (method === "POST") return { status: 202, body: Buffer.from(JSON.stringify({
        id: 7, queued: true, registered: true, revision: "v2", gallery_version: 12,
      })) }
      if (failure === "offline") throw new Error("disconnect")
      return { status: 200, body: Buffer.from(JSON.stringify({ stage: "failed" })) }
    } })
    let accepted
    const result = await session.sendFrame(new ArrayBuffer(16), "sd", "memo.bin", null, true,
      { signal: { accepted: receipt => { accepted = receipt } } })
    assert.equal(accepted.revision, "v2")
    assert.equal(result.revision, "v2")
    assert.equal(result.displayUnconfirmed, true)
    assert.equal(result.registered, true)
  }
})

test("断开与忘记设备确认后切板不触碰新会话或历史", () => {
  const calls = []
  let reply
  const connector = require("../miniprogram/frame/connector")
  const original = connector.setManualOffline
  connector.setManualOffline = () => calls.push("disconnect")
  global.wx = {
    showModal: o => { reply = o.success }, getStorageSync: () => ({ identity: "A" }),
    removeStorageSync: key => calls.push(key), showToast() {},
  }
  try {
    for (const method of ["forgetDevice", "disconnectCurrent"]) {
      let session = { identity: "A" }
      workspace.current = () => session
      const page = loadPage("firmware")
      page[method]()
      session = { identity: "B" }
      reply({ confirm: true })
    }
    assert.deepEqual(calls, [])
  } finally {
    connector.setManualOffline = original
  }
})

test("系统选图和固件文件逆序回调只采用最后一次选择", () => {
  const session = { identity: "A" }
  workspace.current = () => session
  const media = [], files = []
  global.wx = {
    chooseMedia: o => o.success({ tempFiles: [{ tempFilePath: String(media.length) }] }),
    getImageInfo: o => media.push(o),
    chooseMessageFile: o => o.success({ tempFiles: [{ path: "file", name: String(files.length), size: 512 }] }),
    getFileSystemManager: () => ({ readFile: o => files.push(o) }),
  }
  const compose = loadPage("compose")
  compose.choosePicture()
  compose.choosePicture()
  media[1].success({ width: 300, height: 400 })
  media[0].fail()
  assert.equal(compose.data.picture, "1")
  assert.equal(compose.data.error, "")
  const settings = loadPage("firmware")
  settings.data.upgradeBlocked = false
  settings.useImage = (_, name) => { settings.image = name }
  settings.chooseLocal()
  settings.chooseLocal()
  files[1].success({ data: {} })
  files[0].success({ data: {} })
  assert.equal(settings.image, "1")
})

test("图库时长菜单过期时不打开二级弹窗，确认后换卡不提交", () => {
  const session = { identity: "A", lastStatus: { identity: "A", mounted: true, card_id: 1 } }
  workspace.current = () => session
  let choose, confirm
  global.wx = { showActionSheet: o => { choose = o.success }, showModal: o => { confirm = o.success } }
  const page = loadPage("gallery")
  page.setData({ selected: "a.bin", rule: { id: "a.bin" } })
  page.picturesVolume = { identity: "A", card: 1 }
  page.savePhotoRule = () => assert.fail("expired rule")
  page.choosePhotoDuration()
  page.pageHidden = true
  choose({ tapIndex: 5 })
  assert.equal(confirm, undefined)
  page.pageHidden = false
  page.choosePhotoDuration()
  choose({ tapIndex: 5 })
  session.lastStatus.card_id = 2
  confirm({ confirm: true, content: "15" })
})

test("首页旧网络状态迟到时不能覆盖新查询或手动输入", async () => {
  const pending = []
  const session = { link: { kind: "bluetooth" }, wifiStatus: () => new Promise(resolve => pending.push(resolve)) }
  workspace.current = () => session
  const page = loadPage("connect")
  const first = page.loadDeviceWifi()
  const second = page.openDeviceWifi()
  page.editWifiSsid({ detail: { value: "typed" } })
  pending[1]({ ssid: "current" })
  await second
  pending[0]({ ssid: "old" })
  await first
  assert.equal(page.data.wifiSsid, "typed")
  assert.equal(page.data.wifi.ssid, "current")
})

test("恢复出厂确认途中切到后台，回到原会话也不能继续", () => {
  let reply
  global.wx = { showModal: options => { reply = options.success } }
  const page = loadPage("firmware")
  const session = { link: { kind: "bluetooth" }, lastStatus: { mounted: true, card_id: 4, usb_revision: 0, storage_generation: 1 } }
  workspace.current = () => session
  page.factoryReset = () => assert.fail("expired reset")
  page.confirmFactoryReset()
  reply({ confirm: true })
  page.onHide()
  page.pageHidden = false
  reply({ confirm: true })
})

test("写卡回执到达即绑定文件，等待刷新时隐藏页面也沿用原 ID", async () => {
  const widget = require("../miniprogram/frame/widget")
  const original = widget.encode
  const status = { identity: "A", mounted: true, card_id: 1, usb_revision: 0, storage_generation: 1, gallery_version: 5 }
  const page = loadPage("widgets")
  let savedId
  global.wx = { nextTick: fn => fn() }
  const session = {
    identity: "A", lastStatus: status, status: async () => status,
    async saveWidget(frame, id, progress, signal) {
      savedId = id
      signal.accepted({ revision: "written", gallery_version: 6 })
      page.onHide()
      return { displayUnconfirmed: true, revision: "written" }
    },
  }
  workspace.current = () => session
  page.owner = page.pageSession = session
  page.open("memo")
  page.setData({ body: "draft", previewReady: true })
  page.model = () => ({ kind: "memo", layout: "grid", body: "draft", marks: [] })
  widget.encode = () => new ArrayBuffer(16)
  try {
    await page.save()
    assert.ok(savedId)
    assert.equal(page.data.editing, savedId)
    assert.equal(page.editRevision, "written")
  } finally {
    widget.encode = original
  }
})

function previewFixture() {
  const storage = new Map()
  global.wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    showToast() {},
  }
  const session = {
    identity: "A", link: { kind: "bluetooth" }, label: () => "A",
    lastStatus: { identity: "A", mounted: true, card_id: 10, usb_revision: 1, storage_generation: 2 },
    renameFrame: async () => ({ id: "new.bin", name: "new" }),
  }
  workspace.current = () => session
  const page = loadPage("gallery")
  page.previewRequest = 0
  page.cachedSession = session
  page.picturesVolume = { identity: "A", card: 10, usb: 1, generation: 2 }
  page.data.pictures = [{ id: "old.bin", name: "old", revision: "v1", removable: true }]
  const open = () => page.openPicture({ currentTarget: { dataset: { id: "old.bin" } } })
  return { page, session, open, storage }
}

test("重命名失败后原预览仍能结束加载", async () => {
  const { page, session, open } = previewFixture()
  let finish
  page.loadThumb = () => new Promise(resolve => { finish = resolve })
  const pending = open()
  session.renameFrame = async () => { throw new Error("名称重复") }
  await page.saveRename("new.bin")
  finish("old.bmp")
  await pending
  assert.equal(page.data.preview, "old.bmp")
  assert.equal(page.data.previewLoading, false)
  assert.ok(page.data.error)
})

test("改名复用已加载的图片并按新文件名保存缓存", async () => {
  const { page, open, storage } = previewFixture()
  page.loadThumb = async () => "old.bmp"
  await open()
  await page.saveRename("new.bin")
  assert.equal(page.data.selected, "new.bin")
  assert.equal(page.data.preview, "old.bmp")
  assert.match(storage.get("lumenfolio-thumb-cache-v1")[0].key, /new\.bin/)
  page.holdPreview("")
})

test("预览尚未完成时改名，旧请求回包不会覆盖新图", async () => {
  const { page, open } = previewFixture()
  let finish
  page.loadThumb = (_, picture) => picture.id === "old.bin"
    ? new Promise(resolve => { finish = resolve }) : Promise.resolve("new.bmp")
  const pending = open()
  await page.saveRename("new.bin")
  finish("old.bmp")
  await pending
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.preview, "new.bmp")
  assert.equal(page.data.previewLoading, false)
  page.holdPreview("")
})

test("离线缓存失效后移除坏图并提示重连", async () => {
  const { page, session } = previewFixture()
  const { thumbCacheKey } = require("../miniprogram/frame/gallery-cache")
  workspace.current = () => null
  page.cacheOwner = session
  page.thumbCache = new Map([[thumbCacheKey(session, page.data.pictures[0]), "broken.bmp"]])
  page.setData({ selected: "old.bin", snapshot: true, preview: "broken.bmp" })
  await page.onPreviewError({ currentTarget: { dataset: { path: "broken.bmp" } } })
  assert.equal(page.data.preview, "")
  assert.equal(page.thumbCache.size, 0)
  assert.match(page.data.previewError, /连接相框/)
})

test("拔卡中断预览后立即停止加载，忽略迟到结果", async () => {
  const { page, session, open } = previewFixture()
  let finish
  page.loadThumb = () => new Promise(resolve => { finish = resolve })
  const pending = open()
  page.onFrameStatus(session, { mounted: false })
  finish("old.bmp")
  await pending
  assert.equal(page.data.previewLoading, false)
  assert.equal(page.data.preview, "")
  assert.ok(page.data.previewError)
})

test("已完成的上传和待核对的回执仅在原相框原卡显示", async () => {
  for (const next of ["device", "card", "disconnect"]) {
    const { session } = previewFixture()
    wx.createOffscreenCanvas = () => ({})
    const page = loadPage("compose")
    page.onLoad()
    page.onFrameStatus(session, session.lastStatus)
    page.data.picture = "one.jpg"
    page.retryFrame = { key: ["A", "bluetooth", page.previewKey(), page.data.algorithm].join("|"), frame: new Uint8Array(2) }
    session.uploadFrame = async () => {
      if (next === "card") throw Object.assign(new Error("回执中断"), { saved: true })
      return "画面已送达面板"
    }
    await page.upload()
    page.onFrameStatus(session, { ...session.lastStatus, display_state: "busy" })
    page.onFrameStatus(session, { ...session.lastStatus, display_state: "idle", display_result: "ok" })
    assert.equal(page.data.percent, 100)
    assert.equal(page.data.checkGallery, true)
    const owner = next === "device" ? { ...session, identity: "B" } : next === "card" ? session : null
    page.onFrameStatus(owner, owner && { ...owner.lastStatus, card_id: next === "card" ? 11 : 10 })
    assert.equal(page.data.checkGallery, false)
    assert.equal(page.data.progress, "")
    assert.equal(page.data.percent, -1)
    assert.equal(page.data.picture, "one.jpg")
  }
})

test("换图成功后清除旧名称和校验提示，取消选择保留原输入", () => {
  previewFixture()
  const page = loadPage("compose")
  page.editPhotoName({ detail: { value: "bad/name" } })
  wx.chooseMedia = () => {}
  page.choosePicture()
  assert.ok(page.data.photoNameError)
  wx.chooseMedia = options => options.success({ tempFiles: [{ tempFilePath: "new.jpg" }] })
  wx.getImageInfo = options => options.success({ width: 1200, height: 1600 })
  page.choosePicture()
  assert.equal(page.data.photoName, "")
  assert.equal(page.data.photoNameError, "")
})

test("设置切页后保留同一相框已确认的移动磁盘模式", () => {
  const { session } = previewFixture()
  const page = loadPage("firmware")
  page.owner = page.pageSession = page.wifiSession = session
  page.syncPlaylist = () => {}
  page.applyWifi({ usb_disk: 1, usb_state: "idle" })
  page.onHide()
  page.bindSession(session)
  assert.equal(page.data.usbDiskMode, 1)
  assert.equal(page.data.usbDiskShort, "移动磁盘")
  page.bindSession(null)
  assert.equal(page.data.usbDiskMode, null)
})

test("深色模式切方格备忘录保留浅色文字并作废旧格式读取", () => {
  global.wx = {
    getSystemInfoSync: () => ({ theme: "dark" }),
    getAppBaseInfo: () => ({ theme: "dark" }),
    getStorageSync: () => undefined,
    setStorageSync: () => {},
    removeStorageSync: () => {},
  }
  const page = loadPage("widgets")
  page.preview = () => {}
  page.open("memo")
  page.setData({ title: "待办", body: "内容" })
  let injected = null
  page.editor = { setContents: ({ delta }) => { injected = delta } }
  page.editorRead = {}
  page.chooseMemoStyle({ currentTarget: { dataset: { layout: "grid" } } })
  assert.equal(page.editorRead, null)
  assert.ok(injected && injected.ops.some(op => op.attributes?.color === "#f4eee2"))
})

test("退出组件编辑器后迟到的删除失败不污染新状态", async () => {
  const { session } = previewFixture()
  const page = loadPage("widgets")
  page.owner = page.pageSession = session
  page.editStorage = { identity: session.identity, card: 10, usb: 0, generation: 1, version: 1, resetEpoch: 0 }
  page.editRevision = "rev1"
  page.setData({ kind: "memo", editing: "LF-memo-1.bin", busy: false })
  let rejectRemove
  let removeCalled
  const removeStarted = new Promise(resolve => { removeCalled = resolve })
  session.status = async () => ({
    identity: session.identity, mounted: true, card_id: 10, usb_revision: 0,
    storage_generation: 1, gallery_version: 1, factory_reset_epoch: 0,
  })
  session.widgets = async () => ({
    widgets: [{ id: "LF-memo-1.bin", exists: true, revision: "rev1" }],
  })
  session.removeWidget = () => new Promise((_, reject) => {
    rejectRemove = reject
    removeCalled()
  })
  const pending = page.confirmCloseWidget("LF-memo-1.bin")
  assert.equal(page.data.busy, true)
  await removeStarted
  page.cancelPending()
  assert.equal(page.data.busy, false)
  page.setData({ kind: "memo", editing: "LF-memo-2.bin", busy: true, error: "" })
  rejectRemove(new Error("network fail"))
  await pending
  assert.equal(page.data.busy, true)
  assert.equal(page.data.error, "")
})

test("A 板已有新建草稿时仍优先提示离线草稿并保留原有草稿", () => {
  const { open, cache } = offlineMemoFixture()
  const a = open("A")
  a.updateMemo({ body: "first" })
  a.back()
  const offline = open()
  offline.updateMemo({ body: "offline-new" })
  offline.back()
  assert.equal(cache.has("lf-draft:offline"), true)
  const aAgain = open("A")
  assert.equal(aAgain.data.body, "offline-new")
  assert.equal(cache.has("lf-draft:offline"), false)
  assert.equal(open("B").data.body, "")
  aAgain.clearDraft()
  assert.equal(open("A").data.body, "first")
})

test("天气定位、查询、忙碌或拔卡期间忽略保存地点", async () => {
  const { session } = previewFixture()
  const page = loadPage("widgets")
  page.pageSession = session
  let calls = 0
  page.syncPlaylist = () => { calls += 1; return Promise.resolve() }
  page.setData({
    kind: "weather",
    playlist: { weather: { enabled: false, hours: 12, minutes: 30 } },
    selectedPlace: { city: "苏州", name: "姑苏区", latitude: 31.3, longitude: 120.6 },
  })
  for (const flag of [{ cardMissing: true }, { busy: true }, { locating: true }, { searchingCity: true }]) {
    page.setData({ cardMissing: false, busy: false, locating: false, searchingCity: false, weatherError: "keep", ...flag })
    await page.savePlace()
    await page.updateWeather({ enabled: true })
    assert.equal(calls, 0)
    assert.equal(page.data.weatherError, "keep")
  }
})

test("图库重命名结束时若已离页或拔卡不再预取缩略图", async () => {
  const { session } = previewFixture()
  const page = loadPage("gallery")
  let prefetched = 0
  page.prefetchThumbs = () => { prefetched += 1 }
  page.loadedStorage = page.picturesVolume = { identity: session.identity, card: 10, usb: 0, generation: 1, version: 1, resetEpoch: 0 }
  page.setData({
    source: "sd",
    selected: "a.bin",
    pictures: [{ id: "a.bin", name: "a", revision: "r1", isWidget: false }],
  })
  session.renameFrame = async () => {
    page.unmounted = true
    throw new Error("boom")
  }
  await page.saveRename("b")
  assert.equal(prefetched, 0)
})

test("saveWidget 校时瞬态失败不阻断保存组件", async () => {
  const session = new FrameSession({ kind: "bluetooth", async request() {
    return { status: 200, body: Buffer.from("{}") }
  } })
  let saved = false
  session.withTransferChannel = async fn => fn({
    syncClock: async () => { throw new Error("clock timeout") },
    sendFrame: async () => { saved = true; return { queued: true, id: 1 } },
  })
  const result = await session.saveWidget(new ArrayBuffer(8), "LF-memo-1.bin")
  assert.equal(saved, true)
  assert.equal(result.id, 1)
})
