const test = require("node:test")
const assert = require("node:assert/strict")
const workspace = require("../miniprogram/frame/workspace")
const { frameVolumeGuard } = require("../miniprogram/frame/widget-target")

const tick = () => new Promise(resolve => setImmediate(resolve))
const first = { enabled: true, minutes: 5, weather: { enabled: true, minutes: 15, hours: 6 } }
const second = { enabled: true, minutes: 60, weather: { enabled: true, minutes: 120, hours: 24 } }

function setup(t, name) {
  const requests = []
  const session = {
    identity: "frame",
    link: { kind: "wifi" },
    lastStatus: {
      identity: "frame", mounted: true, card_id: 10, usb_revision: 0,
      storage_generation: 1, factory_reset_epoch: 0, gallery_version: 1,
    },
    settings: first,
    async playlist(rule, guard) {
      requests.push({ rule, guard })
      return this.settings
    },
  }
  t.mock.method(workspace, "current", () => session)
  let page
  global.Page = definition => { page = { ...definition, data: { ...definition.data } } }
  const modulePath = require.resolve("../miniprogram/pages/" + name + "/index")
  delete require.cache[modulePath]
  require(modulePath)
  delete global.Page
  page.setData = patch => Object.assign(page.data, patch)
  page.pageSession = page.owner = session
  page.setData({ connected: true, kind: name === "widgets" ? "weather" : "" })
  const toggle = () => {
    const event = { detail: { value: false } }
    if (name === "firmware") page.togglePlaylist(event)
    else page.toggleWeather(event)
  }
  const notify = patch => {
    session.lastStatus = { ...session.lastStatus, ...patch }
    page.onFrameStatus(session, session.lastStatus, false)
  }
  return { page, session, requests, toggle, notify }
}

for (const name of ["firmware", "widgets"]) {
  test(`${name} 写入后换卡先读新设置，开关只提交新卡时长`, async t => {
    const { page, session, requests, toggle, notify } = setup(t, name)
    await page.syncPlaylist()
    toggle()
    await tick()
    assert.equal(requests[1].guard, "10/0/1")
    assert.equal(frameVolumeGuard(page.playlistStorage), "10/0/1")

    session.settings = second
    notify({ card_id: 20, storage_generation: 2 })
    assert.equal(page.data.playlist, null)
    assert.equal(page.data.playlistBusy, true)
    notify({})
    toggle()
    await tick()
    assert.equal(requests.length, 3)
    assert.equal(requests[2].rule, undefined)
    assert.deepEqual(page.data.playlist, second)
    toggle()
    await tick()
    const expected = name === "firmware" ? { enabled: false, minutes: 60 } :
      { id: "@weather", enabled: false, minutes: 120, hours: 24 }
    assert.deepEqual(requests[3], { rule: expected, guard: "20/0/2" })
  })

  test(`${name} 挂载、USB、重置代次先于通知变化时只重读，缺失校验字段阻止写入`, async t => {
    const { page, session, requests, toggle } = setup(t, name)
    await page.syncPlaylist()
    for (const change of [{ storage_generation: 2 }, { usb_revision: 1 }, { factory_reset_epoch: 1 }]) {
      Object.assign(session.lastStatus, change)
      session.settings = structuredClone(second)
      toggle()
      await tick()
      assert.equal(requests.at(-1).rule, undefined)
      assert.deepEqual(page.data.playlist, second)
    }
    assert.equal(requests.length, 4)
    delete session.lastStatus.usb_revision
    toggle()
    await tick()
    toggle()
    await tick()
    assert.ok(requests.every(request => !request.rule))
  })

  test(`${name} 新卡加载后丢弃旧卡迟到的读取和写入结果`, async t => {
    const { page, session, requests, notify } = setup(t, name)
    let finish
    session.settings = new Promise(resolve => { finish = resolve })
    const oldRead = page.syncPlaylist()
    session.settings = second
    notify({ storage_generation: 2 })
    await tick()
    finish(first)
    await oldRead
    assert.deepEqual(page.data.playlist, second)
    assert.equal(frameVolumeGuard(page.playlistStorage), "10/0/2")

    let reject
    session.settings = new Promise((_, fail) => { reject = fail })
    const oldWrite = name === "firmware"
      ? page.syncPlaylist({ enabled: false, minutes: 60 })
      : page.updateWeather({ enabled: false })
    assert.equal(requests.at(-1).guard, "10/0/2")
    session.settings = first
    notify({ mounted: false })
    assert.equal(page.data.playlist, null)
    assert.equal(page.data.playlistBusy, false)
    notify({ mounted: true, storage_generation: 3 })
    await tick()
    reject(new Error("旧卡写入失败"))
    await oldWrite
    assert.deepEqual(page.data.playlist, first)
    assert.equal(page.data.playlistError, "")
    assert.equal(frameVolumeGuard(page.playlistStorage), "10/0/3")
  })

  test(`${name} 新卡读取失败保留重试入口，旧设置不能继续写入`, async t => {
    const { page, session, requests, toggle, notify } = setup(t, name)
    await page.syncPlaylist()
    if (name === "widgets") {
      page.setData({ editingPlace: true, selectedPlace: { city: "上海" } })
    }
    session.settings = Promise.reject(new Error("新卡读取失败"))
    notify({ card_id: 20 })
    await tick()
    assert.equal(page.data.playlist, null)
    assert.equal(page.data.playlistBusy, false)
    assert.ok(page.data.playlistError)
    if (name === "widgets") {
      assert.equal(page.data.editingPlace, false)
      assert.equal(page.data.selectedPlace, null)
    }
    toggle()
    assert.equal(requests.length, 2)
    session.settings = second
    if (name === "firmware") page.retryPlaylist()
    else page.retryWeather()
    await tick()
    assert.deepEqual(page.data.playlist, second)
    assert.equal(page.data.playlistError, "")
    assert.ok(requests.every(request => !request.rule))
  })

  test(`${name} 仅图库版本变化允许同卡保存，旧快照缺失只能重新读取`, async t => {
    const { page, requests, toggle, notify } = setup(t, name)
    await page.syncPlaylist()
    notify({ gallery_version: 2 })
    toggle()
    await tick()
    assert.equal(requests.length, 2)
    assert.equal(requests[1].guard, "10/0/1")
    assert.equal(requests[1].rule.enabled, false)
    page.playlistStorage = null
    toggle()
    await tick()
    assert.equal(requests.length, 3)
    assert.equal(requests.at(-1).rule, undefined)
    assert.equal(frameVolumeGuard(page.playlistStorage), "10/0/1")
  })

  test(`${name} 电脑接管期间撤销编辑，弹出后重读同卡配置`, async t => {
    const { page, session, requests, toggle, notify } = setup(t, name)
    await page.syncPlaylist()
    page.setData({ diskBusy: true })
    notify({ usb_state: "connected" })
    toggle()
    assert.equal(requests.length, 1)
    assert.equal(page.data.playlist, null)
    session.settings = second
    session.lastStatus = { ...session.lastStatus, usb_state: "idle", usb_revision: 1 }
    page.setData({ diskBusy: false, wifi: {} })
    page.onFrameStatus(session, session.lastStatus, true)
    await tick()
    assert.equal(requests.length, 2)
    assert.deepEqual(page.data.playlist, second)
    assert.equal(frameVolumeGuard(page.playlistStorage), "10/1/1")
  })

  test(`${name} 状态通知晚于旧请求结束时，丢弃旧卡失败提示并读取新卡`, async t => {
    const { page, session, notify } = setup(t, name)
    await page.syncPlaylist()
    let rejectOld
    session.settings = new Promise((_, reject) => { rejectOld = reject })
    const pending = page.syncPlaylist()
    session.settings = second
    session.lastStatus = { ...session.lastStatus, card_id: 20 }
    rejectOld(new Error("A 卡请求失败"))
    await pending
    notify({})
    await tick()
    assert.deepEqual(page.data.playlist, second)
    assert.equal(page.data.playlistError, "")
    assert.equal(page.data.playlistBusy, false)
  })

  test(`${name} 换卡前打开的时长选项不能改写新卡`, async t => {
    const { page, session, requests, notify } = setup(t, name)
    await page.syncPlaylist()
    let confirm
    global.wx = {
      showModal(options) { confirm = () => options.success({ confirm: true, content: "35" }) },
      showActionSheet(options) { confirm = () => options.success({ tapIndex: 1 }) },
    }
    t.after(() => { delete global.wx })
    if (name === "firmware") page.selectPresetDuration({ currentTarget: { dataset: { minutes: "custom" } } })
    else page.chooseHours()
    session.settings = second
    notify({ usb_revision: 1 })
    await tick()
    confirm()
    await tick()
    assert.equal(requests.length, 2)
    assert.ok(requests.every(request => !request.rule))
    assert.deepEqual(page.data.playlist, second)
  })
}
