const { withTimeout } = require("./async")
const { userMessage } = require("./errors")
const { storageSnapshot, sameVolume, frameVolumeGuard } = require("./widget-target")

/** 图片刷新只推进图库版本。设备、卡、挂载、USB 写入或重置代次变化才撤销编辑。 */
function playlistChanged(page, session) {
  const storage = page.playlistStorage
  if (!storage) return Boolean(page.data.playlist)
  return page.playlistSession !== session || !session?.lastStatus || !sameVolume(storage, session) ||
    frameVolumeGuard(storage) !== frameVolumeGuard(storageSnapshot(session.lastStatus))
}

/** 先撤销在途读写的提交资格，再清空原卡的规则与天气编辑状态。 */
function clearPlaylist(page) {
  page.playlistTicket = (page.playlistTicket || 0) + 1
  page.playlistSession = null
  page.playlistStorage = null
  page.setData({ playlist: null, playlistBusy: false, playlistError: "" })
  page.clearWeatherSettings?.()
}

/**
 * 设置和天气共用 /playlist。规则只能提交到读取时的存储卷。
 * 目标变化后只读取新设置，保留给用户重新确认，不自动重放旧操作。
 */
async function syncPlaylist(page, workspace, rule, timeoutMs) {
  const session = workspace.current()
  if (!session || session !== page.pageSession) return
  const changed = playlistChanged(page, session)
  if (changed) clearPlaylist(page)
  if (page.data.diskBusy || page.data.cardMissing || session.lastStatus?.mounted === false) return
  if (rule && page.data.playlistBusy) return

  const update = !changed && page.data.playlist ? rule : undefined
  const storage = update ? page.playlistStorage : storageSnapshot(session.lastStatus)
  const guard = frameVolumeGuard(storage)
  const ticket = page.playlistTicket = (page.playlistTicket || 0) + 1
  // 首次 GET 也需要记录归属，以便换卡通知立即取消在途请求。
  if (!page.data.playlist) {
    page.playlistSession = session
    page.playlistStorage = storage
  }
  if (!guard || !sameVolume(storage, session)) {
    page.setData({ playlist: null, playlistBusy: false, playlistError: "相框存储状态不完整，请刷新后重试。" })
    page.refreshUpgradeLock?.()
    return
  }

  page.setData({ playlistBusy: true, playlistError: "" })
  page.refreshUpgradeLock?.()
  let playlist, failure
  try {
    const request = session.playlist(update, update ? guard : "")
    playlist = await (timeoutMs ? withTimeout(request, timeoutMs, "读取相框设置超时，请重试") : request)
  } catch (error) {
    failure = userMessage(error, "读取相框设置失败，请检查连接后重试。")
  }
  if (ticket !== page.playlistTicket || session !== page.pageSession || session !== workspace.current()) return
  if (playlistChanged(page, session)) return page.syncPlaylist()
  try {
    if (failure) {
      // 重新下发原值，使用户刚操作过的原生开关复位。
      page.setData({ playlistError: failure, playlist: page.data.playlist })
    } else {
      page.playlistStorage = storage
      page.applyPlaylist(playlist, session, update)
    }
  } finally {
    page.setData({ playlistBusy: false })
    page.refreshUpgradeLock?.()
  }
}

module.exports = { playlistChanged, clearPlaylist, syncPlaylist }
