#pragma once

#include <cinttypes>
#include <cstdio>
#include <cstring>
#include "app.h"
#include "board_sd.h"
#include "esp_http_server.h"

/** @brief 校验可选的 X-Lumen-Frame-Target 卷级前缀（卡号/USB 代次/挂载代次），保护上传与轮播写入。 */
inline bool frame_volume_matches(httpd_req_t *request)
{
    constexpr char header[] = "X-Lumen-Frame-Target";
    if (!httpd_req_get_hdr_value_len(request, header)) return true;
    char target[128] = {};
    if (httpd_req_get_hdr_value_str(request, header, target, sizeof(target)) != ESP_OK) return false;
    char prefix[64];
    snprintf(prefix, sizeof(prefix), "%" PRIu32 "/%" PRIu32 "/%" PRIu32,
             board_sd_serial(), app_usb_revision(), app_storage_generation());
    const size_t len = strlen(prefix);
    return strcmp(target, prefix) == 0 ||
           (strncmp(target, prefix, len) == 0 && target[len] == '/');
}
