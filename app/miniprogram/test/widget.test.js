const assert = require("node:assert/strict")
const almanac = require("../miniprogram/frame/almanac")

assert.equal(almanac.ATLAS_LABELS.length, 112)
assert.equal(almanac.MONTHLY_QUOTES.length, 12)

const sample = almanac.lookup(Date.parse("2026-12-13T00:00:00Z") / 86400000)
assert.equal(sample.valid, true)
assert.equal(sample.lunarMonth, 11)
assert.equal(sample.lunarDay, 5)
assert.equal(sample.cellText, "初五")
assert.match(sample.summary, /马年 · 农历冬月初五 · 星期日 · 9天后冬至/)

const eve = almanac.lookup(Date.parse("2025-01-28T00:00:00Z") / 86400000)
assert.equal(eve.cellKind, "festival")
assert.equal(eve.cellText, "除夕")

const leapSix = almanac.lookup(Date.parse("2025-07-25T00:00:00Z") / 86400000)
assert.equal(leapSix.leap, true)
assert.equal(leapSix.cellText, "闰六月")

const solstice = almanac.lookup(Date.parse("2026-12-22T00:00:00Z") / 86400000)
assert.equal(solstice.cellKind, "term")
assert.equal(solstice.cellText, "冬至")
assert.match(solstice.summary, /今日冬至/)

// 用轻量 mock ctx 验证三类组件排版行为，不依赖原生画布扩展。
function mockCtx() {
  const texts = []
  const rects = []
  const fonts = []
  return {
    texts,
    rects,
    fonts,
    fillStyle: "",
    textAlign: "",
    textBaseline: "",
    set font(v) { this._font = v; fonts.push(v) },
    get font() { return this._font || "" },
    fillRect(x, y, w, h) { rects.push({ x, y, w, h, color: this.fillStyle }) },
    fillText(text, x, y) { texts.push({ text, x, y, color: this.fillStyle, font: this._font }) },
    measureText(text) { return { width: Array.from(text).length * 40 } },
  }
}

const widget = require("../miniprogram/frame/widget")

// 1. 月历：不画“日历”标题，留空时自动填充当月寄语，包含农历与节气。
{
  const ctx = mockCtx()
  const day = Date.parse("2026-12-13T00:00:00Z") / 86400000
  widget.paint(ctx, { kind: "calendar", title: "日历", body: "", target: 0 }, day)
  assert.equal(ctx.texts.some((t) => t.text === "日历"), false)
  assert.equal(ctx.texts.some((t) => t.text === "初五"), true)
  assert.equal(ctx.texts.some((t) => t.text === "冬至"), true)
  assert.equal(ctx.texts.some((t) => t.text === almanac.MONTHLY_QUOTES[11]), true)
}

// 2. 纪念日：双向计时，第一行显示“距离xxx已经或距xxx还有”，支持自定义祝福语。
{
  const day = Date.parse("2026-12-13T00:00:00Z") / 86400000
  const futureCtx = mockCtx()
  widget.paint(futureCtx, { kind: "countdown", title: "新年", body: "岁岁常欢愉", target: day + 19 }, day)
  assert.equal(futureCtx.texts.some((t) => t.text === "距新年还有"), true)
  assert.equal(futureCtx.texts.some((t) => t.text === "19"), true)
  assert.equal(futureCtx.texts.some((t) => t.text === "岁岁常欢愉"), true)

  const pastCtx = mockCtx()
  widget.paint(pastCtx, { kind: "countdown", title: "相恋", body: "", target: day - 365 }, day)
  assert.equal(pastCtx.texts.some((t) => t.text === "距离相恋已经"), true)
  assert.equal(pastCtx.texts.some((t) => t.text === "365"), true)
  assert.equal(pastCtx.texts.some((t) => t.text.includes("+")), false)

  const longWishCtx = mockCtx()
  const longWish = "愿我们年年岁岁常相伴，山川湖海共此时，岁岁平安皆顺遂"
  widget.paint(longWishCtx, { kind: "countdown", title: "周年", body: longWish, target: day - 100 }, day)
  const wishLines = longWishCtx.texts.filter((t) => t.y >= 1260 && t.y <= 1460)
  assert.equal(wishLines.length > 1, true)
  assert.equal(wishLines.map((t) => t.text).join(""), longWish)
}

// 3. 备忘录：按 bold 52px 测宽，并下移到接近横线（y=408, 线在 y=442）。
{
  const ctx = mockCtx()
  widget.paint(ctx, { kind: "memo", title: "清单", body: "第一行", target: 0 }, 20800)
  assert.equal(ctx.fonts.includes("bold 52px sans-serif"), true)
  const row = ctx.texts.find((t) => t.text === "第一行")
  assert.ok(row)
  assert.equal(row.y, 408)
}

// 细格作背景，文字按实际宽度排版，切换版式超长时阻止上传，计划的续行不产生额外任务。
{
  const ctx = mockCtx()
  const grid = { kind: "memo", layout: "grid", title: "方格", body: "字".repeat(650) }
  widget.paint(ctx, grid)
  assert.equal(ctx.texts.length, 25)
  assert.equal(ctx.texts[0].text.length, 26)
  const vertical = ctx.rects.filter(r => r.h === 1600 && r.w === 1)
  assert.equal(vertical.length, 60)
  const rgb = vertical[0].color.slice(1).match(/../g).map(hex => parseInt(hex, 16))
  const dither = require("../miniprogram/frame/dither")
  assert.equal(dither.renderPureSync([...rgb, 255], 1, 1)[0], 4, "细格应编码为蓝墨而非纸白")
  const pure = ["#2d2b55", "#f5f5f0", "#ffc906", "#de5240", "#607ecb", "#949e5a"]
    .map(hex => hex.slice(1).match(/../g).map(value => parseInt(value, 16)))
  assert.deepEqual(pure.map(rgb => dither.renderPureSync([...rgb, 255], 1, 1)[0]), [0, 1, 2, 3, 4, 5],
    "组件六色应按设计纯色直接归类")
  assert.equal(dither.renderSync([148, 158, 90, 255], 1, 1, 0)[0], 2,
    "照片路径仍使用校色 LUT")
  const old = widget.openMemo({ layout: "grid", title: "原标题", body: "原文" })
  assert.equal(old.body, "原标题\n原文")
  assert.equal(widget.gridTitle("\n  今天的安排  \n第二段"), "今天的安排")
  assert.equal(widget.openMemo({ layout: "grid", flow: true, title: "旧标题", body: "新标题" }).body, "新标题")
  assert.throws(() => widget.paint(ctx, { ...grid, body: grid.body + "字" }), /字数超过/)
  const plan = { ...grid, layout: "plan", body: "√ " + "读".repeat(24) + "\n散步" }
  widget.paint(ctx, plan)
  assert.ok(ctx.texts.some(t => t.text === "1 / 2"))
  assert.equal(widget.memoPage(ctx, plan).rows.length, 3)
  assert.equal(widget.memoLayout().id, "lined")
  const styled = { ...plan, body: "任务一\n任务二", checked: [1], style: { size: 44, italic: true, bold: false, underline: true, color: 2 } }
  const rows = widget.memoPage(ctx, styled).rows
  assert.deepEqual(rows.map(row => row.done), [false, true])
  widget.paint(ctx, styled)
  assert.ok(ctx.fonts.includes("italic 44px sans-serif"))
  assert.equal(widget.memoDraft({ ...styled, body: "√ 文字" }).body, "√ 文字")
  assert.throws(() => widget.paint(ctx, { ...plan, body: "任务\n".repeat(11) }), /字数超过/)
}

// 富文本按 Unicode 码点保存，段落对齐与末尾空行往返不丢失。
{
  const draft = widget.memoDraft({ layout: "lined" })
  const delta = { ops: [
    { insert: "晴", attributes: { color: "rgb(222, 82, 64)", fontSize: "36px", bold: true } },
    { insert: "天", attributes: { color: "#607ecb", fontSize: "18px", italic: true, underline: true } },
    { insert: "\n", attributes: { align: "center" } },
    { insert: "🌷", attributes: { fontSize: "20px" } },
    { insert: "\n", attributes: { align: "right" } },
    { insert: "\n" },
  ] }
  const content = widget.readDelta(delta, draft.style)
  assert.equal(content.body, "晴天\n🌷\n")
  assert.equal(content.marks.length, 6)
  const model = { kind: "memo", title: "测试", ...content }
  assert.deepEqual(widget.readDelta(widget.toDelta(model), draft.style), content)
  const ctx = mockCtx()
  widget.paint(ctx, model)
  const [sun, sky, flower] = ctx.texts.slice(-3)
  assert.equal(sun.color, "#de5240")
  assert.equal(sun.font, "bold 72px sans-serif")
  assert.equal(sky.font, "italic 36px sans-serif")
  assert.equal(sun.x, 572)
  assert.equal(flower.x, 1040)
  const grid = mockCtx()
  widget.paint(grid, { ...model, layout: "grid" })
  assert.equal(grid.texts.at(-1).x, 1080)
  assert.throws(() => widget.paint(mockCtx(), { ...model, title: "字".repeat(30) }), /标题字数超过/)
}

// 超长寄语不能缩成小字或静默截断。
assert.throws(() => widget.paint(mockCtx(), { kind: "calendar", title: "月历", body: "好".repeat(80) }), /寄语过长/)
assert.throws(() => widget.paint(mockCtx(), { kind: "countdown", target: 20800, title: "新年", body: "好".repeat(150) }), /祝福语超过/)
// 旧格式首段、正文和逐字标记超过 4 KiB，画面仍能装下。LFW4 必须无损往返。
{
  const body = "春风又绿江南岸".repeat(80)
  const model = { kind: "memo", layout: "grid", flow: true, title: body, body,
    marks: "IA".repeat(body.length), align: "1", style: { size: 40 } }
  assert.ok(Buffer.byteLength(JSON.stringify(model)) > 4096)
  widget.paint(mockCtx(), model)
  const frame = new Uint8Array(960012)
  frame[960011] = 0x21
  const encoded = Buffer.from(widget.memoFrame(frame.buffer, model))
  assert.equal(encoded[960011], 0x21)
  assert.equal(encoded.toString("ascii", 960012, 960016), "LFW4")
  assert.equal(encoded.readUInt32LE(960016), encoded.length - 960020)
  const stored = JSON.parse(encoded.toString("utf8", 960020))
  assert.equal(stored.title, undefined)
  assert.equal(stored.marks, undefined)
  assert.equal(stored.runs, "IA" + body.length.toString(36))
  assert.deepEqual(widget.restoreMemo(stored), model)
  assert.throws(() => widget.memoFrame(frame.buffer, model, true), /升级/)
  for (const runs of ["IA0", "IA1", "IAzzzzzzz", "!!1", "__1"]) {
    assert.throws(() => widget.restoreMemo({ ...stored, runs }), /损坏/)
  }
  // 每个字都切换样式时，原始标记比区间编码短；保证超过旧上限仍能回读。
  const dense = { ...model, body: "红蓝".repeat(450), marks: "ACEK".repeat(450) }
  dense.title = dense.body
  const raw = Buffer.from(widget.memoFrame(frame.buffer, dense))
  assert.ok(raw.readUInt32LE(960016) > 4096)
  assert.deepEqual(widget.restoreMemo(JSON.parse(raw.toString("utf8", 960020))), dense)
  assert.throws(() => widget.memoFrame(frame.buffer, { ...model, body: "超".repeat(5600) }), /16 KiB/)
  const mixed = { kind: "memo", layout: "lined", title: "短文", body: "风🌷\n雨", marks: "IAEKSQ" }
  const compact = Buffer.from(widget.memoFrame(frame.buffer, mixed))
  assert.deepEqual(widget.restoreMemo(JSON.parse(compact.toString("utf8", 960020))), mixed)
  const legacy = Buffer.from(widget.memoFrame(frame.buffer, mixed, true))
  assert.equal(legacy.toString("ascii", 960012, 960016), "LFW1")
  assert.deepEqual(widget.restoreMemo(JSON.parse(legacy.toString("utf8", 960012 + 7684))), mixed)
}

// 宋体标记位往返不丢，且不破坏旧稿 sans-serif 默认行为。
{
  const draft = widget.memoDraft({ layout: "lined" })
  const delta = { ops: [
    { insert: "春风", attributes: { fontFamily: widget.SONG_FAMILY, fontSize: "24px", bold: true } },
    { insert: "又绿", attributes: { fontFamily: "sans-serif", fontSize: "24px" } },
    { insert: "\n" },
  ] }
  const content = widget.readDelta(delta, draft.style)
  assert.equal(widget.hasSong(content.marks), true)
  assert.equal(widget.hasSong("IAIA"), false)
  assert.equal(widget.hasSong(""), false)
  const model = { kind: "memo", layout: "lined", title: "诗句", ...content }
  const back = widget.toDelta(model)
  assert.equal(back.ops[0].attributes.fontFamily, widget.SONG_FAMILY)
  assert.equal(back.ops[1].attributes.fontFamily, undefined)
  assert.deepEqual(widget.readDelta(back, draft.style), content)
  const ctx = mockCtx()
  widget.paint(ctx, model)
  assert.ok(ctx.fonts.includes(`bold 48px ${widget.SONG_FAMILY}, "Songti SC", SimSun, serif`))
  assert.ok(ctx.fonts.includes("48px sans-serif"))
  const frame = new Uint8Array(960012)
  const encoded = Buffer.from(widget.memoFrame(frame.buffer, model))
  const restored = widget.restoreMemo(JSON.parse(encoded.toString("utf8", 960020)))
  assert.equal(restored.marks, content.marks)
  assert.equal(widget.hasSong(restored.marks), true)
}

// 暗黑模式下编辑器默认墨色显示为浅白，回读与绘屏仍保持墨黑。
{
  const draft = widget.memoDraft({ layout: "lined" })
  const delta = { ops: [
    { insert: "黑", attributes: { color: widget.MEMO_COLORS[0].ink } },
    { insert: "蓝", attributes: { color: widget.MEMO_COLORS[1].ink } },
    { insert: "\n" },
  ] }
  const content = widget.readDelta(delta, draft.style)
  const model = { kind: "memo", layout: "lined", title: "主题", ...content }
  const darkDelta = widget.toDelta(model, { dark: true })
  assert.equal(darkDelta.ops[0].attributes.color, "#f4eee2")
  assert.equal(darkDelta.ops[1].attributes.color, widget.MEMO_COLORS[1].ink)
  assert.deepEqual(widget.readDelta(darkDelta, draft.style), content)
}

console.log("widget ok")
