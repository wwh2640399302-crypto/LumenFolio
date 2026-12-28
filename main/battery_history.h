#pragma once

#include <algorithm>
#include <cstdint>

namespace lumenfolio::power {

// Board1 样机使用 1200 mAh。成品切换到 6000 mAh 时在此处修改额定值。
inline constexpr unsigned kCapacityMah = 1200;

// Board1 的 TP4056 使用 2 kΩ PROG 电阻。该值仅用于限制估算的增长速度。
inline constexpr unsigned kChargeLimitMa = 580;

/** @brief 两次报满采样至少间隔两秒。恢复充电或拔线立即取消确认。 */
struct FullConfirmation {
    int64_t first_us = -1;

    bool update(bool full, int64_t now_us)
    {
        if (!full) {
            first_us = -1;
            return false;
        }
        if (first_us < 0 || now_us < first_us) first_us = now_us;
        return now_us - first_us >= 2000000;
    }
};

/** @brief 从最近的放电读数起算，最多按额定充电电流累加，端电压只提供第二道上限。 */
struct ChargeEstimate {
    int percent = -1;
    int64_t last_us = 0;
    uint64_t credit = 0;

    void start(int initial, int64_t now_us)
    {
        percent = std::clamp(initial, -1, 99);
        last_us = now_us;
        credit = 0;
    }

    /** @brief 没有可信起点时返回 -1。仅保留不足一个百分点的余量，避免恒压期攒下虚假额度。 */
    int update(int voltage_percent, int64_t now_us)
    {
        if (percent < 0) return -1;
        if (now_us <= last_us) return percent;
        constexpr uint64_t per_point = uint64_t(kCapacityMah) * 36000000;
        credit += uint64_t(now_us - last_us) * kChargeLimitMa;
        last_us = now_us;
        const int ceiling = std::min(99, percent + int(credit / per_point));
        credit %= per_point;
        percent = std::clamp(voltage_percent, percent, ceiling);
        return percent;
    }
};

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

// RTC 中用单字节哨兵保持样本为 8 字节，接口序列化时还原为 null。
inline constexpr uint8_t kUnknownPercent = 255;

/** @brief 每小时第一份电压样本，时钟使用 RTC 单调秒，网络校时不会改动样本间隔。 */
struct BatteryPoint {
    uint32_t second;
    uint16_t mv;
    uint8_t percent;
    bool plugged;

    bool has_percent() const { return percent <= 100; }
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
    BatteryPoint last_shutdown;
    bool has_shutdown;

    /** @brief 低电关机紧接着充电时，小时桶和最新值都可能只剩充电样本。单独留存最后的复测。 */
    void mark_shutdown()
    {
        if (!count || latest.plugged || latest.percent > 5) return;
        last_shutdown = latest;
        has_shutdown = true;
    }

    void record(BatteryPoint point)
    {
        if (count && point.second < latest.second) *this = {};
        if (point.plugged || !point.has_percent()) {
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
