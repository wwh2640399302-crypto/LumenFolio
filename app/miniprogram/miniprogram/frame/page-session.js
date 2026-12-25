/**
 * 统一管理页面的 workspace / connector 订阅与离页清理，
 * 避免常驻 tabBar 页面在 onHide 后遗留订阅导致隐藏页误刷新。
 */

function subscribeSession(page, workspace, onSession, options = {}) {
  if (!page || !workspace || typeof workspace.subscribe !== "function") return null
  if (page.unsubscribe) return page.unsubscribe
  const unsub = workspace.subscribe((session) => {
    if (options.guardHidden && page.pageHidden) return
    onSession(session)
  })
  page.unsubscribe = unsub
  return unsub
}

function subscribeConnector(page, connector, onState, options = {}) {
  if (!page || !connector || typeof connector.subscribe !== "function") return null
  if (page.unsubscribeConn) return page.unsubscribeConn
  const unsub = connector.subscribe((state) => {
    if (options.guardHidden && page.pageHidden) return
    onState(state)
  })
  page.unsubscribeConn = unsub
  return unsub
}

function unsubscribePage(page) {
  if (!page) return
  if (typeof page.unsubscribe === "function") {
    page.unsubscribe()
    page.unsubscribe = null
  }
  if (typeof page.unsubscribeConn === "function") {
    page.unsubscribeConn()
    page.unsubscribeConn = null
  }
}

module.exports = { subscribeSession, subscribeConnector, unsubscribePage }
