/** 绑定打开时的设备与存储代次。旧版没有提供的字段不参与比较。 */
function storageSnapshot(status = {}) {
  return {
    identity: status?.identity, card: status?.card_id, usb: status?.usb_revision,
    generation: status?.storage_generation, version: status?.gallery_version,
  }
}

function sameStorage(snapshot, status) {
  if (!snapshot || status?.mounted === false) return false
  const current = storageSnapshot(status)
  return Object.keys(current).every(key => snapshot[key] == null || snapshot[key] === current[key])
}

/** 在写入或删除前重新核对目标。服务端再次比较同一组代次，封住传输通道切换期间的窗口。 */
async function checkWidgetTarget(session, snapshot, id, revision, editing) {
  const status = await session.status()
  if (!sameStorage(snapshot, status)) throw new Error("相框或存储已变化，请返回组件列表重新打开")
  if (revision) {
    const list = await session.widgets().catch(error => {
      if (error.status !== 404) throw error
      return null
    })
    if (!list) return null
    const current = list.widgets.find(item => item.id === id)
    if (!current?.exists || current.revision !== revision) throw new Error("组件已变化，请返回列表重新打开")
  }
  if ([status.card_id, status.usb_revision, status.storage_generation, status.gallery_version].some(value => value == null)) return null
  return [status.card_id, status.usb_revision, status.storage_generation, status.gallery_version,
    revision || (editing ? "existing" : "new")].join("/")
}

module.exports = { storageSnapshot, sameStorage, checkWidgetTarget }
