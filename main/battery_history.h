#pragma once

#include <cstdint>

namespace lumenfolio::power {

// Board1 样机使用 1200 mAh。成品切换到 6000 mAh 时在此处修改额定值。
inline constexpr unsigned kCapacityMah = 1200;

/** @brief 按标称容量折算余量，无法补偿老化或替代电流采样。 */
constexpr unsigned remaining_mah(unsigned percent)
{
    return (percent * kCapacityMah + 50) / 100;
}

/** @brief 跨深睡保留的低负载电压滤波。按经过时间加权，频繁查状态不会加快收敛。 */
struct DischargeFilter {
    uint64_t last_us;
    int32_t microvolts;

    int update(int mv, uint64_t now_us)
    {
        const auto elapsed = now_us - last_us;
        const int32_t input = mv * 1000;
        if (!last_us || elapsed >= 1800000000ULL) {
            microvolts = input;
        } else {
            // 五分钟一次时新样本占一半，连续唤醒时单次毛刺的权重很小。
            const int64_t seconds = elapsed / 1000000;
            if (!seconds) return (microvolts + 500) / 1000;
            microvolts += (input - microvolts) * seconds / (300 + seconds);
        }
        last_us = now_us;
        return (microvolts + 500) / 1000;
    }
};

/** @brief 每小时第一份可信电量，时钟使用 RTC 单调秒，网络校时不会改动样本间隔。 */
struct BatteryPoint {
    uint32_t second;
    uint16_t mv;
    uint8_t percent;
    bool plugged;
};

/** @brief 保留最近 48 小时的整点分桶和最新值。充电或时间回退时重新建立放电基线。 */
struct BatteryHistory {
    static constexpr unsigned kSlots = 49;
    BatteryPoint points[kSlots];
    BatteryPoint latest;
    unsigned start;
    unsigned count;
    BatteryPoint baseline;
    bool discharging;

    void record(BatteryPoint point)
    {
        if (count && point.second < latest.second) *this = {};
        if (point.plugged) {
            discharging = false;
        } else if (!discharging) {
            baseline = point;
            discharging = true;
        }
        const bool new_hour = !count || latest.second / 3600 != point.second / 3600;
        latest = point;
        while (count && point.second - points[start].second > 48 * 3600) {
            start = (start + 1) % kSlots;
            --count;
        }
        if (new_hour || !count) {
            points[(start + count) % kSlots] = point;
            ++count;
        }
    }

    /** @brief 仅在连续放电至少两小时且下降至少五个百分点后提供等效平均电流，单位 0.1 mA。 */
    int estimated_tenths_ma() const
    {
        const unsigned elapsed = latest.second - baseline.second;
        const int drop = baseline.percent - latest.percent;
        if (!discharging || elapsed < 7200 || drop < 5) return -1;
        return (uint64_t(kCapacityMah) * drop * 360 + elapsed / 2) / elapsed;
    }
};

}  // namespace lumenfolio::power
