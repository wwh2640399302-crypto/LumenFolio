#pragma once

#include <cstdint>

namespace lumenfolio::board {

/**
 * @brief 只给稳定按下的 KEY3 计时。首个松手沿暂停计时，避免把释放消抖时间算进长按。
 * 若按键重新稳定按下，前一次松手是触点抖动，继续按原始按下沿计算时长。
 * 调用方在每次稳定按下时重建对象，所有时间单位均为系统 tick。
 */
struct KeyHold {
    uint32_t pressed_at = 0;
    uint32_t released_at = 0;
    bool releasing = false;

    uint32_t elapsed(uint32_t now, bool down, uint32_t changed_at, uint32_t stable_ticks)
    {
        if (!down && !releasing) {
            released_at = changed_at;
            releasing = true;
        } else if (down && now - changed_at >= stable_ticks) {
            releasing = false;
        }
        return (releasing ? released_at : now) - pressed_at;
    }
};

}  // namespace lumenfolio::board
