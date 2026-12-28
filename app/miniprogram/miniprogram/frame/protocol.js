/** 相框身份、容量和固件镜像的展示规则。传输细节留在 link.js。 */

const MAC = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/

/** 把冒号分隔的 MAC 统一成小写。格式不对返回空串。 */
function parseMac(text) {
  const parts = String(text || "").trim().toLowerCase().split(":")
  if (parts.length !== 6 || parts.some((part) => !/^[0-9a-f]{2}$/.test(part))) return ""
  return parts.join(":")
}

/**
 * 由蓝牙公开地址推出基 MAC。
 * 当前固件的蓝牙地址是基 MAC 加 2，进位只发生在最低字节。
 * @param {string} address
 * @returns {string}
 */
function identityFromBluetooth(address) {
  const mac = parseMac(address)
  if (!mac) return ""
  const bytes = mac.split(":").map((part) => Number.parseInt(part, 16))
  if ((bytes[0] & 1) !== 0 || bytes[5] < 2) return ""
  bytes[5] -= 2
  return bytes.map((value) => value.toString(16).padStart(2, "0")).join(":")
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes >= 1000000000) return `${(bytes / 1000000000).toFixed(1)} GB`
  if (bytes < 1000) return `${bytes} B`
  if (bytes < 1000 * 1000) return `${(bytes / 1000).toFixed(bytes < 10000 ? 1 : 0)} KB`
  return `${(bytes / 1000000).toFixed(bytes < 10000000 ? 1 : 0)} MB`
}

/** @param {{used_bytes?: number, total_bytes?: number}} usage */
function formatUsage(usage) {
  const total = Number(usage && usage.total_bytes) || 0
  if (!total) return "容量不可用"
  const used = Number(usage.used_bytes) || 0
  return `已用 ${formatBytes(used)} / ${formatBytes(total)}`
}

const CHARGING = { charging: "充电中", full: "已充满", idle: "未充电", unknown: "充电状态未知" }

/** 顶部状态条只放电量与充电状态，温湿度单独一行。 */
function formatBattery(status, compact = false) {
  if (!status) return ""
  if (status.charge === "charging" && status.battery_percent == null) return CHARGING.charging
  if (compact) {
    const level = status.battery_percent != null ? status.battery_percent + "%" :
      status.battery_mv != null ? status.battery_mv + " mV" : ""
    const charging = status.charge === "charging" ? "⚡" : status.charge === "full" ? "已满" : ""
    return [level, charging].filter(Boolean).join(" ")
  }
  const parts = []
  if (status.battery_percent != null) parts.push(`电量 ${status.battery_percent}%`)
  else if (status.battery_mv != null) parts.push(`电池 ${status.battery_mv} mV`)
  if (CHARGING[status.charge]) parts.push(CHARGING[status.charge])
  return parts.join(" · ")
}

function formatEnvironment(status) {
  if (!status) return ""
  const parts = []
  if (status.temperature_c != null) parts.push(`${Number(status.temperature_c).toFixed(1)}°C`)
  if (status.humidity_pct != null) parts.push(`湿度 ${Number(status.humidity_pct).toFixed(0)}%`)
  return parts.join(" · ")
}

/** 把 /ota/status 里的运行状态收成一行。缺字段的旧固件返回空串。 */
function formatStatus(status) {
  if (!status) return ""
  const parts = [formatBattery(status), formatEnvironment(status)].filter(Boolean)
  return parts.join(" · ")
}

/**
 * 只认普通 ESP-IDF 应用镜像。完整校验由相框完成，这里只拦明显选错的文件。
 * @param {ArrayBuffer} buffer
 */
function inspectFirmware(buffer, options = {}) {
  const { requireChecksum = false, maxBytes = 4 * 1024 * 1024 } = options
  if (!buffer || typeof buffer.byteLength !== "number") {
    throw new Error("无法读取固件内容，请重新选择文件")
  }
  const bytes = new Uint8Array(buffer)
  if (bytes.length < 288) throw new Error("文件不完整，不是有效的固件镜像")
  if (bytes.length > maxBytes) throw new Error("固件文件过大，超过升级分区容量上限")
  if (bytes[0] !== 0xe9) throw new Error("不是有效的 ESP-IDF 应用固件文件")
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(32, true) !== 0xabcd5432) throw new Error("不是有效的 ESP-IDF 应用固件文件")
  if (requireChecksum) {
    if (view.getUint16(12, true) !== 0x0009) {
      throw new Error("芯片型号不匹配，请选择适用于 ESP32-S3 的固件")
    }
    if (bytes[23] !== 1 || bytes.length < 320) {
      throw new Error("固件缺少完整性校验信息，无法安全升级")
    }
    const { sha256 } = require("./sha256")
    // ESP-IDF 签名镜像在应用摘要后附加一个 4 KiB 扇区。签名信任由相框校验。
    const block = bytes.length - 4096
    const signed = block >= 320 && block % 4096 === 0 && bytes[block] === 0xe7 && bytes[block + 1] === 2
    const end = signed ? block : bytes.length
    const payload = bytes.slice(0, end - 32)
    const expected = Array.from(bytes.subarray(end - 32, end), b => b.toString(16).padStart(2, "0")).join("")
    if (sha256(payload.buffer) !== expected) {
      throw new Error("固件校验和无效，文件可能已损坏或传输不完整")
    }
  }
  const text = (start, length) => {
    const end = bytes.indexOf(0, start)
    const stop = end < 0 || end > start + length ? start + length : end
    return String.fromCharCode(...bytes.subarray(start, stop))
  }
  const version = text(48, 32)
  const project = text(80, 32)
  if (project !== "LumenFolio") throw new Error("此固件不属于 LumenFolio 相框")
  if (!version || /[\u0000-\u001f\u007f]/.test(version)) {
    throw new Error("固件版本号无效，无法安全升级")
  }
  // ESP-IDF app 描述中的 app_elf_sha256，和固件、桌面客户端使用相同的构建标识。
  const imageId = Array.from(bytes.subarray(176, 208), byte => byte.toString(16).padStart(2, "0")).join("")
  return { version, project, imageId, bytes: bytes.byteLength }
}

/** SD 文件名按固件的字节上限截断，不能按字符数截。 */
function frameFileName(name, now = Date.now()) {
  const base = String(name || "").replace(/\\/g, "/").split("/").pop().replace(/\.[^.]*$/, "")
  const suffix = `-${now}.bin`
  let cleaned = ""
  for (const char of Array.from(base)) {
    const next = /^\p{L}$/u.test(char) || /^\p{N}$/u.test(char) || " _-".includes(char) ? char : "_"
    if (utf8Length(cleaned + next + suffix) >= 96) break
    cleaned += next
  }
  cleaned = cleaned.trim() || "photo"
  return `${cleaned}${suffix}`
}

/** 按现存 SD 文件编号递增生成下一个 "Film x.bin" 文件名（跳过已占用的序号）。 */
function nextFilmName(ids = []) {
  let max = 0
  for (const id of ids) {
    const match = /^Film (\d+)\.bin$/i.exec(String(id || "").trim())
    if (match) {
      const n = Number(match[1])
      if (Number.isInteger(n) && n > max) max = n
    }
  }
  return `Film ${max + 1}.bin`
}

/** 把用户输入的名称主体整理成合法 SD 根目录 .bin 文件名。 */
function normalizeFrameName(value) {
  let source = String(value || "").trim()
  if (!source) return ""
  if (!/\.bin$/i.test(source)) source += ".bin"
  const base = source.slice(0, source.length - 4)
  if (!base || /[\\/:*?"<>|]/.test(base) || /[\u0000-\u001f\u007f]/.test(base)) return ""
  if (Array.from(source).some((char) => {
    const code = char.codePointAt(0)
    return code >= 0xd800 && code <= 0xdfff
  })) return ""
  if (/^[. ]|[. ]$/.test(base)) return ""
  if (/^(?:lumenfolio-upload\.tmp|\.+)$/i.test(base)) return ""
  if (/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)) return ""
  if (utf8Length(source) > 95) return ""
  return source
}

/** 相框端动态组件与天气画面禁止作为重命名源或目标；LF- 前缀整体保留给组件。 */
function isProtectedFrameName(value) {
  const source = String(value || "")
  return source.toLowerCase() === "weather.bin" || /^LF-/i.test(source)
}

/** 返回照片名称的用户可读错误；空名称表示沿用自动命名。 */
function frameNameError(value) {
  const source = String(value || "").trim()
  if (!source) return ""
  const name = normalizeFrameName(source)
  if (!name) return "请缩短名称，并去掉特殊字符"
  if (isProtectedFrameName(name)) return "这个名称已保留给相框组件"
  return ""
}

function utf8Length(value) {
  return Array.from(value).reduce((total, char) => {
    const code = char.codePointAt(0)
    if (code < 0x80) return total + 1
    if (code < 0x800) return total + 2
    if (code < 0x10000) return total + 3
    return total + 4
  }, 0)
}

module.exports = {
  MAC,
  parseMac,
  identityFromBluetooth,
  formatBytes,
  formatUsage,
  formatBattery,
  formatEnvironment,
  formatStatus,
  inspectFirmware,
  frameFileName,
  nextFilmName,
  normalizeFrameName,
  isProtectedFrameName,
  frameNameError,
}
