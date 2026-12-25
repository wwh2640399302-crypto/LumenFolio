#include "wifi_config.h"

#include <cctype>
#include <cstdio>
#include <cstring>

#include "app.h"
#include "board_wifi.h"
#include "esp_http_server.h"
#include "esp_log.h"
#include "http_util.h"
#include "ota_service.h"
#include "ota_update.h"
#include "request_auth.h"
#include "usb_disk.h"
#include "weather.h"

namespace {

constexpr const char *kTag = "wifi_cfg";
constexpr size_t kMaxBody = 512;

esp_err_t handle_status(httpd_req_t *request)
{
    if (!app_request_is_trusted_ble(request)) {
        return http_send_text(request, "403 Forbidden", "只能通过蓝牙读取相框 Wi-Fi 配置\n");
    }
    if (app_factory_reset_in_progress()) {
        return http_send_text(request, "409 Conflict", "相框正在恢复出厂设置\n");
    }
    lumenfolio::board_wifi::status_t status = {};
    board_wifi_get_status(&status);
    char escaped[256];
    char json[768];
    http_escape_json(escaped, sizeof(escaped), status.ssid);
    snprintf(json, sizeof(json),
             "{\"configured\":%s,\"connected\":%s,\"active\":%s,\"ssid\":\"%s\",\"ip\":\"%s\",\"reason\":%d,"
             "\"standby\":%s,\"standby_mode\":%u,\"usb_disk\":%s,\"usb_state\":\"%s\","
             "\"usb_error\":\"%s\",\"storage_generation\":%u}",
             status.configured ? "true" : "false", status.connected ? "true" : "false",
             status.active ? "true" : "false", escaped, status.ip, status.reason,
             board_wifi_standby() ? "true" : "false",
             static_cast<unsigned>(board_wifi_standby_mode()),
             board_wifi_usb_disk_mode() ? "true" : "false", usb_disk_state_name(),
             usb_disk_error_name(), static_cast<unsigned>(app_storage_generation()));
    return http_send_json(request, nullptr, json, false, false);
}

esp_err_t handle_update(httpd_req_t *request)
{
    if (!app_request_is_trusted_ble(request)) {
        return http_send_text(request, "403 Forbidden", "只能通过蓝牙修改相框 Wi-Fi\n");
    }
    if (app_factory_reset_in_progress()) {
        return http_send_text(request, "409 Conflict", "相框正在恢复出厂设置\n");
    }
    if (request->content_len == 0) {
        return http_send_text(request, "400 Bad Request", "请求体为空\n");
    }
    if (request->content_len > kMaxBody) {
        return http_send_text(request, "413 Content Too Large", "Wi-Fi 配置过长\n");
    }

    char body[kMaxBody + 1] = {};
    const esp_err_t recv_err = http_recv_body(request, body, sizeof(body));
    if (recv_err == ESP_ERR_TIMEOUT) {
        return http_send_text(request, "408 Request Timeout", "读取 Wi-Fi 配置超时\n");
    }
    if (recv_err != ESP_OK) {
        return http_send_text(request, "500 Internal Server Error", "读取 Wi-Fi 配置失败\n");
    }

    // 复用加密 BLE 配网入口，唤醒高速通道与修改热点互不覆盖。
    if (strcmp(body, "action=wake") == 0) {
        lumenfolio::board_wifi::status_t status = {};
        board_wifi_get_status(&status);
        if (!status.configured) return handle_status(request);
        if (board_wifi_start_sta() != ESP_OK) return http_send_text(request, "503 Service Unavailable", "Wi-Fi 启动失败");
        board_wifi_touch();
        app_wake_guard();
        return handle_status(request);
    }
    if (strcmp(body, "action=forget") == 0) {
        otaStatus_t ota = {};
        otaUpdateGetStatus(&ota);
        if (ota.phase == otaReceiving || ota.phase == otaRebootPending || weather_busy()) {
            return http_send_text(request, "409 Conflict", "正在升级或获取天气，请稍后重试\n");
        }
        const esp_err_t err = board_wifi_forget();
        if (err == ESP_ERR_INVALID_STATE) {
            return http_send_text(request, "409 Conflict", "正在恢复出厂，请稍后重试\n");
        }
        if (err != ESP_OK) {
            return http_send_text(request, "500 Internal Server Error", "清除 Wi-Fi 配置失败\n");
        }
        app_wake_guard();
        return handle_status(request);
    }
    if (!strcmp(body, "standby=0") || !strcmp(body, "standby=1") || !strcmp(body, "standby=2")) {
        if (board_wifi_set_standby_mode(static_cast<uint8_t>(body[8] - '0')) != ESP_OK) {
            return http_send_text(request, "500 Internal Server Error", "保存失败");
        }
        return handle_status(request);
    }
    if (!strcmp(body, "usb_disk=0") || !strcmp(body, "usb_disk=1")) {
        const bool enabled = body[9] == '1';
        if (board_wifi_set_usb_disk_mode(enabled) != ESP_OK) {
            return http_send_text(request, "500 Internal Server Error", "保存失败");
        }
        usb_disk_notify_config_changed();
        return handle_status(request);
    }
    char ssid[33] = {};
    char password[64] = {};
    if (!http_form_value(body, "ssid", ssid, sizeof(ssid)) ||
        !http_form_value(body, "password", password, sizeof(password))) {
        return http_send_text(request, "400 Bad Request", "缺少 ssid 或 password\n");
    }
    const size_t ssid_length = strlen(ssid);
    const size_t password_length = strlen(password);
    if (ssid_length == 0 || ssid_length > 32) {
        return http_send_text(request, "400 Bad Request", "Wi-Fi 名称必须为 1–32 字节\n");
    }
    if (password_length != 0 && (password_length < 8 || password_length > 63)) {
        return http_send_text(request, "400 Bad Request", "Wi-Fi 密码必须为空或 8–63 字节\n");
    }

    esp_err_t err = board_wifi_configure(ssid, password);
    if (err == ESP_OK) err = board_wifi_start_sta();
    if (err == ESP_ERR_INVALID_ARG) {
        return http_send_text(request, "400 Bad Request", "Wi-Fi 配置无效\n");
    }
    if (err != ESP_OK) {
        return http_send_text(request, "500 Internal Server Error", "保存 Wi-Fi 配置失败\n");
    }

    ESP_LOGI(kTag, "已通过蓝牙更新 Wi-Fi：%s", ssid);
    char escaped[256];
    char json[384];
    http_escape_json(escaped, sizeof(escaped), ssid);
    snprintf(json, sizeof(json), "{\"ok\":true,\"ssid\":\"%s\"}", escaped);
    return http_send_json(request, nullptr, json, false, false);
}

}  // namespace

esp_err_t app_register_wifi_config()
{
    static const httpd_uri_t routes[] = {
        {.uri = "/wifi", .method = HTTP_GET, .handler = handle_status, .user_ctx = nullptr},
        {.uri = "/wifi", .method = HTTP_POST, .handler = handle_update, .user_ctx = nullptr},
    };
    for (const auto &route : routes) {
        const esp_err_t err = otaServiceRegisterHandler(&route);
        if (err != ESP_OK) {
            return err;
        }
    }
    return ESP_OK;
}
