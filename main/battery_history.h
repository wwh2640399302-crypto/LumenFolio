#pragma once

#include <algorithm>
#include <cstdint>

#include "power_policy.h"
#include "battery_curve.h"

namespace lumenfolio::power {

// Board1 样机使用 1200 mAh。成品切换到 6000 mAh 时在此处修改额定值。
inline constexpr unsigned kCapacityMah = 1200;

// Board1 的 TP4056 使用 2 kΩ PROG 电阻。该值仅用于限制估算的增长速度。
inline constexpr unsigned kChargeLimitMa = 580;

// 插电常醒时整机约 80 mA 与电池并联（无电源路径分离），估算净充入量时先扣除该基线负载。
inline constexpr unsigned kPluggedLoadMa = 80;
inline constexpr unsigned kNetChargeLimitMa = kChargeLimitMa > kPluggedLoadMa ? kChargeLimitMa - kPluggedLoadMa : kChargeLimitMa;

/** @brief 按当前估算电量分档折减恒压尾电流上限（非库仑计校准值，仅避免高压段按满流计时虚飙至 99%）。 */
constexpr unsigned net_charge_ma(int percent)
{
    if (percent < 80) return kNetChargeLimitMa;
    if (percent < 90) return kNetChargeLimitMa / 2;
    if (percent < 95) return kNetChargeLimitMa / 4;
    return kNetChargeLimitMa * 15 / 100;
}

// TP4056 原始双脚编码：(CHRG# << 1) | STDBY#，两脚均低有效。
inline constexpr uint8_t kPinsBothLow = 0;   // 异常或瞬态，不得确认充满或用于学习压差
inline constexpr uint8_t kPinsCharging = 1;  // CHRG#=0, STDBY#=1
inline constexpr uint8_t kPinsFull = 2;      // CHRG#=1, STDBY#=0
inline constexpr uint8_t kPinsIdle = 3;      // CHRG#=1, STDBY#=1

// 对外状态码，与 board_charge_t 枚举值一致。
inline constexpr uint8_t kStateUnknown = 0;
inline constexpr uint8_t kStateCharging = 1;
inline constexpr uint8_t kStateFull = 2;
inline constexpr uint8_t kStateIdle = 3;

inline constexpr int64_t kFullConfirmUs = 2000000;       // 满电确认：连续 2 秒报 10
inline constexpr int64_t kFullPulseWindowUs = 60000000;  // 满电脉冲统计窗口：60 秒
inline constexpr uint8_t kFullPulseCount = 3;            // 窗口内出现 3 次高压 10 脉冲即锁存满电
inline constexpr int kFullMinMv = 4150;                 // 首次确认的两条路径都要求高端电压

/**
 * @brief 只在高电压下接受连续 2 秒的 10，或最近 60 秒内 3 个独立的 10 脉冲。
 * 边沿序号改变时中断连续计时。未经消抖的跳变不能增加脉冲次数。
 * 确认后，复充与双低均维持满电，直到观测到拔线（11）。
 */
struct FullConfirmation {
    bool confirmed = false;
    int64_t full_first_us = -1;
    int64_t pulse_us[kFullPulseCount] = {};
    uint32_t last_edge = 0;
    uint8_t pulse_count = 0;
    uint8_t last_pins = kPinsIdle;

    bool pending() const { return !confirmed && full_first_us >= 0; }

    /** @brief 返回待复核的等待毫秒数；无待定状态返回 0。 */
    uint32_t recheck_delay_ms(int64_t now_us) const
    {
        if (confirmed || full_first_us < 0) return 0;
        const int64_t elapsed = now_us >= full_first_us ? now_us - full_first_us : 0;
        if (elapsed >= kFullConfirmUs) return 200;
        return static_cast<uint32_t>((kFullConfirmUs - elapsed + 999) / 1000) + 50;
    }

    bool update(uint8_t pins, int64_t now_us, int mv, uint32_t edge = 0)
    {
        if (pins == kPinsIdle) {
            *this = {};
            return false;
        }
        if (confirmed) return true;

        if (edge != last_edge || now_us < full_first_us) full_first_us = -1;
        last_edge = edge;
        const bool rising = last_pins != kPinsFull;
        last_pins = pins;
        if (pins != kPinsFull || mv < kFullMinMv) {
            full_first_us = -1;
            return false;
        }
        if (full_first_us < 0) full_first_us = now_us;
        if (rising) {
            // 丢弃已过期的脉冲，仍在滑动窗口中的每一次都必须保留。
            uint8_t kept = 0;
            for (uint8_t i = 0; i < pulse_count; ++i) {
                if (pulse_us[i] <= now_us && now_us - pulse_us[i] <= kFullPulseWindowUs) {
                    pulse_us[kept++] = pulse_us[i];
                }
            }
            pulse_us[kept++] = now_us;  // 计满三次后锁存，下一次写入前必经拔线清零。
            pulse_count = kept;
        }
        confirmed = now_us - full_first_us >= kFullConfirmUs || pulse_count >= kFullPulseCount;
        if (confirmed) full_first_us = -1;
        return confirmed;
    }
};

/** @brief 充电进度仅供软件或 USB 复位后恢复。只有经双重校验的满电保存独立标记。 */
inline constexpr int kChargeHint = 1 << 24;
inline constexpr int kFullHint = 2 << 24;

constexpr int charge_hint(int mv, int percent)
{
    return (percent == 100 ? kFullHint : kChargeHint) | (mv << 8) | percent;
}

constexpr int restore_charge_hint(int hint, int mv)
{
    const int previous_mv = (hint >> 8) & 0xffff;
    const int percent = hint & 255;
    if (mv < previous_mv - 65 || mv > previous_mv + 65) return -1;
    if ((hint >> 24) == (kFullHint >> 24) && percent == 100 && previous_mv >= kFullMinMv) return 100;
    if ((hint >> 24) == (kChargeHint >> 24) && percent < 100) return percent;
    return -1;
}

/** @brief 原始双脚与对外充电状态切换记录，8 字节/条，跨深睡保留在 RTC 内存。 */
struct ChargeEvent {
    uint32_t second;
    uint16_t mv;
    uint8_t percent;
    uint8_t flags;  // bit0..1: 原始双脚；bit2..3: 对外状态；bit4: 去抖待定；bit5: 边沿触发

    static constexpr uint8_t pack(uint8_t pins, uint8_t state, bool pending, bool edge)
    {
        return static_cast<uint8_t>((pins & 3U) | ((state & 3U) << 2) |
                                    (pending ? 0x10U : 0U) | (edge ? 0x20U : 0U));
    }

    uint8_t pins() const { return flags & 3U; }
    uint8_t state() const { return (flags >> 2) & 3U; }
    bool pending() const { return (flags & 0x10U) != 0; }
    bool edge() const { return (flags & 0x20U) != 0; }
    bool has_percent() const { return percent <= 100; }
};

/** @brief 保留最近 24 条充电状态/双脚变化，相同稳态不重复占槽。 */
struct ChargeEventLog {
    static constexpr unsigned kSlots = 24;
    ChargeEvent events[kSlots];
    unsigned start;
    unsigned count;
    uint32_t last_second;

    void record(ChargeEvent event)
    {
        if (count && event.second < last_second) *this = {};
        last_second = event.second;
        if (count) {
            const auto &prev = events[(start + count - 1) % kSlots];
            // 只比较双脚、对外状态与待定标记，避免同状态下的重复边沿冲掉早期记录。
            if ((prev.flags & 0x1FU) == (event.flags & 0x1FU)) return;
        }
        if (count == kSlots) {
            events[start] = event;
            start = (start + 1) % kSlots;
        } else {
            events[(start + count) % kSlots] = event;
            ++count;
        }
    }
};

/** @brief 从最近的放电读数起算，最多按额定充电电流累加，端电压只提供第二道上限。 */
struct ChargeEstimate {
    int percent = -1;
    int64_t last_us = 0;
    uint64_t credit = 0;

    void start(int initial, int64_t now_us)
    {
        percent = initial >= 0 && initial <= 100 ? std::min(initial, 99) : -1;
        last_us = now_us;
        credit = 0;
    }

    /** @brief 只有相邻两次都在正常充电时才累加，中间的异常和待确认时间不补记。 */
    int observe(uint8_t previous_pins, uint8_t pins, int voltage_percent, int64_t now_us)
    {
        if (pins != kPinsCharging || previous_pins != kPinsCharging) {
            last_us = now_us;
            return percent;
        }
        return update(voltage_percent, now_us);
    }

    /** @brief 没有可信起点时返回 -1。逐百分点按净电流分档累加，仅保留不足 1% 的余量防突跳。 */
    int update(int voltage_percent, int64_t now_us)
    {
        if (percent < 0) return -1;
        if (now_us <= last_us) return percent;
        constexpr uint64_t per_point = uint64_t(kCapacityMah) * 36000000;
        uint64_t remain_us = uint64_t(now_us - last_us);
        last_us = now_us;
        const int max_target = std::clamp(voltage_percent, percent, 99);
        while (percent < max_target && remain_us > 0) {
            const uint64_t ma = net_charge_ma(percent);
            const uint64_t need_credit = per_point - credit;
            const uint64_t need_us = (need_credit + ma - 1) / ma;
            if (remain_us < need_us) {
                credit += remain_us * ma;
                remain_us = 0;
                break;
            }
            remain_us -= need_us;
            credit = 0;
            ++percent;
        }
        // 受电压上限或 99% 封顶挡住时只保留不足 1% 的零头，避免恒压期攒下虚假额度。
        if (remain_us > 0) {
            const uint64_t ma = net_charge_ma(percent);
            credit = (credit + remain_us * ma) % per_point;
        }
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
    // 从首次有效放电读数开始预热，候选样本跨定时深睡保留。
    uint32_t middle_s;
    uint32_t candidate_s;
    uint16_t candidates[3];
    uint8_t candidate_count;
    bool warming;
    uint16_t trend_mv;

    void reset_trend()
    {
        discharging = false;
        warming = false;
        candidate_count = 0;
        trend_mv = 0;
    }

    /** 首分钟仅作显示。随后取三份间隔至少一分钟的空载样本，以中间时刻及电压中位数为基线。 */
    void observe_voltage(BatteryPoint point, int filtered_mv)
    {
        trend_mv = filtered_mv;
        if (discharging) return;
        if (!warming) {
            warming = true;
            candidate_s = point.second;
            return;
        }
        if (point.second - candidate_s < 60) return;
        if (point.second - candidate_s > 1200) candidate_count = 0;
        if (candidate_count == 1) middle_s = point.second;
        candidates[candidate_count++] = point.mv;
        candidate_s = point.second;
        if (candidate_count < 3) return;
        std::sort(candidates, candidates + 3);
        if (candidates[2] - candidates[0] > 20) {
            candidate_count = 0;
            return;
        }
        const auto mv = candidates[1];
        baseline = {middle_s, mv, static_cast<uint8_t>(ocv_tenths(mv) / 10), false};
        discharging = true;
    }
    BatteryPoint last_shutdown;
    bool has_shutdown;

    /** @brief 低电关机紧接着充电时，小时桶和最新值都可能只剩充电样本。单独留存最后的复测。 */
    void mark_shutdown()
    {
        if (!count || latest.plugged || latest.mv > kShutdownMv) return;
        last_shutdown = latest;
        has_shutdown = true;
    }

    void record(BatteryPoint point, int filtered_mv = 0)
    {
        if (count && point.second < latest.second) *this = {};
        if (point.plugged || !point.has_percent()) {
            reset_trend();
        } else {
            observe_voltage(point, filtered_mv ? filtered_mv : point.mv);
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
        if (!discharging || elapsed < 7200 || baseline.mv < trend_mv + 15) return -1;
        const int drop = ocv_tenths(baseline.mv) - ocv_tenths(trend_mv);
        if (drop < 50) return -1;
        return (uint64_t(kCapacityMah) * drop * 36 + elapsed / 2) / elapsed;
    }
};

}  // namespace lumenfolio::power
