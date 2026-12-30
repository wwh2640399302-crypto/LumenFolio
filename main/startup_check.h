#pragma once

#include <atomic>

namespace lumenfolio {

/**
 * @brief 只有应用服务、显示自检和蓝牙宿主全部就绪后才允许确认新镜像。
 *
 * 三个任务的完成顺序不固定。BLE 重同步可能多次上报同一项，
 * 用位掩码去重，仅在首次集齐时通知 OTA 服务。
 */
class StartupCheck {
public:
    enum class Part : unsigned { services = 1, display = 2, bluetooth = 4 };

    /** @return 本次上报是否首次完成全部启动检查。 */
    bool report(Part part)
    {
        constexpr unsigned all = static_cast<unsigned>(Part::services) |
                                 static_cast<unsigned>(Part::display) |
                                 static_cast<unsigned>(Part::bluetooth);
        const auto bit = static_cast<unsigned>(part);
        const auto previous = completed_.fetch_or(bit);
        return previous != all && (previous | bit) == all;
    }

private:
    std::atomic<unsigned> completed_{0};
};

}  // namespace lumenfolio
