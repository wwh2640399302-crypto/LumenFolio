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
