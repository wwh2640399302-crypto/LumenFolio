#pragma once

#include "app.h"
#include "board_sd.h"
#include "storage_name.h"

namespace lumenfolio {

/** @brief 队列按值保存目标。提交时刻与面板完成时刻均使用本次启动的单调时钟。 */
struct DisplayRequest {
    display_cmd cmd = display_cmd::refresh;
    char sd_name[BOARD_SD_FRAME_NAME_BYTES]{};
    uint32_t transfer_id = 0;
    int64_t submitted_us = 0;
    uint32_t generation = 0;
    bool bound_to_card = false;

    /** @brief 点选已排队的上传目标时沿用其送屏记录，新上传仍有自己的 ID。 */
    bool preserves_upload(const DisplayRequest &picked) const
    {
        return cmd == display_cmd::pick_sd && !transfer_id &&
               picked.cmd == display_cmd::pick_sd && picked.transfer_id != 0 &&
               storage::same_name(sd_name, picked.sd_name);
    }
};

/**
 * @brief 显示任务独占的上一次成功记录。只合并在该次刷新完成前到达的同图点选。
 * @note 读图后图库发生变化时保守重读，防止同名覆盖或换卡后漏刷。上传和主动更新天气独立处理。
 */
struct CompletedDisplay {
    char name[BOARD_SD_FRAME_NAME_BYTES]{};
    uint32_t gallery_version = 0;
    int64_t finished_us = 0;

    bool covers(const DisplayRequest &request, uint32_t version) const
    {
        return request.cmd == display_cmd::pick_sd && !request.transfer_id &&
               request.submitted_us < finished_us && gallery_version == version &&
               storage::same_name(name, request.sd_name);
    }
};

}  // namespace lumenfolio
