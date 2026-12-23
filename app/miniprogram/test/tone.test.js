const assert = require("node:assert/strict")
const { TONE_PRESETS, DEFAULT_CUSTOM_TONE, normalizeCustomTone, applyTone } = require("../miniprogram/frame/tone")

assert.deepEqual(TONE_PRESETS.map((p) => p.name), ["自然", "鲜艳", "高反差", "自定义"])

// natural 零拷贝直通，不改变像素
const src = new Uint8ClampedArray([
  40, 80, 120, 255,
  200, 120, 60, 200,
  250, 10, 5, 128,
])
assert.equal(applyTone(src, "natural"), src)
assert.equal(applyTone(src, "unknown"), src)

// vivid 增强色彩分离且不修改源数组、不改变 alpha
const vivid = applyTone(src, "vivid")
assert.notEqual(vivid, src)
assert.equal(src[0], 40, "源数组不应被修改")
assert.equal(vivid[3], 255)
assert.equal(vivid[7], 200)
assert.equal(vivid[11], 128)
assert.ok(vivid[4] - vivid[6] > src[4] - src[6], "鲜艳模式应拉大色差")
assert.ok(vivid[8] === 255 && vivid[9] <= 255 && vivid[10] >= 0, "通道应钳位在 0..255")

// contrast 拉开明暗反差并保持 alpha
const contrast = applyTone(src, "contrast")
assert.ok(contrast[4] > src[4], "亮部应提亮")
assert.ok(contrast[0] < src[0], "暗部应压暗")
assert.equal(contrast[3], 255)

// custom 中性值零拷贝直通
assert.equal(applyTone(src, "custom"), src)
assert.equal(applyTone(src, "custom", DEFAULT_CUSTOM_TONE), src)

// custom 参数钳位与非法值兜底
assert.deepEqual(
  normalizeCustomTone({ brightness: 99, contrast: 0.1, saturation: 9 }),
  { brightness: 40, contrast: 0.7, saturation: 1.8 },
)
assert.deepEqual(
  normalizeCustomTone({ brightness: -100, contrast: "bad", saturation: Number.NaN }),
  { brightness: -40, contrast: 1, saturation: 1 },
)

// custom 亮度/对比度/饱和度生效且保留 alpha、不修改源数组
const customBright = applyTone(src, "custom", { brightness: 15, contrast: 1, saturation: 1 })
assert.notEqual(customBright, src)
assert.equal(customBright[0], 55)
assert.equal(customBright[1], 95)
assert.equal(customBright[2], 135)
assert.equal(customBright[3], 255)

const customDark = applyTone(src, "custom", { brightness: -20, contrast: 1, saturation: 1 })
assert.equal(customDark[0], 20)
assert.equal(customDark[10], 0, "下溢应钳位到 0")

const customContrast = applyTone(src, "custom", { brightness: 0, contrast: 1.3, saturation: 1 })
assert.ok(customContrast[4] > src[4] && customContrast[0] < src[0], "自定义对比度应拉开明暗")

const customSat = applyTone(src, "custom", { brightness: 0, contrast: 1, saturation: 1.6 })
assert.ok(customSat[4] - customSat[6] > src[4] - src[6], "自定义饱和度应拉大色差")
assert.equal(customSat[7], 200)
assert.equal(src[0], 40, "自定义模式不应修改源数组")

console.log("tone ok")
