#include "device_name_http.h"

#include <cstdio>
#include <cstring>

#include "app.h"
#include "board_ble.h"
#include "cJSON.h"
#include "device_name.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "http_util.h"
#include "ota_service.h"
#include "request_auth.h"

namespace {

constexpr const char *kTag = "device_name";
constexpr size_t kMaxBody = 512;

bool json_name(const char *body, char *out, size_t out_size)
{
    cJSON *root = cJSON_Parse(body);
    if (root == nullptr) return false;
    const cJSON *name = cJSON_GetObjectItemCaseSensitive(root, "name");
    const bool valid = cJSON_IsString(name) && name->valuestring != nullptr &&
                       strlen(name->valuestring) < out_size;
    if (valid) strlcpy(out, name->valuestring, out_size);
    cJSON_Delete(root);
    return valid;
}

esp_err_t handle_device_name(httpd_req_t *request)
{
    if (!app_request_is_trusted_ble(request)) {
        return http_send_text(request, "403 Forbidden", "只能通过蓝牙修改设备名称\n");
    }
    if (app_factory_reset_in_progress()) {
        return http_send_text(request, "409 Conflict", "相框正在恢复出厂设置\n");
    }
    if (request->content_len == 0) {
        return http_send_text(request, "400 Bad Request", "请求体为空\n");
    }
    if (request->content_len > kMaxBody) {
        return http_send_text(request, "413 Content Too Large", "设备名称过长\n");
    }

    char body[kMaxBody + 1] = {};
    const esp_err_t recv_err = http_recv_body(request, body, sizeof(body));
    if (recv_err == ESP_ERR_TIMEOUT) {
        return http_send_text(request, "408 Request Timeout", "读取设备名称超时\n");
    }
    if (recv_err != ESP_OK) {
        return http_send_text(request, "500 Internal Server Error", "读取设备名称失败\n");
    }

    char name[kDeviceNameTextBytes] = {};
    const char *content_type = nullptr;
    const size_t content_type_length = httpd_req_get_hdr_value_len(request, "Content-Type");
    char type[64] = {};
    if (content_type_length > 0 && content_type_length < sizeof(type)) {
        if (httpd_req_get_hdr_value_str(request, "Content-Type", type, sizeof(type)) == ESP_OK) {
            content_type = type;
        }
    }
    const bool json_body = content_type != nullptr && strstr(content_type, "application/json") != nullptr;
    const bool parsed = json_body ? json_name(body, name, sizeof(name))
                                  : http_form_value(body, "name", name, sizeof(name));
    if (!parsed) {
        return http_send_text(request, "400 Bad Request", "缺少 name 参数\n");
    }

    char normalized[kDeviceNameTextBytes] = {};
    esp_err_t err = device_name_validate(name, normalized, sizeof(normalized));
    if (err == ESP_ERR_INVALID_SIZE) {
        return http_send_text(request, "400 Bad Request", "名称过长：最多 11 个卷标字节（约 5 个汉字）\n");
    }
    if (err != ESP_OK) {
        return http_send_text(request, "400 Bad Request", "名称包含不支持的字符\n");
    }

    char final_name[kDeviceNameTextBytes] = {};
    err = device_name_rename(normalized, final_name, sizeof(final_name));
    if (err == ESP_ERR_INVALID_ARG) {
        return http_send_text(request, "400 Bad Request", "名称无法写入 FAT 卷标，请换一个名称\n");
    }
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "保存设备名称失败：%s", esp_err_to_name(err));
        return http_send_text(request, "500 Internal Server Error", "保存设备名称失败\n");
    }

    app_wake_guard();
    board_ble_status_changed();
    char escaped[kDeviceNameTextBytes * 6 + 1] = {};
    http_escape_json(escaped, sizeof(escaped), final_name);
    char json[256] = {};
    snprintf(json, sizeof(json), "{\"ok\":true,\"device_name\":\"%s\"}", escaped);
    return http_send_json(request, nullptr, json, true, false);
}

}  // namespace

esp_err_t app_register_device_name()
{
    static const httpd_uri_t route = {
        .uri = "/device/name",
        .method = HTTP_POST,
        .handler = handle_device_name,
        .user_ctx = nullptr,
    };
    return otaServiceRegisterHandler(&route);
}
