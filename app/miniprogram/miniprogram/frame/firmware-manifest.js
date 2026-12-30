module.exports = {
  "name": "0.6.2-release",
  "version": "0.6.2",
  "build": 6020,
  "hardware": "Board1",
  "notes": [
    "停网时停止 SNTP 校时服务，避免满 60 分钟后在 Wi-Fi 关闭期间触发 DNS 重试",
    "修复 stop_sta_locked 与 on_got_ip 回调交错导致的已连接但无线已停状态竞态",
    "帧修订号混入帧头与末尾 4 KiB 摘要，防止 FAT 2 秒时间窗口内等长改写备忘录碰撞",
    "低功耗延续：停网挂起 lwIP 与 dns_tmr、关 IPv6、RC_FAST_D256 消除 7% 提前唤醒"
  ],
  "project": "LumenFolio",
  "imageId": "ce9e9b34651f02624ee863415213c85e638b16b7819f11e58f516ba694713e8d",
  "size": 2297856,
  "sha256": "2dcb5e4c0f4ee17542b885762fd6cc5054c782febef6c671ddf961859d9fbac8"
}
