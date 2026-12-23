const TONE_PRESETS = [
  { id: "natural", name: "自然" },
  { id: "vivid", name: "鲜艳" },
  { id: "contrast", name: "高反差" },
  { id: "custom", name: "自定义" },
]

const DEFAULT_CUSTOM_TONE = { brightness: 0, contrast: 1, saturation: 1 }

// 针对六色电子纸窄动态范围和低饱和度做的轻量化预调参数。
const TONE_PARAMS = {
  natural: DEFAULT_CUSTOM_TONE,
  vivid: { brightness: 6, contrast: 1.08, saturation: 1.32 },
  contrast: { brightness: 10, contrast: 1.22, saturation: 1.15 },
}

function clampByte(value) {
  return value < 0 ? 0 : value > 255 ? 255 : (value + 0.5) | 0
}

function clampRange(value, min, max, fallback) {
  const num = Number(value)
  if (!Number.isFinite(num)) return fallback
  return num < min ? min : num > max ? max : num
}

function normalizeCustomTone(custom) {
  const src = custom && typeof custom === "object" ? custom : DEFAULT_CUSTOM_TONE
  return {
    brightness: Math.round(clampRange(src.brightness, -40, 40, DEFAULT_CUSTOM_TONE.brightness)),
    contrast: Math.round(clampRange(src.contrast, 0.7, 1.5, DEFAULT_CUSTOM_TONE.contrast) * 100) / 100,
    saturation: Math.round(clampRange(src.saturation, 0.5, 1.8, DEFAULT_CUSTOM_TONE.saturation) * 100) / 100,
  }
}

/**
 * 在抖动前对 RGBA 像素做亮度、对比度与饱和度预处理。
 * 中性参数直接返回原缓冲零拷贝；其余模式返回新 Uint8ClampedArray，不修改输入。
 */
function applyTone(pixels, presetId = "natural", customTone = null) {
  if (!pixels || !pixels.length) return pixels
  const params = presetId === "custom" ? normalizeCustomTone(customTone) : TONE_PARAMS[presetId]
  if (!params || (params.brightness === 0 && params.contrast === 1 && params.saturation === 1)) {
    return pixels
  }
  const { brightness, contrast, saturation } = params
  const out = new Uint8ClampedArray(pixels.length)
  for (let i = 0; i < pixels.length; i += 4) {
    let r = (pixels[i] - 128) * contrast + 128 + brightness
    let g = (pixels[i + 1] - 128) * contrast + 128 + brightness
    let b = (pixels[i + 2] - 128) * contrast + 128 + brightness
    if (saturation !== 1) {
      const luma = 0.299 * r + 0.587 * g + 0.114 * b
      r = luma + (r - luma) * saturation
      g = luma + (g - luma) * saturation
      b = luma + (b - luma) * saturation
    }
    out[i] = clampByte(r)
    out[i + 1] = clampByte(g)
    out[i + 2] = clampByte(b)
    out[i + 3] = pixels[i + 3]
  }
  return out
}

module.exports = { TONE_PRESETS, TONE_PARAMS, DEFAULT_CUSTOM_TONE, normalizeCustomTone, applyTone }
