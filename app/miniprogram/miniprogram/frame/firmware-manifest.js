module.exports = {
  "name": "0.6.3-release",
  "version": "0.6.3",
  "build": 6024,
  "hardware": "Board1",
  "notes": [
    "电池 ADC 改为 64 点去头尾过采样并做 ±8 码插值，消除约 3 mV 量化台阶",
    "更换 25 °C 静置 OCV 曲线，低电关机解耦为独立 3500 mV 判定",
    "冷启或软复位充电无基准时按首帧补偿电压起算积分，避免长期显示未知",
    "移除持续待机档位，默认改为间歇且外供统一使用 1 秒间歇广播"
  ],
  "project": "LumenFolio",
  "imageId": "9896fdab50a4bf7338b1c82521281d1d5dc4faa58a4c7ba267ec2746539cd5a7",
  "size": 2297856,
  "sha256": "45d8699af39d605ce423da1e63b4180c75b300ccaa249a69aff036b621046b34"
}
