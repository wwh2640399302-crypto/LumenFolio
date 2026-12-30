module.exports = {
  "name": "0.6.2-release",
  "version": "0.6.2",
  "build": 6021,
  "hardware": "Board1",
  "notes": [
    "env_task 电池待机改为按需采样（阻塞 portMAX_DELAY），sd_hotplug 稳态改纯中断+电平不一致唤醒",
    "power_guard_task 兜底唤醒对齐轮播 RTC 倒推 300 s 电池采样相位",
    "停网卸载 lwIP/DNS/SNTP、修复停网竞态、强化帧修订摘要与 RC_FAST_D256 消除 7% 提前唤醒"
  ],
  "project": "LumenFolio",
  "imageId": "2743304f023bf537ac0ed92e6354a81ee8367c6dec4405435c02ac2c9fb90823",
  "size": 2297856,
  "sha256": "f8bbaa688f7041ec903302883b04f52f91d9d2cb0d18e8e1c8defec6641f1ca8"
}
