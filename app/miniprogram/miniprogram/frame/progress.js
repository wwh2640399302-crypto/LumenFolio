/** 上传进度与预计剩余时间（ETA）的统一格式化工具。 */

function formatDuration(seconds) {
  const total = Math.max(0, Math.ceil(seconds || 0))
  if (total <= 1) return "不到 1 秒"
  if (total < 60) return `${total} 秒`
  const minutes = Math.floor(total / 60)
  const rest = total % 60
  return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`
}

function createUploadProgress(prefix = "正在上传", startedAt = Date.now()) {
  const started = startedAt || Date.now()
  return (sent, total, waitText = "等待相框确认") => {
    const safeTotal = Number(total) || 0
    const safeSent = Math.max(0, Number(sent) || 0)
    const fraction = safeTotal > 0 ? Math.max(0, Math.min(1, safeSent / safeTotal)) : 0
    const percent = Math.min(safeSent >= safeTotal && safeTotal > 0 ? 100 : 99, Math.floor(fraction * 100))
    const elapsed = (Date.now() - started) / 1000
    const rate = safeSent > 0 && elapsed > 0.25 ? safeSent / elapsed : 0
    let suffix = " · 正在估算剩余时间"
    if (fraction >= 0.999) suffix = ` · ${waitText}`
    else if (rate > 0 && safeTotal > safeSent) suffix = ` · 预计剩余 ${formatDuration((safeTotal - safeSent) / rate)}`
    return { fraction, percent, text: `${prefix} ${percent}%${suffix}` }
  }
}

module.exports = { formatDuration, createUploadProgress }
