/** 统一的缩略图请求重试封装（复用 429 与非 SD 未挂载的瞬态 503 短退避重试）。 */

const DEFAULT_503_WAITS_MS = [400, 900]
const DEFAULT_429_WAIT_MS = 180

function isTransientThumb503(error) {
  if (!error || error.status !== 503) return false
  const text = String((error && error.message) || "")
  return !/SD\s*卡未挂载/i.test(text)
}

/**
 * 拉取缩略图并按状态码进行有界短退避重试；取消或失效时立即退出。
 * @param {object} session
 * @param {{source: string, id: string, scale?: number, format?: string, signal?: object, isCurrent?: () => boolean, waits503?: number[], wait429?: number}} options
 */
async function fetchThumbnailWithRetry(session, options) {
  const {
    source,
    id,
    scale = 2,
    format = "lth2",
    signal,
    isCurrent = () => !(signal && signal.aborted),
    waits503 = DEFAULT_503_WAITS_MS,
    wait429 = DEFAULT_429_WAIT_MS,
  } = options
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await session.thumbnail(source, id, scale, format, signal)
    } catch (error) {
      if (!isCurrent()) throw error
      if (error && error.status === 429 && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, wait429))
        if (!isCurrent()) return null
        continue
      }
      if (isTransientThumb503(error) && attempt < waits503.length) {
        await new Promise((resolve) => setTimeout(resolve, waits503[attempt]))
        if (!isCurrent()) return null
        continue
      }
      throw error
    }
  }
}

module.exports = {
  DEFAULT_503_WAITS_MS,
  DEFAULT_429_WAIT_MS,
  isTransientThumb503,
  fetchThumbnailWithRetry,
}
