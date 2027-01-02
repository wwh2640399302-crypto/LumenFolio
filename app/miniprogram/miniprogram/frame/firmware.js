const release = require("./firmware-manifest")
const { inspectFirmware } = require("./protocol")
const { inflateZlib } = require("./zlib")
const { sha256 } = require("./sha256")

function shortReleaseName(name, version = "") {
  const raw = String(name || version || "").trim()
  if (!raw) return ""
  return raw
    .replace(/-release$/i, " 稳定版")
    .replace(/-rel$/i, " 稳定版")
    .replace(/-dev$/i, " 开发版")
}

function currentVersionLabel(status, target = release) {
  const version = String(status?.version || "").trim()
  if (!version) return ""
  if (/-rel(?:ease)?$/i.test(version) || /-dev$/i.test(version)) return shortReleaseName(version)
  const channel = String(status?.release_channel || status?.channel || "").toLowerCase()
  if (channel === "release" || channel === "rel") return `${version} 稳定版`
  if (channel === "dev") return `${version} 开发版`
  if (status?.image_id && target?.imageId && status.image_id === target.imageId) {
    return shortReleaseName(target.name, version)
  }
  return `${version} 开发版`
}

/** 只按硬件型号和 build 号判断是否推送内置固件。 */
function updateInfo(status, target = release) {
  const current = status?.version
  const targetLabel = shortReleaseName(target.name, target.version)
  if (!current) return { label: "等待读取相框版本" }
  if (status.phase === "rollback_failed") return { label: "固件回退失败，请通过 USB 恢复" }
  if (status.pending_verify) return { label: "正在验证新固件" }
  if (status.project !== target.project || status.hardware !== target.hardware) {
    return { label: "此固件不适用于当前相框" }
  }
  if (status.image_id === target.imageId) return { label: "已是最新版本" }
  if (!Number.isSafeInteger(status.build)) return { label: "当前构建无需升级" }
  if (status.build > target.build) return { label: "相框版本高于内置版本" }
  if (status.build === target.build) return { label: "已是最新版本" }
  if (status.capacity != null && (!Number.isSafeInteger(status.capacity) || status.capacity < target.size)) {
    return { label: "相框升级分区空间不足" }
  }
  return { available: true, label: "发现新版本 " + targetLabel }
}

/** @brief 固定本次上传的相框和备用槽，回执只能复核这份快照。 */
function otaDestination(before, firmware, target) {
  const slot = before.update_partition
  if (!before.identity || before.project !== firmware.project || before.hardware !== release.hardware) {
    throw new Error("相框身份或型号与固件不一致，请重新连接")
  }
  if (before.phase === "rollback_failed") throw new Error("相框回退失败，请通过 USB 恢复")
  if (before.phase !== "idle" || before.pending_verify !== false) {
    throw new Error("请等待相框完成当前固件任务")
  }
  if (!["factory", "ota_0", "ota_1"].includes(before.running_partition) ||
      !["ota_0", "ota_1"].includes(slot) || slot === before.running_partition ||
      before.boot_partition !== before.running_partition) {
    throw new Error("相框升级分区状态异常，请重新检查")
  }
  if (!Number.isSafeInteger(before.capacity) || before.capacity < firmware.bytes) {
    throw new Error("固件超出升级分区容量")
  }
  if (target && (!updateInfo(before, target).available || target.imageId !== firmware.imageId ||
      target.version !== firmware.version || target.size !== firmware.bytes)) {
    throw new Error("相框版本或型号已变化，请重新检查更新")
  }
  return { slot, identity: before.identity, hardware: before.hardware, firmware, build: target?.build }
}

/** @brief 按实读运行状态决定是否确认。待验证与已确认必须各自满足完整的阶段条件。 */
function otaVerification(status, destination) {
  const { slot, identity, hardware, firmware, build } = destination
  if (!status) return "waiting"
  if (status.identity !== identity) throw new Error("连接的相框已变化，已停止确认升级")
  if (status.phase === "rollback_failed") throw new Error("相框回退失败，请通过 USB 恢复")
  if (status.running_partition !== slot) {
    if (status.pending_verify || status.phase === "pending_verify") {
      throw new Error("待确认的分区与目标不一致，已停止确认")
    }
    return "waiting"
  }
  if (status.boot_partition !== slot || status.hardware !== hardware ||
      status.version !== firmware.version || status.project !== firmware.project ||
      status.image_id !== firmware.imageId || (build != null && status.build !== build)) {
    throw new Error("运行中的固件与所选文件不一致，已停止确认，请等待相框回退")
  }
  if (status.display_state === "dead") {
    throw new Error("新固件显示初始化失败，已停止确认。请保持供电，等待相框自动回退")
  }
  if (status.ready !== true || status.display_state === "starting") return "starting"
  if (!["idle", "busy"].includes(status.display_state)) {
    throw new Error("无法核实相框显示自检状态，已停止确认")
  }
  if (status.phase === "pending_verify" && status.pending_verify === true) return "confirm"
  if (status.phase === "idle" && status.pending_verify === false) return "done"
  throw new Error("相框固件验证状态不一致，已停止确认")
}

/** 分包只在确认安装后加载；构建标识与完整镜像摘要均须匹配发布清单。 */
function unpack(first, second) {
  const compressed = wx.base64ToArrayBuffer(first + second)
  const bytes = inflateZlib(compressed, release.size)
  if (bytes.length !== release.size || bytes.buffer.byteLength !== release.size ||
      sha256(bytes.buffer) !== release.sha256) throw new Error("固件完整性校验失败，请重新打开小程序")
  const image = inspectFirmware(bytes.buffer)
  if (image.version !== release.version || image.imageId !== release.imageId) {
    throw new Error("固件与发布清单不一致")
  }
  return bytes.buffer
}

async function loadFirmware() {
  let parts
  try {
    parts = await Promise.all([require.async("../ota-a/image.js"), require.async("../ota-b/image.js")])
  } catch (error) {
    throw new Error("无法加载固件分包，请检查手机网络并更新微信后重试")
  }
  return unpack(...parts)
}

module.exports = { release, shortReleaseName, currentVersionLabel, updateInfo, otaDestination, otaVerification, unpack, loadFirmware }
