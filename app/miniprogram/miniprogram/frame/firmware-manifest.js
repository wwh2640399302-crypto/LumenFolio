module.exports = {
  "name": "0.6.1-release",
  "version": "0.6.1",
  "build": 6012,
  "hardware": "Board1",
  "notes": [
    "刷屏按需上电 3V3_EXT，完成后浮空防倒灌并断电",
    "关闭控制脚浅睡浮空，失败时断电重初始化并重试一次",
    "修复浅睡唤醒触发充电脚假边沿导致的频繁采样耗电",
    "OTA 工作线程按需唤醒，并释放常亮灯语 RMT 锁",
    "清理早期固件兼容与旧目录迁移代码"
  ],
  "project": "LumenFolio",
  "imageId": "c2d35c008f10bdfa6fa58e796088c68b350098293257563938ceaba48075eed9",
  "size": 2363392,
  "sha256": "ba0d1781915e2c4197acc2c8b23ae164787e00dd17ab815a0157999150a416b8"
}
