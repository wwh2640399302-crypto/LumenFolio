module.exports = {
  "name": "0.6.2-release",
  "version": "0.6.2",
  "build": 6023,
  "hardware": "Board1",
  "notes": [
    "局域网主机名增加设备标识尾缀，切换热点时忽略已过期的断线通知",
    "补齐跨卡删改/排序校验头 X-Lumen-Frame-Target 与图库换卡拖动/排序竞态保护",
    "修复插电后 env_task 停更、缩略图预生成锁死、SNTP 停网 DNS 残留与 Wi-Fi/SD 并发竞态",
    "组件修订号覆盖完整附加数据、缩略图主帧全量 CRC 校验，并修正长运行热插拔回绕"
  ],
  "project": "LumenFolio",
  "imageId": "e35c724427ba5a76fd624262c95004e25747cd3d3c83edd2040cebe2868032d0",
  "size": 2297856,
  "sha256": "8d851627d8dd515c43a2f14e815c5f9d2448b5522b8ab9a9f4a9ddc4480d7c4e"
}
