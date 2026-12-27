const test = require("node:test")
const assert = require("node:assert/strict")
const workspace = require("../miniprogram/frame/workspace")
const { storageSnapshot, checkWidgetTarget } = require("../miniprogram/frame/widget-target")

const status = { identity: "A", card_id: 12, usb_revision: 3, storage_generation: 2, gallery_version: 8 }
const id = "LF-memo-1111111111111.bin"

function makePage() {
  let page
  global.Page = definition => { page = definition }
  const file = require.resolve("../miniprogram/pages/widgets/index")
  delete require.cache[file]
  require(file)
  delete global.Page
  page.setData = (patch, done) => {
    Object.assign(page.data, patch)
    if (done) done()
  }
  page.preview = () => { page.data.previewReady = true }
  return page
}

test("等待字体即锁定保存，切换文稿后旧任务无法提交", async t => {
  const page = makePage()
  const session = { lastStatus: status }
  page.owner = page.pageSession = session
  t.mock.method(workspace, "current", () => session)
  let release
  const pending = new Promise(resolve => { release = resolve })
  page.ensureSongFont = () => pending
  page.loadItems = () => {}
  page.listStorage = storageSnapshot(status)
  page.open("memo", { id, body: "A", title: "A", marks: "gA" })
  page.data.previewReady = true
  const save = page.save()
  assert.equal(page.data.busy, true)
  page.back()
  assert.equal(page.data.busy, false)
  page.open("memo", { id: "LF-memo-2222222222222.bin", body: "B" })
  release(true)
  await save
  assert.equal(page.data.editing, "LF-memo-2222222222222.bin")
  assert.equal(page.data.error, "")
  assert.equal(page.data.busy, false)
})

test("缓存未核对时禁止编辑或覆盖固定日历，换卡拒绝载入旧副本", () => {
  const page = makePage()
  const item = { id, kind: "memo", body: "缓存" }
  global.wx = { getStorageSync: () => ({ identity: "A", card: 11, items: [item] }) }
  page.loadItems = () => {}
  page.bindSession({ identity: "A", lastStatus: status })
  assert.equal(page.data.items.length, 0)
  page.data.items = [item]
  page.edit({ currentTarget: { dataset: { id } } })
  page.choose({ currentTarget: { dataset: { kind: "calendar" } } })
  assert.equal(page.data.kind, "")
})

test("提交组件前比对设备、卡号、挂载代次、USB 写入及版本", async () => {
  const before = storageSnapshot(status)
  const session = { status: async () => status, widgets: async () => ({ widgets: [{ id, exists: true, revision: "a" }] }) }
  assert.equal(await checkWidgetTarget(session, before, id, "a", true), "12/3/2/8/a")
  await assert.rejects(checkWidgetTarget(session, before, id, "b", true), /组件已变化/)
  session.status = async () => ({ ...status, gallery_version: 9 })
  assert.equal(await checkWidgetTarget(session, before, id, "a", true), "12/3/2/9/a")
  await assert.rejects(checkWidgetTarget(session, before, id, null, true), /存储已变化/)
  for (const change of [{ identity: "B" }, { card_id: 13 }, { usb_revision: 4 },
    { storage_generation: 3 }, { mounted: false }]) {
    session.status = async () => ({ ...status, ...change })
    await assert.rejects(checkWidgetTarget(session, before, id, "a", true), /存储已变化/)
  }
})

test("组件缓存命中立即可编辑，目录变化时只补取修订号不同的正文", async t => {
  const { saveWidgets } = require("../miniprogram/frame/gallery-cache")
  const cache = new Map()
  const previous = global.wx
  t.after(() => { global.wx = previous })
  global.wx = {
    getStorageSync: key => cache.get(key),
    setStorageSync: (key, value) => cache.set(key, structuredClone(value)),
    removeStorageSync: key => cache.delete(key),
  }
  const changed = "LF-memo-2222222222222.bin"
  const calls = []
  const session = {
    identity: status.identity, lastStatus: { ...status, mounted: true },
    async widgets() {
      calls.push("list")
      return { available: true, widgets: [id, changed].map(name => ({
        id: name, kind: "memo", exists: true, registered: true, enabled: false,
        has_user_content: true, revision: name === id ? "r1" : "r2",
      })) }
    },
    async widget(name) {
      calls.push(name)
      return { kind: "memo", title: "新标题", body: "新内容" }
    },
  }
  saveWidgets(session, [id, changed].map(name => ({
    id: name, kind: "memo", title: "旧标题", body: "内容", marks: "ABCD", revision: "r1",
    rule: { enabled: true, minutes: 0 },
  })))
  const first = makePage()
  first.bindSession(session)
  assert.equal(first.data.itemsReady, true)
  assert.equal(first.data.itemsLoading, false)
  first.edit({ currentTarget: { dataset: { id } } })
  assert.equal(first.editRevision, "r1")
  assert.equal(first.data.body, "内容")
  assert.deepEqual(calls, [])

  session.lastStatus.gallery_version += 1
  const next = makePage()
  next.bindSession(session)
  assert.equal(next.data.itemsReady, false)
  assert.equal(next.data.items.length, 2)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ["list", changed])
  assert.equal(next.data.itemsReady, true)
  assert.equal(next.data.items[0].rule.enabled, false)
  assert.equal(next.data.items[0].marks, "ABCD")
  assert.equal(next.data.items[1].body, "新内容")

  calls.length = 0
  next.invalidateList(session, id)
  assert.equal(next.data.itemsReady, false)
  assert.equal(cache.size, 0)
  await next.loadItems()
  assert.deepEqual(calls, ["list", id])
  assert.equal(next.data.items[0].body, "新内容")
})

test("同步中存储持续变化时只重试一次，旧清单不能开放编辑", async () => {
  const page = makePage()
  let calls = 0
  const session = {
    identity: status.identity, lastStatus: { ...status, mounted: true },
    async widgets() {
      calls++
      this.lastStatus.gallery_version++
      return { available: true, widgets: [] }
    },
  }
  page.pageSession = session
  await page.loadItems()
  assert.equal(calls, 2)
  assert.equal(page.data.itemsLoading, false)
  assert.equal(page.data.itemsReady, false)
  assert.match(page.data.error, /重新读取/)
})
