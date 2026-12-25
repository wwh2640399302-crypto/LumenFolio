#pragma once

#include <cstddef>

#include "esp_err.h"
#include "esp_http_server.h"

/** @brief 发送 UTF-8 纯文本 HTTP 响应。 */
esp_err_t http_send_text(httpd_req_t *request, const char *status, const char *message);

/** @brief 发送 JSON HTTP 响应，默认禁缓存并可选关闭连接。 */
esp_err_t http_send_json(httpd_req_t *request, const char *status, const char *json,
                         bool no_store = true, bool close_conn = false);

/**
 * @brief 完整读取固定长度 HTTP 请求体并追加 NUL 结尾。
 * @param[in]  request  HTTP 请求（调用方须先校验 content_len <= cap - 1）。
 * @param[out] out      输出缓冲，长度至少 cap 字节。
 * @param[in]  cap      缓冲总容量（含 NUL）。
 * @param[out] out_len  可选，回填实际读取字节数。
 * @return ESP_OK 读取完成；ESP_ERR_TIMEOUT 接收超时；ESP_ERR_INVALID_SIZE 超容；ESP_FAIL 读失败。
 */
esp_err_t http_recv_body(httpd_req_t *request, char *out, size_t cap, size_t *out_len = nullptr);

/** @brief 将字符串转义为 JSON 字段内容（不含首尾引号），确保始终 NUL 结尾。 */
void http_escape_json(char *out, size_t size, const char *value);

/**
 * @brief 从 application/x-www-form-urlencoded 请求体中解析键值。
 * @note 严格校验 %XX 十六进制转义，拒绝截断或非法转义序列。
 */
bool http_form_value(const char *body, const char *key, char *out, size_t out_size);
