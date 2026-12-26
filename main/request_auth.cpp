#include "request_auth.h"

#include <cstdio>
#include <cstring>

#include "app.h"
#include "device_status.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "nvs.h"
#include "sodium.h"
#include "transfer_light.h"

namespace {
constexpr size_t kNonceBytes = 16;
constexpr int64_t kLifetimeUs = 15000000;
using Key = unsigned char[crypto_auth_hmacsha256_KEYBYTES];

struct Challenge {
    char nonce[2 * kNonceBytes + 1];
    int64_t expires;
};

// httpd 在同一任务内串行执行。并行下载可以各自持有一个待使用的挑战。
Challenge challenges[16] = {};
size_t cursor = 0;

/** @brief 仅在已配对的蓝牙访问时创建密钥，恢复出厂后原密钥立即失效。 */
bool read_key(Key &key, bool create)
{
    nvs_handle_t handle;
    if (nvs_open("device", create ? NVS_READWRITE : NVS_READONLY, &handle) != ESP_OK) return false;
    size_t size = sizeof(key);
    esp_err_t result = nvs_get_blob(handle, "lan_key", key, &size);
    if (create && result == ESP_ERR_NVS_NOT_FOUND) {
        size = sizeof(key);
        esp_fill_random(key, sizeof(key));
        result = nvs_set_blob(handle, "lan_key", key, sizeof(key));
        if (result == ESP_OK) result = nvs_commit(handle);
    }
    nvs_close(handle);
    return result == ESP_OK && size == sizeof(key);
}

/** @brief 只向蓝牙状态请求交付密钥。响应头由 httpd 借用到 handler 结束。 */
void provision(httpd_req_t *request)
{
    Key key = {};
    static char header[96];
    if (*deviceStatusIdentity() && read_key(key, true)) {
        char hex[sizeof(key) * 2 + 1];
        sodium_bin2hex(hex, sizeof(hex), key, sizeof(key));
        snprintf(header, sizeof(header), "%s/%s", deviceStatusIdentity(), hex);
        sodium_memzero(hex, sizeof(hex));
        httpd_resp_set_hdr(request, "X-Lumen-Key", header);
    }
    sodium_memzero(key, sizeof(key));
}

/** @brief 挑战码、请求方法和带查询参数的原始 URI 共同参与认证，成功后立即作废。 */
bool verify(httpd_req_t *request)
{
    char proof[32 + 1 + 64 + 1] = {};
    if (httpd_req_get_hdr_value_len(request, "X-Lumen-Auth") != sizeof(proof) - 1 ||
        httpd_req_get_hdr_value_str(request, "X-Lumen-Auth", proof, sizeof(proof)) != ESP_OK ||
        proof[32] != '/') return false;
    proof[32] = 0;
    unsigned char mac[crypto_auth_hmacsha256_BYTES];
    if (sodium_hex2bin(mac, sizeof(mac), proof + 33, 64, nullptr, nullptr, nullptr) != 0) return false;
    const char *method = http_method_str(static_cast<http_method>(request->method));
    char message[CONFIG_HTTPD_MAX_URI_LEN + 64];
    const int size = snprintf(message, sizeof(message), "%s\n%s\n%s", proof, method, request->uri);
    if (size <= 0 || size >= static_cast<int>(sizeof(message))) return false;
    const int64_t now = esp_timer_get_time();
    for (auto &entry : challenges) {
        if (entry.expires <= now || strcmp(proof, entry.nonce) != 0) continue;
        Key key = {};
        const bool valid = read_key(key, false) &&
            crypto_auth_hmacsha256_verify(mac, reinterpret_cast<const unsigned char *>(message), size, key) == 0;
        sodium_memzero(key, sizeof(key));
        if (valid) entry.expires = 0;
        return valid;
    }
    return false;
}

void send_challenge(httpd_req_t *request)
{
    auto &entry = challenges[cursor];
    cursor = (cursor + 1) % (sizeof(challenges) / sizeof(challenges[0]));
    unsigned char random[kNonceBytes];
    esp_fill_random(random, sizeof(random));
    sodium_bin2hex(entry.nonce, sizeof(entry.nonce), random, sizeof(random));
    entry.expires = esp_timer_get_time() + kLifetimeUs;
    char header[64];
    snprintf(header, sizeof(header), "%s/%s", deviceStatusIdentity(), entry.nonce);
    httpd_resp_set_status(request, "401 Unauthorized");
    httpd_resp_set_hdr(request, "Cache-Control", "no-store");
    httpd_resp_set_hdr(request, "Connection", "close");
    httpd_resp_set_hdr(request, "X-Lumen-Challenge", header);
    httpd_resp_set_type(request, "text/plain; charset=utf-8");
    httpd_resp_sendstr(request, "请先通过蓝牙连接这台相框，授权局域网访问");
}
}  // namespace

bool app_request_is_trusted_ble(httpd_req_t *request)
{
    return transfer_light_channel(request) == TRANSFER_LIGHT_BLE;
}

bool app_authorize_request(httpd_req_t *request)
{
    const bool status = request->method == HTTP_GET && strcmp(request->uri, "/ota/status") == 0;
    if (app_request_is_trusted_ble(request)) {
        if (status && !app_factory_reset_in_progress()) provision(request);
        return true;
    }
    if (!app_factory_reset_in_progress() && verify(request)) return true;
    send_challenge(request);
    return false;
}
