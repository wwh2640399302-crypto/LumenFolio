const assert = require("node:assert/strict")
const path = require("node:path")

const modulePath = path.resolve(__dirname, "../miniprogram/pages/widgets/index.js")
let definition = null
const originalPage = global.Page
global.Page = (page) => { definition = page }
try {
  delete require.cache[modulePath]
  require(modulePath)
} finally {
  global.Page = originalPage
}

const page = { ...definition, data: { ...definition.data } }
page.setData = function setData(patch, callback) {
  Object.assign(this.data, patch)
  if (callback) callback()
}
page.preview = () => {}
page.syncPlaylist = () => {}

assert.doesNotThrow(() => page.open("weather", { kind: "weather", id: "weather.bin" }))
assert.equal(page.data.kind, "weather")
assert.equal(page.data.heading, "天气")
assert.match(page.data.date, /^\d{4}-\d{2}-\d{2}$/)
console.log("widget open weather ok")
