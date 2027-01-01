#pragma once

#include <cstdint>

namespace lumenfolio::power {

/** 一次连接的双向协商。时间由 NimBLE 宿主提供，连接间隔单位为 1.25 ms。 */
struct LinkPolicy {
    static constexpr int64_t idle_us = 15000000;
    static constexpr uint16_t slow = 160;
    uint16_t original = 0;
    bool pending = false;
    bool declined = false;
    int64_t last_activity = 0;

    /** 只为本机主动放慢的连接恢复原速。已有省电延迟的链路由中心端管理。 */
    uint16_t target(int64_t now, uint16_t interval, uint16_t latency, bool busy) const
    {
        if (pending || declined || !interval) return 0;
        if (busy) return original && interval > original ? original : 0;
        if (original || latency || interval >= slow || now - last_activity < idle_us) return 0;
        return slow;
    }
};

/** 浅睡回调串行调用，余数属于各自的状态，避免跨状态借用微秒。 */
struct SleepFraction {
    uint32_t remainder = 0;
    __attribute__((always_inline)) inline uint32_t consume(uint32_t duration)
    {
        const uint32_t total = duration + remainder;
        remainder = total % 1000000;
        return total / 1000000;
    }
};

}  // namespace lumenfolio::power
