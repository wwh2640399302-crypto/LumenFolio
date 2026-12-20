#pragma once

#include <stdint.h>
#include "weather_policy.h"

/** @brief 天气及可选空气质量响应的绘制快照。温度为摄氏度，湿度与降水概率统一为百分数。 */
struct ForecastPoint {
    int hour, temperature, code, rain;
};
struct Bulletin {
    char stamp[48];
    int temperature, feels, humidity, code, wind;
    int todayLow, todayHigh, tomorrowLow, tomorrowHigh, tomorrowCode;
    int hours;
    ForecastPoint forecast[24];
    bool indoor;
    // 沿用 v3 在 indoor 与 float 之间的三个对齐字节，避免移动旧快照的字段。
    uint8_t airIndex;  // 0 缺失，1 中国 AQI，2 中国 AQI-1H
    uint16_t aqi;
    float roomTemperature, roomHumidity;
    int battery;
    double latitude, longitude;
    char city[kWeatherPlaceTextBytes];
    uint32_t city_bitmap_crc;
};

/** @brief 当前城市名称的单色点阵（高位在左，1 为黑墨），由小程序随地点下发。 */
struct CityLabelBitmap {
    const uint8_t *pixels;
    int width;
    int height;
};

/** @brief 关机恢复时没有可读画面，复用内置字库绘制 SD 卡提示。 */
void draw_storage_notice(uint8_t *pixels, bool mounted);

/** @brief 在调用方独占的 960000 字节像素区绘制六色天气，行优先、偶数像素占高半字节。 */
void draw_bulletin(uint8_t *pixels, const Bulletin &report, const uint8_t *font,
                   const CityLabelBitmap *city_label = nullptr);
