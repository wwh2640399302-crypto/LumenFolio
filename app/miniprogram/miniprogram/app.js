const { loadThumbIndex, coverEntries } = require("./frame/thumb")
const connector = require("./frame/connector")

App({
  onLaunch() {
    connector.start()
    // 保留持久索引引用的预览，仅回收上次退出或淘汰时留下的孤立文件。
    const fs = wx.getFileSystemManager()
    const root = wx.env.USER_DATA_PATH
    const started = Date.now()
    fs.readdir({
      dirPath: root,
      success: ({ files }) => {
        const retained = new Set(loadThumbIndex().values())
        for (const entry of coverEntries()) retained.add(entry.path)
        for (const file of files) {
          const thumbMatch = /^frame-thumb-(\d+)-\d+\.bmp$/.exec(file)
          const uploadMatch = /^lumen-upload-(\d+)-\d+\.bin$/.exec(file)
          const filePath = `${root}/${file}`
          if ((thumbMatch && Number(thumbMatch[1]) < started && !retained.has(filePath)) ||
              (uploadMatch && Number(uploadMatch[1]) < started)) {
            fs.unlink({ filePath, fail: () => {} })
          }
        }
      },
      fail: () => {},
    })
  },
  onHide() {
    connector.onAppHide()
  },
  onShow() {
    connector.start()
    connector.onAppShow()
  },
})
