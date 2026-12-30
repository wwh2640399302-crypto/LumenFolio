/** 绑定打开时的设备与存储代次。旧版没有提供的字段不参与比较。 */
function storageSnapshot(status = {}) {
  return {
    identity: status?.identity, card: status?.card_id, usb: status?.usb_revision,
    generation: status?.storage_generation, version: status?.gallery_version,
    resetEpoch: status?.factory_reset_epoch ?? 0,
  }
}

function sameStorage(snapshot, status) {
  if (!snapshot || status?.mounted === false) return false
  const current = storageSnapshot(status)
  if ((snapshot.resetEpoch ?? 0) !== current.resetEpoch) return false
  return Object.keys(current).every(key => snapshot[key] == null || snapshot[key] === current[key])
}

/** 设备、卡和挂载记录匹配时，可先展示旧列表。图库版本变化仍需核对文件。 */
function sameVolume(snapshot, session) {
  if (!snapshot) return false
  if (!session) return true
  if (!session.identity || snapshot.identity !== session.identity) return false
  const status = session.lastStatus
  if (!status) return true
  return sameStorage({ ...snapshot, version: undefined }, { ...status, identity: status.identity || session.identity })
}

/** 仅当设备、卡、挂载、USB、图库与重置代次一致时，才允许跳过重新拉取。 */
function isFreshStorage(snapshot, status) {
  return Boolean(
    snapshot &&
    snapshot.identity != null &&
    snapshot.card != null &&
    snapshot.usb != null &&
    snapshot.generation != null &&
    snapshot.version != null &&
    sameStorage(snapshot, status)
  )
}

/** 在写入或删除前重新核对目标。服务端再次比较同一组代次，封住传输通道切换期间的窗口。 */
async function checkWidgetTarget(session, snapshot, id, revision, editing) {
  const status = await session.status()
  // 修改轮播规则也会改变图库版本。能核对单文件时允许无关清单变更。
  const verifyFile = revision && typeof session.widgets === "function"
  const bound = snapshot && verifyFile ? { ...snapshot, version: undefined } : snapshot
  if (!sameStorage(bound, status)) throw new Error("相框或存储已变化，请返回组件列表重新打开")
  if (verifyFile) {
    const list = await session.widgets().catch(error => {
      if (error.status !== 404) throw error
      return null
    })
    if (!list) throw new Error("无法核实组件版本，请重新打开")
    const current = list.widgets.find(item => item.id === id)
    if (!current?.exists || current.revision !== revision) throw new Error("组件已变化，请返回列表重新打开")
  }
  if ([status.card_id, status.usb_revision, status.storage_generation, status.gallery_version].some(value => value == null)) {
    throw new Error("相框存储状态不完整，请刷新后重试")
  }
  return [status.card_id, status.usb_revision, status.storage_generation, status.gallery_version,
    revision || (editing ? "existing" : "new")].join("/")
}

/** 生成图库卷级校验头（卡号/USB 修改代次/挂载代次），用于排序和规则写入保护。 */
function frameVolumeGuard(snapshot) {
  if (!snapshot) return ""
  const { card, usb, generation } = snapshot
  if (card == null || usb == null || generation == null) return ""
  return [card, usb, generation].join("/")
}

/** 生成单张照片校验头（卡号/USB 修改代次/挂载代次/文件修订号），防跨卡误删或误改。 */
function frameTargetGuard(snapshot, picture) {
  const volume = frameVolumeGuard(snapshot)
  if (!volume || !picture?.revision) return ""
  return `${volume}/${picture.revision}`
}

module.exports = {
  storageSnapshot, sameStorage, sameVolume, isFreshStorage, checkWidgetTarget,
  frameVolumeGuard, frameTargetGuard,
}
