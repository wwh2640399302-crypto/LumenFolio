#include "board_wifi.h"
#include "board_ble.h"
#include "power_policy.h"
#include "app.h"

#include <atomic>
#include <cstdio>
#include <cstring>
#include <mutex>

#include "esp_check.h"
#include "esp_event.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_netif.h"
#include "esp_wifi.h"
#include "esp_timer.h"
#include "esp_netif_sntp.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "lwip/dns.h"
#include "lwip/tcpip.h"
#include "lwip/timeouts.h"
#include "led_fsm.h"
#include "nvs.h"
#include "nvs_util.h"

namespace {

constexpr const char *kTag = "wifi";

// 上板排查用：连接前先扫一次，日志里就能看出目标热点在不在、信号多强。
constexpr bool kScanOnBoot = false;
constexpr uint16_t kMaxScanRecords = 20;
constexpr uint32_t kRetryDelayMs = 2000;
constexpr char kNamespace[] = "wifi";
constexpr char kSsidKey[] = "ssid";
constexpr char kPasswordKey[] = "password";

std::atomic<bool> started{false};
std::atomic<bool> s_lwip_cyclic_active{true};
std::mutex s_sntp_mutex;
bool s_sntp_active = false;
std::atomic<int64_t> s_last_sntp_sync_us{0};
std::atomic<uint32_t> last_use;
std::atomic<bool> weather_owned;

void stop_sntp()
{
    std::lock_guard lock(s_sntp_mutex);
    if (!s_sntp_active) return;
    esp_netif_sntp_deinit();
    s_sntp_active = false;
}

void start_sntp()
{
    const int64_t last = s_last_sntp_sync_us.load(std::memory_order_relaxed);
    if (last > 0 && esp_timer_get_time() - last < 6LL * 3600 * 1000000) return;
    std::lock_guard lock(s_sntp_mutex);
    if (s_sntp_active) return;
    esp_sntp_config_t cfg = ESP_NETIF_SNTP_DEFAULT_CONFIG("ntp.aliyun.com");
    cfg.sync_cb = [](struct timeval *) {
        s_last_sntp_sync_us.store(esp_timer_get_time(), std::memory_order_relaxed);
        app_wake_display();
        app_status_changed();
    };
    s_sntp_active = esp_netif_sntp_init(&cfg) == ESP_OK;
}

void set_lwip_cyclic_timers_cb(void *ctx)
{
    const bool enable = *static_cast<const bool *>(ctx);
    sys_timeouts_deinit();
    if (enable) {
        sys_timeouts_init();
    } else {
#if LWIP_DNS
        // ESP-IDF 的 DNS_STATE_DONE 缓存会让 dns_timeout_cb 在 Wi-Fi 关闭期间继续每秒唤醒 tcpip。
        dns_clear_cache();
        dns_tmr();
#endif
    }
}

void set_lwip_cyclic_timers(bool enable)
{
    if (s_lwip_cyclic_active.load() == enable) return;
    const err_t err = tcpip_callback_wait(&set_lwip_cyclic_timers_cb, &enable);
    if (err == ERR_OK) {
        s_lwip_cyclic_active.store(enable);
    } else {
        ESP_LOGW(kTag, "切换 lwIP 周期定时器失败（enable=%d err=%d）", enable ? 1 : 0, static_cast<int>(err));
    }
}

uint32_t now_ms()
{
    return static_cast<uint32_t>(esp_timer_get_time() / 1000);
}
std::atomic<uint8_t> standby_mode{1};
std::atomic<bool> usb_disk_mode{false};
bool initialized;

std::atomic<bool> connected{false};
std::atomic<bool> provisioned{false};
std::atomic<bool> stopping{false};
std::atomic<uint32_t> s_sta_gen{0};
std::atomic<uint32_t> retry_gen{0};
std::atomic<int> disconnect_reason{0};
std::mutex state_mutex;
std::mutex operation_mutex;
char current_ssid[33] = {};
char current_password[64] = {};
char current_ip[16] = {};
TaskHandle_t retry_task_handle = nullptr;
esp_netif_t *s_sta_netif = nullptr;
bool s_wifi_inited = false;
bool s_wifi_event_registered = false;
bool s_ip_event_registered = false;

void load_config()
{
    std::lock_guard lock(state_mutex);
    memset(current_ssid, 0, sizeof(current_ssid));
    memset(current_password, 0, sizeof(current_password));
    current_ip[0] = '\0';
    standby_mode.store(1);
    usb_disk_mode.store(false);
    provisioned.store(false);

    lumenfolio::nvs::NvsHandle handle;
    if (handle.open(kNamespace, NVS_READONLY) != ESP_OK) {
        return;
    }
    uint8_t value = 1;
    if (nvs_get_u8(handle, "standby", &value) == ESP_OK && value <= 2) {
        // 兼容已移除的“持续”档位(2)，归一为间歇(1)，避免升级后误关随时蓝牙。
        standby_mode.store(value == 0 ? 0 : 1);
    } else {
        standby_mode.store(1);
    }
    if (nvs_get_u8(handle, "usb_disk", &value) == ESP_OK && value <= 1) {
        usb_disk_mode.store(value != 0);
    } else {
        usb_disk_mode.store(false);
    }
    size_t length = sizeof(current_ssid);
    const esp_err_t ssid_result = nvs_get_str(handle, kSsidKey, current_ssid, &length);
    length = sizeof(current_password);
    const esp_err_t password_result = nvs_get_str(handle, kPasswordKey, current_password, &length);
    // Open networks have a saved empty string. An absent key means an incomplete profile.
    if (ssid_result == ESP_OK && current_ssid[0] != '\0' && password_result == ESP_OK) {
        provisioned.store(true);
    } else {
        memset(current_ssid, 0, sizeof(current_ssid));
        memset(current_password, 0, sizeof(current_password));
    }
}

esp_err_t save_config(const char *ssid, const char *password)
{
    lumenfolio::nvs::NvsHandle handle;
    esp_err_t err = handle.open(kNamespace, NVS_READWRITE);
    if (err != ESP_OK) {
        return err;
    }
    err = nvs_set_str(handle, kSsidKey, ssid);
    if (err == ESP_OK) {
        err = nvs_set_str(handle, kPasswordKey, password);
    }
    if (err == ESP_OK) {
        err = nvs_commit(handle);
    }
    return err;
}

void make_sta_config(wifi_config_t *sta, const char *ssid, const char *password)
{
    memset(sta, 0, sizeof(*sta));
    memcpy(sta->sta.ssid, ssid, strlen(ssid));
    memcpy(sta->sta.password, password, strlen(password));
    // 不强制认证方式；密码由 Wi-Fi 驱动按目标 AP 的认证类型使用。
    sta->sta.threshold.authmode = WIFI_AUTH_OPEN;
    sta->sta.pmf_cfg.capable = true;
    sta->sta.pmf_cfg.required = false;
}

/**
 * @brief 扫一次 2.4 GHz，把可见热点打进日志，并标出目标在不在。
 *
 * ESP32-S3 只有 2.4 GHz 射频：电脑热点如果被系统放在 5 GHz，这里永远看不见。
 * 必须在 Wi-Fi 启动之后调用。
 */
void scan_once()
{
    char target[33];
    {
        std::lock_guard lock(state_mutex);
        snprintf(target, sizeof(target), "%s", current_ssid);
    }

    wifi_scan_config_t scan = {};
    scan.show_hidden          = true;
    scan.scan_type            = WIFI_SCAN_TYPE_ACTIVE;
    scan.scan_time.active.min = 100;
    scan.scan_time.active.max = 300;

    esp_err_t err = esp_wifi_scan_start(&scan, true);
    if (err != ESP_OK) {
        ESP_LOGW(kTag, "扫描失败：%s", esp_err_to_name(err));
        return;
    }

    uint16_t count = 0;
    esp_wifi_scan_get_ap_num(&count);
    if (count > kMaxScanRecords) {
        count = kMaxScanRecords;
    }

    wifi_ap_record_t records[kMaxScanRecords] = {};
    if (count > 0) {
        err = esp_wifi_scan_get_ap_records(&count, records);
        if (err != ESP_OK) {
            ESP_LOGW(kTag, "取扫描结果失败：%s", esp_err_to_name(err));
            return;
        }
    }

    bool hit = false;
    for (uint16_t i = 0; i < count; ++i) {
        const char *ssid = reinterpret_cast<const char *>(records[i].ssid);
        const bool is_target = strcmp(ssid, target) == 0;
        hit = hit || is_target;
        ESP_LOGI(kTag, "  %-24s ch=%2u rssi=%3d auth=%d%s", ssid, records[i].primary,
                 records[i].rssi, static_cast<int>(records[i].authmode), is_target ? "  <==" : "");
    }
    ESP_LOGI(kTag, "扫描到 %u 个热点，%s %s", static_cast<unsigned>(count), target,
             hit ? "在列表里" : "没扫到");
}

/**
 * @brief 断线后延迟重连。
 *
 * 重连不能直接在事件回调里 sleep，也不能立刻猛试：AP 不在时 reason 201 会瞬间
 * 反复触发，把事件任务和日志淹掉。用通知把活交给本任务，隔 2 s 试一次。
 */
void retry_task(void *)
{
    for (;;) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        const uint32_t gen = retry_gen.load();
        vTaskDelay(pdMS_TO_TICKS(kRetryDelayMs));
        if (stopping.load() || retry_gen.load() != gen) {
            continue;
        }
        if (!connected.load()) {
            std::lock_guard lock(operation_mutex);
            if (stopping.load() || !started.load() || retry_gen.load() != gen) {
                continue;
            }
            const esp_err_t err = esp_wifi_connect();
            if (err != ESP_OK && err != ESP_ERR_WIFI_STATE) {
                ESP_LOGW(kTag, "重连失败：%s", esp_err_to_name(err));
            }
        }
    }
}

void on_wifi_event(void *, esp_event_base_t base, int32_t id, void *data)
{
    if (base != WIFI_EVENT || id != WIFI_EVENT_STA_DISCONNECTED) {
        return;
    }
    const auto *event = static_cast<const wifi_event_sta_disconnected_t *>(data);
    wifi_ap_record_t ap = {};
    const bool has_ap = esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
    {
        std::lock_guard lock(state_mutex);
        if (stopping.load() || !started.load()) {
            return;
        }
        // 切换热点后队列中可能残留旧 AP 的 DISCONNECTED；忽略与目标 SSID 不符或当前已重新关联的事件。
        const size_t current_len = strlen(current_ssid);
        const bool ssid_mismatch = event->ssid_len > 0 &&
                                   (event->ssid_len != current_len ||
                                    memcmp(event->ssid, current_ssid, current_len) != 0);
        const bool still_associated =
            has_ap && strncmp(reinterpret_cast<const char *>(ap.ssid), current_ssid, sizeof(current_ssid)) == 0;
        if (ssid_mismatch || still_associated) {
            ESP_LOGW(kTag, "忽略过期的断线事件（reason %d）", event->reason);
            return;
        }
        connected.store(false);
        disconnect_reason.store(event->reason);
        current_ip[0] = '\0';
    }
    ESP_LOGW(kTag, "连接断开（reason %d），%u ms 后重试", event->reason,
             static_cast<unsigned>(kRetryDelayMs));
    if (retry_task_handle != nullptr) {
        xTaskNotifyGive(retry_task_handle);
    }
}

void on_got_ip(void *, esp_event_base_t base, int32_t id, void *data)
{
    if (base != IP_EVENT || id != IP_EVENT_STA_GOT_IP) {
        return;
    }
    const auto *event = static_cast<const ip_event_got_ip_t *>(data);
    wifi_ap_record_t ap = {};
    const bool has_ap = esp_wifi_sta_get_ap_info(&ap) == ESP_OK;
    esp_netif_ip_info_t live_ip = {};
    const bool has_live_ip = s_sta_netif != nullptr &&
                             esp_netif_get_ip_info(s_sta_netif, &live_ip) == ESP_OK;
    char ip[16];
    char ssid[33];
    uint32_t gen = 0;
    snprintf(ip, sizeof(ip), IPSTR, IP2STR(&event->ip_info.ip));
    {
        std::lock_guard lock(state_mutex);
        if (stopping.load() || !started.load()) {
            return;
        }
        // 切换热点后队列中可能残留旧 AP 的 GOT_IP，校验实时关联 SSID 与网卡 IP 防止串配。
        if (!has_ap || !has_live_ip || live_ip.ip.addr != event->ip_info.ip.addr ||
            strncmp(reinterpret_cast<const char *>(ap.ssid), current_ssid, sizeof(current_ssid)) != 0) {
            ESP_LOGW(kTag, "忽略过期的 DHCP 事件（IP=%s）", ip);
            return;
        }
        gen = s_sta_gen.load();
        connected.store(true);
        disconnect_reason.store(0);
        snprintf(current_ip, sizeof(current_ip), "%s", ip);
        snprintf(ssid, sizeof(ssid), "%s", current_ssid);
    }
    ESP_LOGI(kTag, "已连上 %s，IP " IPSTR "，网关 " IPSTR "，OTA 端口 8080",
             ssid, IP2STR(&event->ip_info.ip), IP2STR(&event->ip_info.gw));
    if (stopping.load() || !started.load() || gen != s_sta_gen.load()) {
        return;
    }
    // 关联完成后再次关闭 modem sleep，防止省电模式拖慢局域网传图与预览；从拿到 IP 起重算空闲期。
    esp_wifi_set_ps(WIFI_PS_NONE);
    last_use.store(now_ms());
    // 日期组件独立于天气，DHCP 成功时按需校时；停网会立即卸载 SNTP 防止 60 分钟后触发离线 DNS 重试。
    start_sntp();
    if (stopping.load() || !started.load() || gen != s_sta_gen.load()) {
        stop_sntp();
        return;
    }
    led_event_post(LED_EV_WIFI_CONNECTED, 0);
}

}  // namespace

void board_wifi_load_config()
{
    load_config();
}

static esp_err_t init_sta()
{
    if (initialized) return ESP_OK;
    if (!s_sta_netif) {
        s_sta_netif = esp_netif_create_default_wifi_sta();
        if (!s_sta_netif) return ESP_ERR_NO_MEM;
        // 首次申请 DHCP 租约时就携带带 MAC 尾缀的产品主机名，避免多台相框同网冲突。
        char hostname[24] = "LumenFolio";
        uint8_t mac[6] = {};
        if (esp_read_mac(mac, ESP_MAC_BASE) == ESP_OK) {
            snprintf(hostname, sizeof(hostname), "LumenFolio-%02x%02x", mac[4], mac[5]);
        }
        ESP_ERROR_CHECK_WITHOUT_ABORT(esp_netif_set_hostname(s_sta_netif, hostname));
    }

    if (!s_wifi_inited) {
        wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();
        ESP_RETURN_ON_ERROR(esp_wifi_init(&cfg), kTag, "初始化 Wi-Fi");
        s_wifi_inited = true;
    }
    if (!s_wifi_event_registered) {
        ESP_RETURN_ON_ERROR(esp_event_handler_register(WIFI_EVENT, ESP_EVENT_ANY_ID, &on_wifi_event, nullptr),
                            kTag, "注册 Wi-Fi 事件");
        s_wifi_event_registered = true;
    }
    if (!s_ip_event_registered) {
        ESP_RETURN_ON_ERROR(esp_event_handler_register(IP_EVENT, IP_EVENT_STA_GOT_IP, &on_got_ip, nullptr),
                            kTag, "注册 DHCP 事件");
        s_ip_event_registered = true;
    }
    ESP_RETURN_ON_ERROR(esp_wifi_set_mode(WIFI_MODE_STA), kTag, "设置 STA 模式");

    if (retry_task_handle == nullptr &&
        xTaskCreate(retry_task, "wifi_retry", 3072, nullptr, 3, &retry_task_handle) != pdPASS) {
        retry_task_handle = nullptr;
        return ESP_ERR_NO_MEM;
    }
    initialized = true;
    return ESP_OK;
}

void board_wifi_touch()
{
    weather_owned.store(false);
    last_use.store(now_ms());
}

bool board_wifi_active()
{
    return started.load();
}

bool board_wifi_rf_info(int *rssi, int *channel, int *ps)
{
    if (!connected.load()) return false;
    wifi_ap_record_t ap = {};
    if (esp_wifi_sta_get_ap_info(&ap) != ESP_OK) return false;
    wifi_ps_type_t mode = WIFI_PS_NONE;
    esp_wifi_get_ps(&mode);
    if (rssi) *rssi = ap.rssi;
    if (channel) *channel = ap.primary;
    if (ps) *ps = static_cast<int>(mode);
    return true;
}

static void stop_sta_locked();

esp_err_t board_wifi_start_sta(bool for_weather)
{
    std::lock_guard lock(operation_mutex);
    if (app_factory_reset_in_progress()) return ESP_ERR_INVALID_STATE;
    if (!provisioned.load()) return ESP_ERR_INVALID_STATE;
    if (!for_weather) board_wifi_touch();
    if (started.load()) return ESP_OK;
    ESP_RETURN_ON_ERROR(init_sta(), kTag, "初始化 STA");
    char ssid[33];
    char password[64];
    {
        std::lock_guard state_lock(state_mutex);
        s_sta_gen.fetch_add(1);
        retry_gen.fetch_add(1);
        stopping.store(false);
        disconnect_reason.store(0);
        snprintf(ssid, sizeof(ssid), "%s", current_ssid);
        snprintf(password, sizeof(password), "%s", current_password);
    }
    wifi_config_t sta = {};
    make_sta_config(&sta, ssid, password);
    ESP_RETURN_ON_ERROR(esp_wifi_set_config(WIFI_IF_STA, &sta), kTag, "设置 STA 配置");
    set_lwip_cyclic_timers(true);
    const esp_err_t start_err = esp_wifi_start();
    if (start_err != ESP_OK) {
        set_lwip_cyclic_timers(false);
        ESP_LOGE(kTag, "启动 STA 失败：%s", esp_err_to_name(start_err));
        return start_err;
    }
    // OTA 传输不需要省电，关掉 modem sleep，射频保持唤醒。
    ESP_ERROR_CHECK_WITHOUT_ABORT(esp_wifi_set_ps(WIFI_PS_NONE));

    weather_owned.store(for_weather);
    last_use.store(now_ms());
    {
        std::lock_guard state_lock(state_mutex);
        started.store(true);
    }
    app_wake_guard();

    if (kScanOnBoot) {
        scan_once();
    }
    const esp_err_t err = esp_wifi_connect();
    if (err != ESP_OK && err != ESP_ERR_WIFI_CONN) {
        ESP_LOGW(kTag, "发起连接失败：%s", esp_err_to_name(err));
        stop_sta_locked();
        return err;
    }
    return ESP_OK;
}

esp_err_t board_wifi_configure(const char *ssid, const char *password)
{
    if (ssid == nullptr || password == nullptr) {
        return ESP_ERR_INVALID_ARG;
    }
    const size_t ssid_length = strlen(ssid);
    const size_t password_length = strlen(password);
    if (ssid_length == 0 || ssid_length > 32 ||
        (password_length != 0 && (password_length < 8 || password_length > 63))) {
        return ESP_ERR_INVALID_ARG;
    }

    std::lock_guard lock(operation_mutex);
    if (app_factory_reset_in_progress()) return ESP_ERR_INVALID_STATE;
    board_wifi_touch();
    esp_err_t err = save_config(ssid, password);
    if (err != ESP_OK) {
        return err;
    }
    provisioned.store(true);
    {
        std::lock_guard lock(state_mutex);
        s_sta_gen.fetch_add(1);
        retry_gen.fetch_add(1);
        snprintf(current_ssid, sizeof(current_ssid), "%s", ssid);
        snprintf(current_password, sizeof(current_password), "%s", password);
        current_ip[0] = '\0';
        connected.store(false);
        disconnect_reason.store(0);
    }

    if (!started.load()) {
        ESP_LOGI(kTag, "Wi-Fi 配置已保存，等待启动：%s", ssid);
        return ESP_OK;
    }

    wifi_config_t sta = {};
    make_sta_config(&sta, ssid, password);
    esp_wifi_disconnect();
    err = esp_wifi_set_config(WIFI_IF_STA, &sta);
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "应用 Wi-Fi 配置失败：%s", esp_err_to_name(err));
        return err;
    }
    err = esp_wifi_connect();
    if (err != ESP_OK) {
        ESP_LOGW(kTag, "发起新 Wi-Fi 连接失败：%s", esp_err_to_name(err));
        return err;
    }
    ESP_LOGI(kTag, "Wi-Fi 配置已保存并重连：%s", ssid);
    return ESP_OK;
}

void board_wifi_get_status(lumenfolio::board_wifi::status_t *out)
{
    if (out == nullptr) {
        return;
    }
    std::lock_guard lock(state_mutex);
    out->configured = provisioned.load();
    out->connected = connected.load();
    out->active = started.load();
    out->reason = disconnect_reason.load();
    snprintf(out->ssid, sizeof(out->ssid), "%s", current_ssid);
    snprintf(out->ip, sizeof(out->ip), "%s", current_ip);
}

/** @brief 调用者持有 operation_mutex，检查归属和关停之间禁止重启 STA。 */
static void stop_sta_locked()
{
    bool was_started = false;
    {
        std::lock_guard state_lock(state_mutex);
        s_sta_gen.fetch_add(1);
        retry_gen.fetch_add(1);
        stopping.store(true);
        connected.store(false);
        current_ip[0] = 0;
        was_started = started.load();
    }
    if (!was_started) {
        set_lwip_cyclic_timers(false);
        stop_sntp();
        return;
    }
    (void)esp_wifi_disconnect();
    (void)esp_wifi_stop();
    {
        std::lock_guard state_lock(state_mutex);
        started.store(false);
        connected.store(false);
        current_ip[0] = 0;
    }
    // 先结束在途 DNS 解析再卸载 SNTP，避免 dns_clear_cache 触发失败回调让 SNTP 重排超时。
    set_lwip_cyclic_timers(false);
    stop_sntp();
}

void board_wifi_suspend_lwip_timers()
{
    std::lock_guard lock(operation_mutex);
    if (started.load()) return;
    set_lwip_cyclic_timers(false);
}

esp_err_t board_wifi_forget()
{
    {
        std::lock_guard lock(operation_mutex);
        if (app_factory_reset_in_progress()) return ESP_ERR_INVALID_STATE;
        lumenfolio::nvs::NvsHandle handle;
        esp_err_t err = handle.open(kNamespace, NVS_READWRITE);
        if (err != ESP_OK) return err;
        const esp_err_t e1 = nvs_erase_key(handle, kSsidKey);
        const esp_err_t e2 = nvs_erase_key(handle, kPasswordKey);
        if ((e1 == ESP_OK || e1 == ESP_ERR_NVS_NOT_FOUND) &&
            (e2 == ESP_OK || e2 == ESP_ERR_NVS_NOT_FOUND)) {
            err = nvs_commit(handle);
        } else {
            err = e1 != ESP_OK ? e1 : e2;
        }
        handle.close();
        if (err != ESP_OK) return err;

        weather_owned.store(false);
        stop_sta_locked();
        std::lock_guard state_lock(state_mutex);
        provisioned.store(false);
        connected.store(false);
        disconnect_reason.store(0);
        current_ssid[0] = '\0';
        current_password[0] = '\0';
        current_ip[0] = '\0';
    }
    app_status_changed();
    ESP_LOGI(kTag, "已断开并清除保存的 Wi-Fi 配置");
    return ESP_OK;
}

void board_wifi_stop(bool idle_only)
{
    std::lock_guard lock(operation_mutex);
    if (!started.load()) return;
    if (idle_only) {
        // 关联和 DHCP 尚未完成时保留重试窗口，连接成功后才应用短空闲期。
        const bool protect = lumenfolio::power::current() == lumenfolio::power::Level::protect;
        const uint32_t timeout = connected.load() ? (protect ? 3000 : 10000) : 30000;
        if (now_ms() - last_use.load() < timeout) return;
    }
    stop_sta_locked();
}

void board_wifi_release_weather()
{
    std::lock_guard lock(operation_mutex);
    if (weather_owned.exchange(false)) stop_sta_locked();
}

uint8_t board_wifi_standby_mode()
{
    return standby_mode.load();
}

esp_err_t board_wifi_set_standby_mode(uint8_t mode)
{
    if (mode > 1) return ESP_ERR_INVALID_ARG;
    if (app_factory_reset_in_progress()) return ESP_ERR_INVALID_STATE;
    const esp_err_t err = lumenfolio::nvs::write_u8(kNamespace, "standby", mode);
    if (err == ESP_OK) {
        standby_mode.store(mode);
        board_ble_refresh_advertising();
        app_wake_guard();
    }
    return err;
}

bool board_wifi_usb_disk_mode()
{
    return usb_disk_mode.load();
}

esp_err_t board_wifi_set_usb_disk_mode(bool enabled)
{
    if (app_factory_reset_in_progress()) return ESP_ERR_INVALID_STATE;
    const esp_err_t err = lumenfolio::nvs::write_u8(kNamespace, "usb_disk", enabled ? 1 : 0);
    if (err == ESP_OK) {
        usb_disk_mode.store(enabled);
        app_wake_guard();
    }
    return err;
}
