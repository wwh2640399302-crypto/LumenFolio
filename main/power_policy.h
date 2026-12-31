#pragma once

#include <stdint.h>

namespace lumenfolio::power {

/** @brief 关机锁存跨深睡保留，只有确认恢复外部供电才清除。 */
enum class Level : uint8_t { normal, protect, shutdown };

/** @brief 采样任务发布，守护任务和 NimBLE 主机读取同一份电量策略。 */
Level current();

inline constexpr uint32_t kChargeCheckSeconds = 60;
inline constexpr uint32_t kLowConfirmDelayMs = 2000;
inline constexpr int kShutdownMv = 3500;

/** @brief 调用者串行提交空载电压样本。低电关机独立按电压阈值判定，避免被 OCV 曲线变动牵连。 */
struct LowBatteryCheck {
    uint8_t strikes = 0;
    int64_t first_us = 0;

    constexpr void observe(int millivolts, bool powered, bool valid, int64_t now_us)
    {
        if (powered || (valid && millivolts > kShutdownMv)) {
            strikes = 0;
        } else if (valid && strikes == 0) {
            strikes = 1;
            first_us = now_us;
        } else if (valid && now_us - first_us >= 1000LL * kLowConfirmDelayMs) {
            strikes = 2;
        }
    }
};

/** @brief 连续两次独立采样都确认未接外供且电压 <= 3500 mV 才进入关机，抑制插拔瞬变误触发。 */
constexpr bool shutdown_confirmed(uint8_t strikes, bool powered)
{
    return !powered && strikes >= 2;
}

/** @brief 关机按空载电压 <= kShutdownMv 判定，保护档与其余策略仍按电量百分比。 */
constexpr Level classify(int millivolts, uint8_t percent, bool powered, bool latched, bool shutdown_ok = true)
{
    if (powered) return Level::normal;
    if (latched || (shutdown_ok && millivolts <= kShutdownMv)) return Level::shutdown;
    return percent <= 20 ? Level::protect : Level::normal;
}

/** @brief 仅保留关闭(0)与间歇(1)，兼容旧值 2 归一到间歇。 */
constexpr uint8_t effective_mode(uint8_t configured, Level level)
{
    if (level == Level::shutdown) return 0;
    return configured == 0 ? 0 : 1;
}

/** @brief 已连接或开启间歇蓝牙时均允许自动浅睡。 */
constexpr bool allow_idle_sleep(uint8_t /*mode*/, bool keep_ble, bool connected)
{
    return keep_ble || connected;
}

/** @brief 仅配对窗口与 OTA 待确认重连保持 100 ms 快广播；外供统一 1 s 间歇，电池保护档放慢到 5 s。单位 0.625 ms。 */
constexpr uint16_t interval(uint8_t /*configured*/, Level level, bool pairing, bool powered = false,
                            bool fast_bonded = false)
{
    if (pairing || fast_bonded) return 160;
    if (powered) return 1600;
    return level == Level::protect ? 8000 : 1600;
}

}  // namespace lumenfolio::power
