module.exports = {
  "name": "0.6.1-release",
  "version": "0.6.1",
  "build": 6010,
  "hardware": "Board1",
  "notes": [
    "修复浅睡唤醒触发充电脚假边沿导致的频繁采样耗电",
    "OTA 工作线程改为按需唤醒，消除空闲 10 Hz 轮询",
    "常亮灯语锁存后释放 RMT 频率锁，并复用天气缓存",
    "对齐 5 秒检查周期并降低浅睡 RTC 校准开销",
    "清理早期固件兼容与旧目录迁移代码"
  ],
  "project": "LumenFolio",
  "imageId": "2f6f46d125d934d60c47dc830e1e49eed0ebce47e02ca98ad238fdfac54dedf4",
  "size": 2297856,
  "sha256": "828556cf3fe59aca8e75fd3af984d74fefb9f73da13512ce980229b73cbf36f0"
}
