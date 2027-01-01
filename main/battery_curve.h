#pragma once

#include <cstdint>

namespace lumenfolio::power {

/** 25 °C 静置 OCV，按 5 个百分点分档。保留十分之一个百分点到趋势计算结束。 */
constexpr int ocv_tenths(int mv)
{
    constexpr int volts_mv[] = {
        4200, 4150, 4110, 4080, 4020, 3980, 3950, 3910, 3870, 3850, 3840,
        3820, 3800, 3790, 3770, 3750, 3730, 3710, 3690, 3610, 3270,
    };
    if (mv >= volts_mv[0]) return 1000;
    for (int i = 1; i <= 20; ++i) {
        if (mv >= volts_mv[i]) {
            const int span = volts_mv[i - 1] - volts_mv[i];
            return (20 - i) * 50 + (mv - volts_mv[i]) * 50 / span;
        }
    }
    return 0;
}

}  // namespace lumenfolio::power
