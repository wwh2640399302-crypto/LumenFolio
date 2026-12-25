/** 通用异步超时控制工具。 */

function withTimeout(promise, ms, message = "操作超时，请重试") {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

module.exports = { withTimeout }
