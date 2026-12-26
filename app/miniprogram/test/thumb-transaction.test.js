const test = require("node:test")
const assert = require("node:assert/strict")
const thumb = require("../miniprogram/frame/thumb")

function runtime(t) {
  const files = new Map()
  const store = new Map()
  global.wx = {
    env: { USER_DATA_PATH: "local" },
    getStorageSync: key => store.get(key),
    setStorageSync: (key, value) => store.set(key, value),
    getFileSystemManager: () => ({
      writeFile({ filePath, data, success }) { files.set(filePath, data); success() },
      unlinkSync(path) { files.delete(path) },
    }),
  }
  t.after(() => { delete global.wx })
  return files
}

for (const [kind, limit] of [["thumb", 6], ["cover", 16]]) {
  test(kind + " 满槽后提交失败，旧索引仍指向原图", async t => {
    const files = runtime(t)
    const write = key => thumb.writeThumbnail(key, {
      kind,
      commit: path => kind === "thumb"
        ? thumb.cacheThumbnail(null, key, path)
        : thumb.saveCover("A", key, path),
    })
    const find = kind === "thumb" ? thumb.findThumb : thumb.findCover
    for (let i = 0; i < limit; i++) await write(String(i))
    const set = wx.setStorageSync
    wx.setStorageSync = () => { throw Error("quota") }
    await assert.rejects(write("next"), /缓存/)
    assert.equal(await thumb.reclaimThumbSpace(new Set(), 999), 0)
    for (let i = 0; i < limit; i++) assert.equal(files.get(find(String(i))), String(i))
    wx.setStorageSync = set
    await write("next")
    assert.equal(find("0"), "")
    assert.equal(files.get(find("next")), "next")
    assert.equal(files.size, limit)
  })
}

test("在途写入独占槽位，全部占用时拒绝覆盖", async t => {
  const files = runtime(t)
  const jobs = Array.from({ length: 6 }, (_, i) => thumb.writeThumbnail(i))
  await assert.rejects(thumb.writeThumbnail(7), /正在使用/)
  assert.equal(new Set(await Promise.all(jobs)).size, 6)
  assert.equal(files.size, 6)
})

test("淘汰首页正在展示的图库图时，直到离页才允许回收", async t => {
  const files = runtime(t)
  const write = key => thumb.writeThumbnail(key, { commit: path => thumb.cacheThumbnail(null, key, path) })
  const active = await write("active")
  thumb.retainFile(active)
  try {
    for (let i = 0; i < 6; i++) await write(String(i))
    assert.equal(files.get(active), "active")
    await assert.rejects(write("blocked"), /正在使用/)
  } finally {
    thumb.releaseFile(active)
  }
  assert.equal(files.has(active), false)
  await write("available")
})
