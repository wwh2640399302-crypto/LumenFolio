#pragma once

#include "esp_http_server.h"

/** @brief 只接受加密 GATT 隧道连接到的回环套接字。 */
bool app_request_is_trusted_ble(httpd_req_t *request);

/** @brief 统一验证局域网请求。拒绝时已经发送状态码和配对提示。 */
bool app_authorize_request(httpd_req_t *request);
