#include <algorithm>
#include <atomic>
#include <cstdarg>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <utility>

#include "app.h"
#include "cJSON.h"
#include "esp_random.h"
#include "console.h"
#include "board_ble.h"
#include "ble_power_policy.h"
#ifdef LUMEN_BLE_POWER_TEST
#include "ble_power_test.h"
#endif
#include "board_i2c.h"
#include "board_init.h"
#include "board_keys.h"
#include "board_pins.h"
#include "board_power.h"
#include "power_policy.h"
#include "battery_history.h"
#include "http_util.h"
#include "environment_filter.h"
#include "esp_rtc_time.h"
#include "board_sd.h"
#include "playlist.h"
#include "widget.h"
#include "bulletin.h"
#include "weather.h"
#include "board_sleep.h"
#include "board_wifi.h"
#include "device_name.h"
#include "device_name_http.h"
#include "request_auth.h"
#include "device_status.h"
#include "display_reference.h"
#include "display_batch.h"
#include "embedded_frame.h"
#include "driver/gpio.h"
#include "driver/usb_serial_jtag.h"
#include "hal/gpio_ll.h"
#include "hal/rtc_cntl_ll.h"
#include "esp32s3/rom/rtc.h"
#include "soc/gpio_struct.h"
#include "esp_attr.h"
#include "esp_event.h"
#include "esp_netif.h"
#include "esp_timer.h"
#include "led_fsm.h"
#include "ota_update.h"
#include "shtc3.h"
#include "nvs.h"
#include "nvs_flash.h"
#include "nvs_util.h"

#if !CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC
#error "Select external memory for mbedTLS in sdkconfig (CONFIG_MBEDTLS_EXTERNAL_MEM_ALLOC=y)"
#endif
#include "ota_service.h"
#include "epd709.h"
#include "epd_fb.h"
#include "epd_frame.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_sleep.h"
#include "esp_pm.h"
#include "esp_system.h"
#include "esp_private/sleep_cpu.h"
#include "factory_reset.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "freertos/semphr.h"
#include "status.h"
#include "storage_name.h"
#include "startup_check.h"
#include "transfer_light.h"
#include "usb_disk.h"
#include "wifi_config.h"
#ifdef LUMEN_EPD_SELF_TEST
#include "epd_self_test.h"
#endif
#ifdef LUMEN_KEY_SELF_TEST
#include "key_self_test.h"
#endif

namespace {

constexpr const char *kTag = "LumenFolio";

// 空闲多久进深睡：取 2 分钟，既足够蓝牙/Wi-Fi 交互，也严格短于 5 分钟轮播周期，避免轮播永远抢在睡眠前重置计时。
// 定时唤醒且仅执行自动轮播/防残影补刷、未发生人工操作时，刷完后宽限 15 秒即回睡。
constexpr uint32_t kIdleSleepMs = 2 * 60 * 1000;
constexpr uint32_t kTimerAutoSleepMs = 15 * 1000;

using display_request = lumenfolio::DisplayRequest;
lumenfolio::CompletedDisplay s_completed_display;
constexpr size_t kDisplayQueueSize = 8;
constexpr size_t kTransferHistory = 16;

/** @brief 本次开机的上传结果。HTTP 与显示任务在锁内发布或读取，活动记录优先保留。 */
enum class transfer_stage { queued, spi, done, failed };
struct transfer_status {
    uint32_t id;
    transfer_stage stage;
    const char *message;
};
std::mutex s_transfer_mutex;
transfer_status s_transfers[kTransferHistory];
uint32_t s_last_transfer_id;

bool transfer_active(transfer_stage stage)
{
    return stage == transfer_stage::queued || stage == transfer_stage::spi;
}

void update_transfer(uint32_t id, transfer_stage stage, const char *message)
{
    if (id == 0) return;
    std::lock_guard lock(s_transfer_mutex);
    for (auto &record : s_transfers) {
        if (record.id == id && transfer_active(record.stage)) {
            record.stage = stage;
            record.message = message;
            return;
        }
    }
}

// 仅在 DRF 波形等待阶段允许降频。引脚保持和面板供电仍需维持到 POF 完成。
std::atomic<bool> s_panel_wait;

/** @brief 驱动已发出 DRF，此时面板波形仍在运行，上传结果可先交付。 */
void transfer_refresh_started(void *context)
{
    update_transfer(*static_cast<const uint32_t *>(context), transfer_stage::done, "画面已送达面板");
    s_panel_wait = true;
    app_wake_guard();
}

// 最近一次显示到第几张。放进 RTC 内存，深睡唤醒后接着上一张，不会跳回第一张。
RTC_DATA_ATTR int s_frame_index;

// TP4056 边沿和周期采样共同更新外部供电状态。
std::atomic<bool> s_plugged;
namespace power = lumenfolio::power;
std::atomic<power::Level> s_level{power::Level::normal};
RTC_DATA_ATTR bool s_shutdown_latched;
// 沿用 power/shut_scr 的 0、1 兼容旧版本。普通文件名同时是最后成功的轮播游标。
enum Screen : int32_t { Normal = 0, Shutdown = 1, Refreshing = 2, ShuttingDown = 3, StorageNotice = 4, Diagnostic = 5, RefreshingFrame = 6 };
using LastFrame = lumenfolio::storage::FrameReference;
RTC_DATA_ATTR Screen s_screen;
std::atomic<Screen> s_visible_screen{Normal};
LastFrame s_last_frame{}; // 启动阶段读入，随后仅显示任务更新。
std::atomic<bool> s_restore_requested{false};
std::atomic<bool> s_factory_screen_attempted{false};
bool s_nvs_ready = false;

/** @brief 显示任务发布的状态，供电源守护与命令入口读取。 */
enum class display_state { starting, idle, busy, dead };
std::atomic<display_state> s_display_state = display_state::starting;
std::atomic<unsigned> s_alloc_failures{0};
std::atomic<size_t> s_alloc_fail_size{0};
std::atomic<uint32_t> s_alloc_fail_caps{0};
std::atomic<const char *> s_alloc_fail_func{""};
std::atomic<const char *> s_last_result{"-"};   // 最近一次刷屏的结果，指向字符串常量
lumenfolio::board_sleep::wake_info s_wake;  // 本次启动的唤醒来源，开机时填一次
std::atomic<int64_t> s_idle_since_us{0}; // 上一次有命令的时刻
volatile bool s_sleep_requested;   // 控制台要求立刻睡
volatile bool s_sleep_hold;        // 本次开机不自动睡（台面调试用）
std::atomic<int> s_frame_transfer_count{0}; // 正在处理的画面请求计数（HTTP 任务与缩略图后台任务共用）
std::atomic<int> s_display_submit_count{0}; // post_display 从维护检查到入队的窗口
std::atomic<bool> s_display_activating{false}; // display_task 已取出命令、尚未进入 busy 的窗口
std::atomic<bool> s_interactive_wake{true}; // 发生按键/HTTP/BLE 交互时按完整空闲窗等待，否则定时任务完成即速睡
std::atomic<bool> s_going_to_sleep{false};
std::atomic<bool> s_factory_reset_active{false};
std::atomic<bool> s_storage_maintenance_active{false};
std::atomic<bool> s_boot_reset_pending{false};
std::atomic<uint32_t> s_storage_generation{0};
std::atomic<uint32_t> s_gallery_version{0};
std::atomic<uint32_t> s_usb_revision{0};
std::mutex s_frame_mutex;
char s_pending_name[BOARD_SD_FRAME_NAME_BYTES]{};
int64_t s_refresh_start_us = 0;
int s_refresh_seconds = 35;

/** @brief 用作用域覆盖天气、解码、送屏和失败返回，时间只统计面板刷新阶段。 */
struct PendingDisplay {
    explicit PendingDisplay(const char *name)
    {
        std::lock_guard lock(s_frame_mutex);
        strlcpy(s_pending_name, name, sizeof(s_pending_name));
        app_status_changed();
    }
    ~PendingDisplay()
    {
        std::lock_guard lock(s_frame_mutex);
        s_pending_name[0] = 0;
        s_refresh_start_us = 0;
    }
};
std::mutex s_storage_mutex;
bool s_factory_reset_wifi_active = false;
std::mutex s_sensor_mutex;
// 热惯性跨深睡保留，平滑器只在本次启动有效。两者由 s_sensor_mutex 串行保护。
RTC_DATA_ATTR lumenfolio::environment::ThermalState s_thermal;
RTC_DATA_ATTR power::DischargeFilter s_discharge;
RTC_DATA_ATTR power::BatteryHistory s_battery_history;
RTC_DATA_ATTR power::ChargeEventLog s_charge_events;
std::atomic<uint8_t> s_last_raw_pins{0xFF};
// 通知位可以合并中断，边沿序号独立保留连续满电计时是否被打断。
std::atomic<uint32_t> s_charge_edges{0};
std::atomic<bool> s_full_pending{false};
std::mutex s_history_mutex;

const char *charge_state_code(uint8_t state)
{
    switch (state) {
    case power::kStateCharging: return "charging";
    case power::kStateFull:     return "full";
    case power::kStateIdle:     return "idle";
    default:                    return "unknown";
    }
}

void record_charge_event(const board_power_sample_t &sample, bool pending, bool edge)
{
    const uint32_t second = static_cast<uint32_t>(esp_rtc_get_time_us() / 1000000);
    const uint8_t percent = sample.percent_unknown ? power::kUnknownPercent : sample.percent;
    const uint8_t flags = power::ChargeEvent::pack(sample.charge_pins, static_cast<uint8_t>(sample.charge),
                                                   pending, edge);
    std::lock_guard lock(s_history_mutex);
    s_charge_events.record({second, static_cast<uint16_t>(sample.millivolts), percent, flags});
}

/** @brief 只在采样任务或启动阶段调用。排除高负载放电读数，低电保护直接使用原始值。 */
uint8_t record_battery(const board_power_sample_t &sample, bool valid)
{
    const bool plugged = sample.charge != BOARD_CHARGE_IDLE;
    const uint64_t now = esp_rtc_get_time_us();
    uint8_t shown = sample.percent;
    int trend_mv = sample.millivolts;
    if (plugged) {
        s_discharge = {};
    } else if (!valid) {
        return shown;
    } else {
        const int filtered = s_discharge.update(sample.millivolts, now);
        if (shown <= 20) s_discharge = {};
        else {
            trend_mv = filtered;
            shown = std::max<uint8_t>(21, board_power_percent(filtered));
        }
    }
    std::lock_guard lock(s_history_mutex);
    const uint8_t percent = sample.percent_unknown ? power::kUnknownPercent : shown;
    s_battery_history.record({static_cast<uint32_t>(now / 1000000),
                              static_cast<uint16_t>(sample.millivolts), percent, plugged}, trend_mv);
    return shown;
}

std::atomic<bool> s_panel_powered{false};
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
// 下标依次为非连接待机、BLE 连接和面板供电，面板优先。
std::atomic<uint32_t> s_state_seconds[3]{};
std::atomic<uint32_t> s_state_cycles[3]{};
// PM 回调在双核空闲临界区执行，只累计整秒，读取端使用无锁 32 位快照。
std::atomic<uint32_t> s_light_sleep_s{0};
std::atomic<uint32_t> s_light_sleep_cycles{0};
std::atomic<uint32_t> s_light_sleep_short{0};
std::atomic<uint32_t> s_light_sleep_short_ms{0};
// 浅睡唤醒来源（TIMER/GPIO/其他）与睡时分布桶（<20/20-100/100-600/600-1200/>=1200 ms）。
std::atomic<uint32_t> s_sleep_wake_timer{0};
std::atomic<uint32_t> s_sleep_wake_gpio{0};
std::atomic<uint32_t> s_sleep_wake_other{0};
std::atomic<uint32_t> s_sleep_bins[5]{};
bool s_measure_sleep = false;

static_assert(lumenfolio::board::kPowerChgStat >= 32 && lumenfolio::board::kPowerFullStat >= 32,
              "charge status pins expected on high GPIO bank");
constexpr uint32_t kChargeIntrHighMask =
    (1U << (lumenfolio::board::kPowerChgStat - 32)) |
    (1U << (lumenfolio::board::kPowerFullStat - 32));

esp_err_t IRAM_ATTR record_light_sleep(int64_t duration_us, void *)
{
    static power::SleepFraction total{};
    static power::SleepFraction states[3]{};
    static uint32_t short_rem_us = 0;
    // ESP32-S3 浅睡恢复数字 GPIO 焊盘时会在非 RTC 充电脚产生假边沿，在开中断前清掉挂起位。
    if (duration_us > 0) {
        gpio_ll_clear_intr_status_high(&GPIO, kChargeIntrHighMask);
        const uint32_t wake_cause = rtc_cntl_ll_get_wakeup_cause();
        if (wake_cause & TIMER_EXPIRE) {
            s_sleep_wake_timer.fetch_add(1, std::memory_order_relaxed);
        } else if (wake_cause & GPIO_TRIG) {
            s_sleep_wake_gpio.fetch_add(1, std::memory_order_relaxed);
        } else {
            s_sleep_wake_other.fetch_add(1, std::memory_order_relaxed);
        }
    }
    if (duration_us >= 1000) {
        // 守护任务最长每 30 秒复查一次，保留不足 1 秒的尾数。
        const auto us = static_cast<uint32_t>(duration_us);
        const unsigned state = s_panel_powered.load(std::memory_order_relaxed) ? 2 :
                               board_ble_link_active() ? 1 : 0;
        const auto seconds = total.consume(us);
        const auto state_seconds = states[state].consume(us);
        if (seconds) s_light_sleep_s.fetch_add(seconds, std::memory_order_relaxed);
        if (state_seconds) s_state_seconds[state].fetch_add(state_seconds, std::memory_order_relaxed);
        s_state_cycles[state].fetch_add(1, std::memory_order_relaxed);
        s_light_sleep_cycles.fetch_add(1, std::memory_order_relaxed);
        const size_t bucket = duration_us < 20000 ? 0
                            : duration_us < 100000 ? 1
                            : duration_us < 600000 ? 2
                            : duration_us < 1200000 ? 3 : 4;
        s_sleep_bins[bucket].fetch_add(1, std::memory_order_relaxed);
    } else if (duration_us > 0) {
        const auto us = static_cast<uint32_t>(duration_us) + short_rem_us;
        short_rem_us = us % 1000;
        if (us >= 1000) s_light_sleep_short_ms.fetch_add(us / 1000, std::memory_order_relaxed);
        s_light_sleep_short.fetch_add(1, std::memory_order_relaxed);
    }
    return ESP_OK;
}
#endif
lumenfolio::environment::Filter s_environment;
TaskHandle_t s_env_task = nullptr;
TaskHandle_t s_power_task = nullptr;
TaskHandle_t s_guard_task = nullptr;
TaskHandle_t s_hotplug_task = nullptr;
std::atomic<bool> s_hotplug_irq_installed{false};
TaskHandle_t s_serial_task = nullptr;
SemaphoreHandle_t s_serial_console_stopped = nullptr;
std::atomic<bool> s_serial_console_stop_requested{false};
std::atomic<bool> s_serial_console_resume_pending{false};
std::atomic<bool> s_low_confirm_pending{false};

bool external_power();

extern "C" bool otaConfirmBlocked(void)
{
    return s_going_to_sleep.load() || app_storage_maintenance_active() || app_factory_reset_in_progress();
}

extern "C" bool ota_low_power_blocked(void)
{
    return !external_power() && (power::current() != power::Level::normal ||
                                 s_low_confirm_pending.load());
}

extern "C" bool storage_write_locked_for_ota()
{
    // OTA 在状态锁内复核；显示任务持存储锁读取 OTA 状态，反向只能尝试加锁。
    std::unique_lock lock(s_storage_mutex, std::try_to_lock);
    return !lock || s_going_to_sleep || s_display_state == display_state::busy ||
           app_storage_maintenance_active() || app_factory_reset_in_progress() ||
           ota_low_power_blocked();
}

bool ota_writing()
{
    otaStatus_t status = {};
    otaUpdateGetStatus(&status);
    return status.phase == otaReceiving || status.phase == otaRebootPending;
}

const char *display_state_name()
{
    switch (s_display_state) {
    case display_state::starting: return "starting";
    case display_state::idle:     return app_display_busy() ? "busy" : "idle";
    case display_state::busy:     return "busy";
    default:                      return "dead";
    }
}

/** @brief 往缓冲末尾追加一行，装不下就丢掉这一段。 */
void append(char *buf, size_t size, size_t *used, const char *fmt, ...)
{
    if (*used + 1 >= size) {
        return;
    }
    va_list args;
    va_start(args, fmt);
    const int written = vsnprintf(buf + *used, size - *used, fmt, args);
    va_end(args);
    if (written > 0 && static_cast<size_t>(written) < size - *used) {
        *used += static_cast<size_t>(written);
    }
}

const char *charge_name(board_charge_t charge)
{
    switch (charge) {
    case BOARD_CHARGE_CHARGING: return "充电中";
    case BOARD_CHARGE_FULL:     return "已充满";
    case BOARD_CHARGE_IDLE:     return "未接充电";
    default:                    return "未知";
    }
}

constexpr uint32_t kPowerNotifyEdge = 1U << 0;
constexpr uint32_t kPowerNotifyNow  = 1U << 1;
constexpr uint32_t kPowerNotifySchedule = 1U << 2;
constexpr uint32_t kPowerNotifyAll = kPowerNotifyEdge | kPowerNotifyNow | kPowerNotifySchedule;
constexpr int kShutdownUnlockMv = 3700;
constexpr int kDefaultChargeDropMv = 140;
constexpr int kMinChargeDropMv = 60;
constexpr int kMaxChargeDropMv = 300;
// 高于 4100 mV 已接近 TP4056 4.20 V 恒压限幅，插拔压差不再反映恒流内阻压降。
constexpr int kCcLearnCeilingMv = 4100;
constexpr int kChargeTaperStartMv = 4080;
constexpr int kFullVoltageMv = 4200;

int32_t power_nvs_read(const char *key, int32_t fallback)
{
    if (!s_nvs_ready) return fallback;
    return lumenfolio::nvs::read_i32("power", key, fallback);
}

bool power_nvs_write(const char *key, int32_t value)
{
    if (!s_nvs_ready) return false;
    const esp_err_t err = lumenfolio::nvs::write_i32_if_changed("power", key, value);
    if (err != ESP_OK) ESP_LOGE(kTag, "保存 %s 失败: %s", key, esp_err_to_name(err));
    return err == ESP_OK;
}

/** @brief 写屏前先记录意图，断电后即使无法读取面板，也能识别未完成的刷新。 */
void mark_screen(Screen state)
{
    s_screen = state;
    s_visible_screen.store(state);
    if (!power_nvs_write("shut_scr", state) && !power_nvs_write("shut_scr", state)) {
        ESP_LOGE(kTag, "屏幕状态 %d 未持久化，断电后可能需要手动刷新", int(state));
        led_event_post(LED_EV_ANOMALY, 0);
    }
}

/** @brief NVS 对整个版本化 blob 做校验，避免文件名、卡号与位置分开提交。 */
void remember_frame(const char *name, int index)
{
    std::lock_guard lock(s_frame_mutex);
    LastFrame next{board_sd_serial(), widget_dynamic(name) ? widget_day() : 0,
                   static_cast<uint32_t>(std::max(index, 0)), {}};
    strlcpy(next.name, name, sizeof(next.name));
    if (memcmp(&s_last_frame, &next, sizeof(next))) {
        const esp_err_t err = lumenfolio::nvs::write_blob("power", "frame_v1", &next, sizeof(next));
        if (err != ESP_OK) {
            ESP_LOGE(kTag, "保存画面位置失败，保留待恢复标记: %s", esp_err_to_name(err));
            return;
        }
        s_last_frame = next;
    }
    mark_screen(Normal);
}

/** @brief 校验文件引用，旧固件缺少待刷记录时返回空引用。 */
LastFrame read_frame_reference(const char *key)
{
    LastFrame loaded{};
    const auto err = lumenfolio::nvs::read_blob_exact("power", key, &loaded, sizeof(loaded));
    if (err != ESP_OK || loaded.name[sizeof(loaded.name) - 1] ||
        loaded.index > INT32_MAX || strpbrk(loaded.name, "/\\:")) {
        loaded = {};
    }
    return loaded;
}

/** @brief 先提交目标再发布刷新标记。只有 RefreshingFrame 能消费该记录，正常完成后旧目标自动失效。 */
void begin_frame_refresh(const char *name)
{
    LastFrame pending{board_sd_serial(), 0, 0, {}};
    strlcpy(pending.name, name, sizeof(pending.name));
    const esp_err_t err = lumenfolio::nvs::write_blob("power", "pending_frame", &pending, sizeof(pending));
    if (err != ESP_OK) ESP_LOGW(kTag, "无法保存待刷目标：%s", esp_err_to_name(err));
    mark_screen(err == ESP_OK ? RefreshingFrame : Refreshing);
}

/** @brief 挂卡并加载轮播设置后按名字重定位，旧下标只用于原件丢失后的后继选择。 */
void resume_frame()
{
    const LastFrame loaded = read_frame_reference("frame_v1");
    {
        std::lock_guard lock(s_frame_mutex);
        s_last_frame = loaded;
    }
    const int frame_count = playlist_frame_count();
    const bool same_card = loaded.card == board_sd_serial();
    const int index = same_card && loaded.name[0] ? playlist_frame_index(loaded.name) : -1;
    if (index >= 0) {
        s_frame_index = index;
        playlist_resume(loaded.name, loaded.day);
        ESP_LOGI(kTag, "恢复游标 %s idx=%d screen=%d", loaded.name, index, int(s_screen));
    } else if (loaded.name[0]) {
        s_frame_index = same_card && frame_count ? loaded.index % frame_count : 0;
        playlist_resume("", 0);
    }
    const bool missing = loaded.name[0] && index < 0 && frame_count > 0;
    const bool notice = s_screen == StorageNotice && !frame_count;
    s_restore_requested.store(!notice && (s_screen != Normal || missing));
}

extern const uint8_t s_shutdown_frame_start[] asm("_binary_shutdown_frame_bin_start");
extern const uint8_t s_shutdown_frame_end[] asm("_binary_shutdown_frame_bin_end");
extern const uint8_t s_factory_reset_frame_start[] asm("_binary_factory_reset_frame_bin_start");
extern const uint8_t s_factory_reset_frame_end[] asm("_binary_factory_reset_frame_bin_end");

void IRAM_ATTR charge_edge_isr(void *context)
{
    s_charge_edges.fetch_add(1, std::memory_order_relaxed);
    BaseType_t woken = pdFALSE;
    xTaskNotifyFromISR(static_cast<TaskHandle_t>(context), kPowerNotifyEdge, eSetBits, &woken);
    if (woken == pdTRUE) {
        portYIELD_FROM_ISR();
    }
}

void install_charge_edge_watch(TaskHandle_t target)
{
    if (target == nullptr) return;
    const esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) {
        ESP_LOGW(kTag, "充电中断服务不可用：%s", esp_err_to_name(err));
        return;
    }
    for (gpio_num_t pin : {lumenfolio::board::kPowerChgStat, lumenfolio::board::kPowerFullStat}) {
        gpio_set_intr_type(pin, GPIO_INTR_ANYEDGE);
        gpio_isr_handler_add(pin, charge_edge_isr, target);
    }
}

std::atomic<bool> s_sd_removed_edge{false};

void IRAM_ATTR sd_card_edge_isr(void *context)
{
    if (gpio_get_level(lumenfolio::board::kSdCardDetect) != 0) {
        s_sd_removed_edge.store(true, std::memory_order_relaxed);
    }
    BaseType_t woken = pdFALSE;
    vTaskNotifyGiveFromISR(static_cast<TaskHandle_t>(context), &woken);
    if (woken == pdTRUE) {
        portYIELD_FROM_ISR();
    }
}

esp_err_t install_sd_card_edge_watch(TaskHandle_t target)
{
    if (target == nullptr) return ESP_ERR_INVALID_ARG;
    esp_err_t err = gpio_install_isr_service(0);
    if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) return err;
    const gpio_num_t pin = lumenfolio::board::kSdCardDetect;
    err = gpio_set_intr_type(pin, GPIO_INTR_ANYEDGE);
    if (err == ESP_OK) err = gpio_isr_handler_add(pin, sd_card_edge_isr, target);
    if (err == ESP_OK) {
        err = gpio_intr_enable(pin);
        if (err != ESP_OK) gpio_isr_handler_remove(pin);
    }
    s_hotplug_irq_installed = err == ESP_OK;
    return err;
}

void remove_sd_card_edge_watch()
{
    if (!s_hotplug_irq_installed) return;
    const gpio_num_t pin = lumenfolio::board::kSdCardDetect;
    gpio_intr_disable(pin);
    gpio_isr_handler_remove(pin);
    gpio_set_intr_type(pin, GPIO_INTR_DISABLE);
    s_hotplug_irq_installed = false;
}

bool external_power()
{
    return board_power_charge() != BOARD_CHARGE_IDLE || usb_serial_jtag_is_connected() ||
           usb_disk_active();
}

/** @brief 关机、保护边界附近复测，三组中位数抑制短时跌落。 */
esp_err_t read_power(board_power_sample_t &sample)
{
    esp_err_t result = board_power_read(&sample);
    if (result != ESP_OK || sample.charge != BOARD_CHARGE_IDLE || sample.percent > 21) return result;
    board_power_sample_t second = {}, third = {};
    result = board_power_read(&second);
    if (result != ESP_OK) return result;
    result = board_power_read(&third);
    if (result != ESP_OK) return result;
    if (sample.millivolts > second.millivolts) std::swap(sample, second);
    if (second.millivolts > third.millivolts) std::swap(second, third);
    if (sample.millivolts < second.millivolts) sample = second;
    sample.charge_pins = board_power_charge_pins();
    sample.charge = (sample.charge_pins & 2U) == 0 ? BOARD_CHARGE_CHARGING
                    : ((sample.charge_pins & 1U) == 0 ? BOARD_CHARGE_FULL : BOARD_CHARGE_IDLE);
    return ESP_OK;
}

bool quiet_for_power()
{
    const auto display = s_display_state.load();
    if (display != display_state::idle && display != display_state::dead) return false;
    otaStatus_t ota = {};
    otaUpdateGetStatus(&ota);
    return !ota_phase_busy(ota.phase) &&
           !weather_busy() &&
           !s_factory_reset_active.load() && !s_storage_maintenance_active.load() &&
           !app_frame_worker_busy() &&
           s_frame_transfer_count.load() == 0 && !app_storage_transfer_pending();
}

board_charge_t s_last_charge = BOARD_CHARGE_UNKNOWN;
int s_last_percent = -1;
power::LowBatteryCheck s_low_battery;
std::atomic<bool> s_recheck_power{false};
int s_charge_drop_mv = kDefaultChargeDropMv;
int s_pre_charge_mv = 0;
int64_t s_pre_charge_us = 0;
int s_last_charging_mv = 0;
power::ChargeEstimate s_charge_estimate;
power::FullConfirmation s_full_confirmation;

// 由 s_sensor_mutex 串行保护。只复用最近一次空载样本，充电边沿始终重新采集。
int64_t s_quiet_sample_us = 0;
esp_pm_lock_handle_t s_sampling_lock = nullptr;

#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
esp_pm_lock_handle_t s_awake_lock = nullptr;

// 浅睡的 CPU 上下文要求连续的 retention DMA 内存，须在无线和任务栈分配前预留。
// 启动阶段持有满频锁，守护任务接管后才允许自动浅睡。
esp_err_t init_auto_sleep()
{
    esp_err_t err = esp_pm_lock_create(ESP_PM_CPU_FREQ_MAX, 0, "frame", &s_awake_lock);
    if (err != ESP_OK) return err;
    err = esp_pm_lock_acquire(s_awake_lock);
    if (err == ESP_OK) {
        esp_pm_config_t config = {};
        config.max_freq_mhz = CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ;
        config.min_freq_mhz = 40;
        config.light_sleep_enable = true;
        err = esp_pm_configure(&config);
        if (err == ESP_OK) {
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
            esp_pm_sleep_cbs_register_config_t callbacks = {};
            callbacks.exit_cb = record_light_sleep;
            s_measure_sleep = esp_pm_light_sleep_register_cbs(&callbacks) == ESP_OK;
#endif
            return ESP_OK;
        }
        esp_pm_lock_release(s_awake_lock);
    }
    esp_pm_lock_delete(s_awake_lock);
    s_awake_lock = nullptr;
    return err;
}
#endif

struct power_effects {
    bool write_chg_drop = false;
    int chg_drop_mv = 0;
    bool write_charge_hint = false;
    int charge_hint = 0;
    bool notify_usb = false;
    bool notify_env = false;
    bool status_changed = false;
    bool refresh_ble = false;
    bool wake_guard = false;
    bool wake_display = false;
    bool reschedule_power = false;
};

void run_power_effects(const power_effects &fx)
{
    if (s_nvs_ready && fx.write_chg_drop) power_nvs_write("chg_drop_mv", fx.chg_drop_mv);
    if (s_nvs_ready && fx.write_charge_hint) power_nvs_write("charge_hint", fx.charge_hint);
    if (fx.reschedule_power) app_reschedule_power();
    if (fx.notify_usb) usb_disk_notify_config_changed();
    if (fx.notify_env && s_env_task) xTaskNotifyGive(s_env_task);
    if (fx.status_changed) app_status_changed();
    if (fx.refresh_ble) board_ble_refresh_advertising();
    if (fx.wake_display) app_wake_display();
    if (fx.wake_guard) app_wake_guard();
}

/** @brief 恒压（CV）阶段充电电流趋近 0，IR 压降同步衰减；在 4080–4200 mV 区间线性收敛补偿值。 */
int compensated_charge_mv(int millivolts)
{
    int effective_drop = s_charge_drop_mv;
    if (millivolts >= kChargeTaperStartMv) {
        const int span = kFullVoltageMv - kChargeTaperStartMv;
        const int remain = std::max(0, kFullVoltageMv - millivolts);
        effective_drop = (s_charge_drop_mv * remain + span / 2) / span;
    }
    return std::max(0, millivolts - effective_drop);
}

/** @brief 串行确认首次满电，仅在连续正常充电期间累计电量，断开后重新建立基准。 */
void apply_charge_compensation(board_power_sample_t &sample, bool quiet, bool edge, power_effects &fx)
{
    const int64_t now_us = esp_timer_get_time();
    const uint8_t pins = sample.charge_pins & 3U;
    const uint8_t prev_pins = s_last_raw_pins.exchange(pins, std::memory_order_relaxed);
    if (pins == power::kPinsBothLow && prev_pins != power::kPinsBothLow) {
        ESP_LOGW(kTag, "TP4056 双脚同低(00)，电压 %d mV，按有外供但非充满处理", sample.millivolts);
    }
    const uint32_t edges = s_charge_edges.load(std::memory_order_relaxed);
    const bool full_confirmed = s_full_confirmation.update(pins, now_us, sample.millivolts, edges);
    const bool pending = s_full_confirmation.pending();
    if (s_full_pending.exchange(pending) != pending) {
        fx.wake_guard = true;
        if (pending) fx.reschedule_power = true;
    }

    if (full_confirmed) {
        sample.charge = BOARD_CHARGE_FULL;
        sample.percent = 100;
        sample.percent_unknown = false;
        s_charge_estimate.start(99, now_us);
        s_last_charging_mv = 0;
        record_charge_event(sample, pending, edge);
        return;
    }
    if (pins == power::kPinsIdle) {
        sample.charge = BOARD_CHARGE_IDLE;
        if (quiet && prev_pins == power::kPinsCharging && s_last_charging_mv < kCcLearnCeilingMv &&
            s_last_charging_mv > sample.millivolts + 40) {
            const int delta = std::clamp(s_last_charging_mv - sample.millivolts, kMinChargeDropMv, kMaxChargeDropMv);
            s_charge_drop_mv = (s_charge_drop_mv * 2 + delta) / 3;
            fx.write_chg_drop = true;
            fx.chg_drop_mv = s_charge_drop_mv;
            ESP_LOGI(kTag, "TP4056 拔电回落学习：-%d mV -> 补偿 %d mV", delta, s_charge_drop_mv);
        }
        s_charge_estimate = {};
        s_last_charging_mv = 0;
        s_pre_charge_mv = quiet ? sample.millivolts : 0;
        s_pre_charge_us = now_us;
        record_charge_event(sample, pending, edge);
        return;
    }
    // 01 正常充电、10 满电待复核、00 双脚同低异常均按有外供充电态处理，防止误判拔线或虚标满电。
    sample.charge = BOARD_CHARGE_CHARGING;
    const bool genuine_charging = pins == power::kPinsCharging;
    if (s_last_charge == BOARD_CHARGE_IDLE) {
        // 使用用户上次看到的可信放电值。插电同时启动 Wi-Fi 时也能取到这个基准。
        const auto &history = s_battery_history;
        const int initial = history.count && !history.latest.plugged && history.latest.has_percent()
            ? history.latest.percent : -1;
        s_charge_estimate.start(initial, now_us);
        if (quiet && genuine_charging && s_pre_charge_mv > 0 && sample.millivolts < kCcLearnCeilingMv &&
            now_us - s_pre_charge_us < 10LL * 60 * 1000000 &&
            sample.millivolts > s_pre_charge_mv + 40) {
            const int delta = std::clamp(sample.millivolts - s_pre_charge_mv, kMinChargeDropMv, kMaxChargeDropMv);
            s_charge_drop_mv = (s_charge_drop_mv * 2 + delta) / 3;
            fx.write_chg_drop = true;
            fx.chg_drop_mv = s_charge_drop_mv;
            ESP_LOGI(kTag, "TP4056 充电抬升学习：+%d mV -> 补偿 %d mV", delta, s_charge_drop_mv);
        }
    }
    const int comp_mv = compensated_charge_mv(sample.millivolts);
    const int estimate = s_charge_estimate.observe(prev_pins, pins, board_power_percent(comp_mv), now_us);
    sample.percent_unknown = estimate < 0;
    sample.percent = static_cast<uint8_t>(std::max(0, estimate));
    s_last_charging_mv = quiet && genuine_charging ? sample.millivolts : 0;
    record_charge_event(sample, pending, edge);
}

void publish_power(const board_power_sample_t &sample, bool valid, power_effects &fx)
{
    auto shown = sample;
    shown.percent = record_battery(sample, valid);
    deviceStatusSetPower(shown);

    // 插着电就一直显示电量色；电量变化超过 5% 才重播一次，避免周期采样频闪。
    const bool plugged = sample.charge == BOARD_CHARGE_CHARGING ||
                         sample.charge == BOARD_CHARGE_FULL;
    const bool just_plugged = plugged && s_last_charge != BOARD_CHARGE_CHARGING &&
                              s_last_charge != BOARD_CHARGE_FULL;
    const bool charge_changed = sample.charge != s_last_charge;
    const bool moved = plugged && !sample.percent_unknown &&
                       (std::abs(int(sample.percent) - s_last_percent) >= 5 ||
                        (sample.percent == 99 && s_last_percent < 99) ||
                        (sample.charge == BOARD_CHARGE_FULL && s_last_charge != BOARD_CHARGE_FULL));
    // 恢复已确认满电时沿用首次确认的电压，避免多次软复位逐次放宽 65 mV 窗口。
    if (plugged && (moved || just_plugged || charge_changed) &&
        !(s_last_charge == BOARD_CHARGE_UNKNOWN && sample.charge == BOARD_CHARGE_FULL)) {
        fx.write_charge_hint = true;
        fx.charge_hint = sample.percent_unknown ? 0 : power::charge_hint(sample.millivolts, sample.percent);
    } else if (!plugged && s_last_charge != BOARD_CHARGE_IDLE) {
        fx.write_charge_hint = true;
        fx.charge_hint = 0;
    }
    const bool is_full = sample.charge == BOARD_CHARGE_FULL;
    if (!sample.percent_unknown) led_battery_set_percent(shown.percent);
    if (s_last_percent < 0 || just_plugged || moved) {
        if (!led_fsm_any_state_active()) {
            led_event_post(LED_EV_BATTERY, sample.percent_unknown ? 50 : shown.percent);
        }
        s_last_percent = sample.percent;
    } else if (charge_changed && !sample.percent_unknown) {
        // 拔线时同步放电显示的基准。
        s_last_percent = sample.percent;
    }
    led_state_set(LED_STATE_CHARGING, plugged && !is_full);
    led_state_set(LED_STATE_FULL, is_full);
    const bool ext = plugged || usb_serial_jtag_is_connected() || usb_disk_active();
    s_low_battery.observe(sample.millivolts, ext, valid, esp_timer_get_time());
    const bool unplugged = !plugged && s_last_charge != BOARD_CHARGE_IDLE;
    const bool settling = !plugged && !valid && (unplugged || s_recheck_power.load());
    const bool pending = s_low_battery.strikes == 1 || settling;
    s_low_confirm_pending.store(!ext && s_low_battery.strikes == 1);
    const bool was_pending = s_recheck_power.exchange(pending);
    if (!was_pending && pending) {
        ESP_LOGI(kTag, "等待独立空载复测");
        fx.reschedule_power = true;
    }
    const auto level = settling && !ext ? power::current() : power::classify(
        sample.millivolts, sample.percent, ext, false, power::shutdown_confirmed(s_low_battery.strikes, ext));
    const bool level_changed = s_level.exchange(level) != level;
    deviceStatusSetWifiIdleMs(level == power::Level::protect ? 3000 : 10000);
    const bool changed = s_plugged.exchange(plugged) != plugged;
    fx.notify_usb = changed;
    fx.notify_env = changed;
    if (level == power::Level::shutdown && valid) {
        std::lock_guard lock(s_history_mutex);
        s_battery_history.mark_shutdown();
    }
    fx.status_changed = changed || level_changed || moved || charge_changed || (was_pending && !pending);
    fx.refresh_ble = (level_changed || changed) && level != power::Level::shutdown;
    if (changed && plugged && s_display_state == display_state::idle && s_visible_screen != Normal &&
        s_visible_screen != StorageNotice) {
        s_restore_requested.store(true);
        fx.wake_display = true;
    }
    s_last_charge = sample.charge;
    fx.wake_guard |= changed || level_changed || level == power::Level::shutdown;

    if (sample.percent_unknown) {
        ESP_LOGI(kTag, "电池 %d mV，等待可信电量基准，%s", sample.millivolts, charge_name(sample.charge));
    } else {
        ESP_LOGI(kTag, "电池 %d mV，显示 %u%%，策略 %u%%，%s", sample.millivolts,
                 unsigned(shown.percent), unsigned(sample.percent), charge_name(sample.charge));
    }
}

uint32_t full_recheck_ms()
{
    std::lock_guard lock(s_sensor_mutex);
    return s_full_confirmation.recheck_delay_ms(esp_timer_get_time());
}

esp_err_t sample_power_sync(bool force = false, bool edge = false)
{
    power_effects fx;
    {
        std::lock_guard lock(s_sensor_mutex);
        if (s_going_to_sleep.load()) return ESP_ERR_INVALID_STATE;
        if (!force && !s_full_confirmation.pending() && s_quiet_sample_us &&
            esp_timer_get_time() - s_quiet_sample_us < 2000000 &&
            board_power_charge_pins() == s_last_raw_pins.load(std::memory_order_relaxed)) return ESP_OK;

        board_power_sample_t sample = {};
        if (s_sampling_lock) esp_pm_lock_acquire(s_sampling_lock);
        const bool quiet = quiet_for_power() && !board_wifi_active();
        const uint32_t edges = s_charge_edges.load(std::memory_order_relaxed);
        const esp_err_t result = read_power(sample);
        if (s_sampling_lock) esp_pm_lock_release(s_sampling_lock);
        if (result != ESP_OK) {
            ESP_LOGW(kTag, "电池采样失败");
            return result;
        }
        // ADC 建立期间电平切换时，交给已排队的边沿通知复测，避免把两种状态拼成一个样本。
        if (edges != s_charge_edges.load(std::memory_order_relaxed)) return ESP_ERR_INVALID_STATE;
        const bool valid = quiet && quiet_for_power() && !board_wifi_active();
        s_quiet_sample_us = valid ? esp_timer_get_time() : 0;
        if (!valid && sample.charge == BOARD_CHARGE_IDLE) {
            // 拔线时 Wi-Fi 可能还未关闭，不能把充电估算沿用到下一次轮播。
            board_power_sample_t previous = {};
            if (deviceStatusPower(&previous)) {
                sample.percent = previous.percent;
                sample.percent_unknown = previous.percent_unknown || previous.charge != BOARD_CHARGE_IDLE;
            }
        }
        apply_charge_compensation(sample, valid, edge, fx);
        publish_power(sample, valid, fx);
    }
    run_power_effects(fx);
    return ESP_OK;
}

/** @brief 充电脚边沿按序号消抖。采样节流可由新通知打断，稳定拔线优先于复充节流。 */
void power_task(void *)
{
    install_charge_edge_watch(xTaskGetCurrentTaskHandle());
    esp_err_t result = ESP_OK;
    int64_t next_adc_us = 0;
    bool deferred = false;
    // 开机首样本早于 GPIO 中断安装，不能把无人观测的启动耗时算作连续 10。
    s_charge_edges.fetch_add(1, std::memory_order_relaxed);
    if (s_last_raw_pins.load(std::memory_order_relaxed) == 0xff || s_full_pending ||
        board_power_charge_pins() != s_last_raw_pins.load(std::memory_order_relaxed)) {
        result = sample_power_sync(true);
    }
    for (;;) {
        const uint32_t confirm_ms = full_recheck_ms();
        uint32_t wait_ms = (s_recheck_power.load() && !s_plugged)
            ? power::kLowConfirmDelayMs
            : (confirm_ms ? std::min<uint32_t>(confirm_ms, 30000U)
                          : ((s_plugged || result != ESP_OK || board_wifi_active()) ? 30000 : playlist_power_wait_ms()));
        if (deferred) {
            const int64_t remaining_us = std::max<int64_t>(0, next_adc_us - esp_timer_get_time());
            wait_ms = std::min(wait_ms, static_cast<uint32_t>((remaining_us + 999) / 1000));
        }
        uint32_t bits = 0;
        // 向上取整，避免在 RTC 截止时间前不足一个 tick 时反复零等待。
        const TickType_t ticks = pdMS_TO_TICKS(wait_ms + portTICK_PERIOD_MS - 1);
        const bool notified = xTaskNotifyWait(0, kPowerNotifyAll, &bits, ticks) == pdTRUE;
        if (s_going_to_sleep.load()) vTaskSuspend(nullptr);
        if (notified && !(bits & (kPowerNotifyEdge | kPowerNotifyNow))) continue;
        const bool edge = (bits & kPowerNotifyEdge) != 0;
        if (edge) {
            const auto sequence = s_charge_edges.load(std::memory_order_relaxed);
            vTaskDelay(pdMS_TO_TICKS(60));
            if (sequence != s_charge_edges.load(std::memory_order_relaxed)) continue;
            const uint8_t pins = board_power_charge_pins();
            const auto previous = s_last_raw_pins.load(std::memory_order_relaxed);
            // 首次判满前稳定的状态变化必须逐个采样。复充抖动或重复通知只延后 ADC，
            // 等待期间仍接收中断，拔线和显式采样可随时抢占。
            if (s_plugged && pins != power::kPinsIdle && !(bits & kPowerNotifyNow) &&
                esp_timer_get_time() < next_adc_us) {
                std::lock_guard lock(s_sensor_mutex);
                if (s_full_confirmation.confirmed || pins == previous) {
                    deferred = true;
                    continue;
                }
            }
        }
        const bool edge_sample = edge || deferred;
        deferred = false;
        result = sample_power_sync(edge_sample, edge_sample);
        if (edge_sample) next_adc_us = esp_timer_get_time() + 1500000;
    }
}

void sample_environment()
{
    if (!s_env_task || s_going_to_sleep) return;
    std::lock_guard lock(s_sensor_mutex);
    if (s_going_to_sleep) return;
    shtc3_sample_t sample = {};
    if (shtc3_read(&sample) != ESP_OK) {
        ESP_LOGW(kTag, "温湿度读取失败");
        return;
    }
    const auto now = esp_rtc_get_time_us();
    s_thermal.advance(now, s_thermal.active);
    if (!s_environment.sample(now, sample.temperature_c, sample.humidity_percent, s_thermal.heat)) {
        ESP_LOGW(kTag, "温湿度样本无效");
        return;
    }
    deviceStatusSetEnv({s_environment.temperature, s_environment.humidity});
    ESP_LOGI(kTag, "env_raw=%.2f,%.2f heat=%.3f env=%.2f,%.2f",
             sample.temperature_c, sample.humidity_percent, s_thermal.heat,
             s_environment.temperature, s_environment.humidity);
}

bool env_online()
{
    return s_plugged.load() || usb_serial_jtag_is_connected() || usb_disk_active() ||
           board_ble_active() || board_wifi_active();
}

void env_task(void *)
{
    sample_environment();
    for (;;) {
        if (s_going_to_sleep.load()) vTaskSuspend(nullptr);
        const bool online = env_online();
        if (online) {
            sample_environment();
            ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(5000));
        } else {
            ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        }
    }
}

/** @brief 显示任务从读图到刷屏结束期间保持黄色慢闪。 */
class DisplayBusyLight {
public:
    DisplayBusyLight() { led_state_set(LED_STATE_EPD_BUSY, true); }
    ~DisplayBusyLight() { led_state_set(LED_STATE_EPD_BUSY, false); }
};

/** @brief 刷新期间锁住翻页键，避免抖动或面板干扰在下一轮多翻一张。 */
class DisplayKeyLock {
public:
    DisplayKeyLock()
    {
        board_keys_set_locked(true);
        app_wake_guard();
    }
    ~DisplayKeyLock()
    {
        board_keys_set_locked(false);
        app_wake_guard();
    }
};

std::atomic<int64_t> s_panel_on_us{0};
std::atomic<uint64_t> s_panel_power_ms{0};

uint32_t panel_power_seconds()
{
    uint64_t total_ms = s_panel_power_ms.load(std::memory_order_relaxed);
    const int64_t on_us = s_panel_on_us.load(std::memory_order_relaxed);
    if (on_us > 0) {
        const int64_t now_us = esp_timer_get_time();
        if (now_us > on_us) total_ms += static_cast<uint64_t>(now_us - on_us) / 1000ULL;
    }
    return static_cast<uint32_t>(total_ms / 1000ULL);
}

/** @brief 上电 3V3_EXT 并初始化 EPD 与 SPI；已在供电态时直接返回。 */
bool ensure_panel_powered()
{
    if (s_panel_powered.load()) return true;
    const int64_t on_us = esp_timer_get_time();
    s_panel_on_us.store(on_us, std::memory_order_relaxed);
    board_power_rail_on();
    if (initEPD() != DONE) {
        ESP_LOGE(kTag, "EPD init 失败：BUSY 未拉高，先查 3V3_EXT(POWER_CTL) / RST / BUSY 走线");
        epdParkBus();
        board_power_rail_off();
        const int64_t elapsed_ms = (esp_timer_get_time() - on_us) / 1000;
        if (elapsed_ms > 0) s_panel_power_ms.fetch_add(static_cast<uint64_t>(elapsed_ms), std::memory_order_relaxed);
        s_panel_on_us.store(0, std::memory_order_relaxed);
        return false;
    }
    s_panel_powered.store(true);
    return true;
}

/** @brief 先浮空 EPD 控制脚防倒灌，再关断 3V3_EXT（浅睡与深睡共用）。 */
void power_down_panel()
{
    epdParkBus();
    board_power_rail_off();
    const int64_t on_us = s_panel_on_us.exchange(0, std::memory_order_relaxed);
    if (on_us > 0) {
        const int64_t elapsed_ms = (esp_timer_get_time() - on_us) / 1000;
        if (elapsed_ms > 0) s_panel_power_ms.fetch_add(static_cast<uint64_t>(elapsed_ms), std::memory_order_relaxed);
    }
    s_panel_powered.store(false);
}

/** @brief 把 back buffer 刷上屏；按需上电并在完成后断电 3V3_EXT，失败时断电重初始化重试一次。 */
bool present_back(const char *what, uint32_t transfer_id = 0)
{
    update_transfer(transfer_id, transfer_stage::spi, "正在向面板发送画面");
    if (!ensure_panel_powered()) {
        led_event_post(LED_EV_ANOMALY, 0);
        return false;
    }
    esp_err_t err = epd_fb_present(transfer_refresh_started, &transfer_id);
    s_panel_wait = false;
    app_wake_guard();
    if (err != ESP_OK) {
        ESP_LOGW(kTag, "刷屏失败（%s），尝试断电重初始化面板后重试一次", esp_err_to_name(err));
        power_down_panel();
        vTaskDelay(pdMS_TO_TICKS(50));
        if (ensure_panel_powered()) {
            err = epd_fb_present(transfer_refresh_started, &transfer_id);
            s_panel_wait = false;
            app_wake_guard();
        } else {
            ESP_LOGE(kTag, "面板重初始化失败");
        }
    }
    power_down_panel();
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "刷屏失败：%s", esp_err_to_name(err));
        led_event_post(LED_EV_ANOMALY, 0);
        return false;
    }
    ESP_LOGI(kTag, "%s已上屏", what);
    led_event_post(LED_EV_DONE, 0);
    return true;
}

/** @brief 统一从 SD 根目录加载并刷新画面；目标为 weather.bin 时释放存储锁完成联网与重绘。 */
esp_err_t show_sd_file(const char *sd_name, uint32_t transfer_id, bool local_only = false,
                       bool *sent = nullptr, std::unique_lock<std::mutex> *storage_lock = nullptr,
                       bool force_weather = true, bool manual = false)
{
    if (sd_name == nullptr || sd_name[0] == '\0') return ESP_ERR_INVALID_ARG;
    if (!playlist_can_display(sd_name, manual)) {
        playlist_shown(sd_name, false);
        return ESP_ERR_NOT_FOUND;
    }
    const PendingDisplay pending(sd_name);
    const bool is_weather = !local_only &&
                            lumenfolio::storage::same_name(sd_name, kWeatherFile);
    if (is_weather) {
        if (!weather_busy() && !weather_begin()) {
            playlist_shown(sd_name, false);
            return ESP_FAIL;
        }
        const auto weather_cfg = playlist_weather();
        const bool relock = storage_lock != nullptr && storage_lock->owns_lock();
        if (relock) storage_lock->unlock();
        sample_environment();
        // 手动点选/重刷强制拉取；自动轮播复用 15 分钟内的新鲜缓存，避免反复开 Wi-Fi。
        const bool ready = weather_prepare(weather_cfg, force_weather);
        if (relock) storage_lock->lock();
        if (s_going_to_sleep.load() || app_factory_reset_in_progress() || app_storage_maintenance_active()) {
            weather_finish(nullptr);
            return ESP_ERR_INVALID_STATE;
        }
        if (!ready) {
            weather_finish(nullptr);
            playlist_shown(kWeatherFile, false);
            return ESP_FAIL;
        }
    }

    char path[BOARD_SD_FRAME_PATH_BYTES] = {};
    const esp_err_t path_err = board_sd_resolve_frame_path(sd_name, path, sizeof(path));
    if (path_err != ESP_OK) {
        if (is_weather) weather_finish(nullptr);
        playlist_shown(sd_name, false);
        return path_err;
    }
    const DisplayBusyLight busy_light;
    if (transfer_id != 0) {
        update_transfer(transfer_id, transfer_stage::spi, "正在读取并准备画面");
    }
    const uint32_t gallery_version = app_gallery_version();
    const esp_err_t err = board_sd_load_frame(path);
    if (err == ESP_OK) {
        begin_frame_refresh(sd_name);
        std::lock_guard lock(s_frame_mutex);
        s_refresh_start_us = esp_timer_get_time();
        app_status_changed();
        if (sent) *sent = true;
    }
    const bool shown = err == ESP_OK && present_back(is_weather ? "天气" : path, transfer_id);
    if (is_weather) {
        weather_finish(shown ? "天气已上屏" : "天气送屏失败");
    }
    playlist_shown(sd_name, shown, !local_only && gallery_version == app_gallery_version());
    if (shown) {
        {
            std::lock_guard lock(s_frame_mutex);
            const int elapsed = (esp_timer_get_time() - s_refresh_start_us) / 1000000;
            if (elapsed >= 5 && elapsed <= 90) s_refresh_seconds = (3 * s_refresh_seconds + elapsed + 2) / 4;
        }
        const int index = playlist_frame_index(sd_name);
        if (index >= 0) s_frame_index = index;
        remember_frame(sd_name, index);
        if (factory_reset_screen_pending()) {
            const esp_err_t cleared = factory_reset_finish_screen(true);
            if (cleared == ESP_OK) {
                ESP_LOGI(kTag, "用户画面已替代恢复出厂单次画面");
            }
        }
        if (!local_only && !is_weather) {
            strlcpy(s_completed_display.name, sd_name, sizeof(s_completed_display.name));
            s_completed_display.gallery_version = gallery_version;
            s_completed_display.finished_us = esp_timer_get_time();
        }
        return ESP_OK;
    }
    return err != ESP_OK ? err : ESP_FAIL;
}

/** @brief 只刷指定来源，读取失败时保留屏幕现有画面。 */
esp_err_t show_picked_frame(const display_request &request, std::unique_lock<std::mutex> *storage_lock = nullptr,
                            bool force_weather = true)
{
    if (request.bound_to_card && request.generation != app_storage_generation()) return ESP_ERR_INVALID_STATE;
    const bool manual = request.bound_to_card && !request.transfer_id;
    return show_sd_file(request.sd_name, request.transfer_id, false, nullptr, storage_lock, force_weather, manual);
}

struct embedded_frame_source {
    const uint8_t *data;
    size_t size;
};

size_t embedded_frame_size(const uint8_t *begin, const uint8_t *end)
{
    const uintptr_t first = reinterpret_cast<uintptr_t>(begin);
    const uintptr_t last = reinterpret_cast<uintptr_t>(end);
    return last > first ? static_cast<size_t>(last - first) : 0;
}

esp_err_t read_embedded_frame(void *context, size_t offset, uint8_t *data, size_t size)
{
    const auto *source = static_cast<const embedded_frame_source *>(context);
    if (source == nullptr || (data == nullptr && size != 0) || source->data == nullptr ||
        offset > source->size || size > source->size - offset) {
        return ESP_ERR_INVALID_SIZE;
    }
    if (size != 0) memcpy(data, source->data + offset, size);
    return ESP_OK;
}

/** @brief 首次进入低电关机锁存前刷新内嵌低电提示图，不依赖 SD 卡。 */
void present_shutdown_screen()
{
    const bool manage_rail = !s_panel_powered.load();
    if (manage_rail) {
        if (!ensure_panel_powered() || (!epd_fb_ready() && epd_fb_init() != ESP_OK)) {
            ESP_LOGW(kTag, "关机提示图跳过：面板初始化不可用");
            power_down_panel();
            return;
        }
    } else if (s_display_state.load() == display_state::dead) {
        return;
    }

    embedded_frame_source source{
        s_shutdown_frame_start,
        embedded_frame_size(s_shutdown_frame_start, s_shutdown_frame_end),
    };
    uint8_t *back = epd_fb_back();
    uint8_t *scratch = const_cast<uint8_t *>(epd_fb_front());
    if (back != nullptr && scratch != nullptr && source.size != 0 &&
        epd_decode_and_draw_frame(read_embedded_frame, &source, source.size, scratch, back) == ESP_OK) {
        mark_screen(ShuttingDown);
        if (epd_fb_present(nullptr, nullptr) == ESP_OK) {
            mark_screen(Shutdown);
            ESP_LOGI(kTag, "已刷新低电关机提示画面");
        } else {
            ESP_LOGW(kTag, "低电关机提示画面送屏失败");
        }
    } else {
        ESP_LOGW(kTag, "低电关机提示画面解码失败");
    }

    if (manage_rail) {
        power_down_panel();
    }
}

/** @brief 恢复出厂收尾后单次刷新内嵌中性样片与品牌标识，不读取 SD 卡。 */
bool present_factory_reset_screen()
{
    const DisplayBusyLight busy_light;
    embedded_frame_source source{
        s_factory_reset_frame_start,
        embedded_frame_size(s_factory_reset_frame_start, s_factory_reset_frame_end),
    };
    uint8_t *back = epd_fb_back();
    uint8_t *scratch = const_cast<uint8_t *>(epd_fb_front());
    if (back == nullptr || scratch == nullptr || source.size == 0) {
        ESP_LOGE(kTag, "恢复出厂画面缓冲或内嵌资源不可用");
        (void)factory_reset_finish_screen(false);
        return false;
    }

    const esp_err_t decoded =
        epd_decode_and_draw_frame(read_embedded_frame, &source, source.size, scratch, back);
    if (decoded != ESP_OK) {
        ESP_LOGE(kTag, "恢复出厂画面解码失败：%s", esp_err_to_name(decoded));
        (void)factory_reset_finish_screen(false);
        return false;
    }
    mark_screen(Refreshing);
    if (!present_back("恢复出厂画面")) {
        (void)factory_reset_finish_screen(false);
        return false;
    }
    mark_screen(Normal);
    const esp_err_t finished = factory_reset_finish_screen(true);
    if (finished != ESP_OK) {
        ESP_LOGW(kTag, "恢复出厂画面已显示，但清除待办标记失败：%s", esp_err_to_name(finished));
    }
    return true;
}

/**
 * @brief 睡前收尾并进入深度睡眠，不返回。
 *
 * 顺序不能换：先停止 BLE 回调，再熄灯、卸载文件系统、释放面板控制脚，最后断 3V3_EXT 并睡。
 * 面板断电时控制脚若还拉着高电平，会经 ESD 二极管倒灌进已经关断的电源轨。
 */
[[noreturn]] void enter_deep_sleep(bool shutdown = false)
{
    s_going_to_sleep.store(true);
    {
        // 先持传感器锁等采样自然结束并让 SHTC3 回睡，再唤醒两个任务自行挂起，避免在 I2C/NVS 中途强行 Suspend。
        std::lock_guard lock(s_sensor_mutex);
        gpio_intr_disable(lumenfolio::board::kPowerChgStat);
        gpio_intr_disable(lumenfolio::board::kPowerFullStat);
        s_thermal.advance(esp_rtc_get_time_us(), false);
        (void)shtc3_sleep();
    }
    if (s_env_task != nullptr) xTaskNotifyGive(s_env_task);
    if (s_power_task != nullptr) xTaskNotify(s_power_task, kPowerNotifyEdge, eSetBits);
    board_keys_prepare_sleep();
    remove_sd_card_edge_watch();
    board_ble_suspend();
    board_wifi_stop();
    led_fsm_suspend();   // 未初始化时返回错误，灯本来就没亮过，忽略
    board_sd_unmount();  // 让 FAT 落盘、卡退出传输态
    if (shutdown && !s_shutdown_latched) {
        present_shutdown_screen();
    }
    power_down_panel();
    s_shutdown_latched = shutdown;
    lumenfolio::board_sleep::enter(shutdown ? power::kChargeCheckSeconds : playlist_sleep_seconds());
}

/** @brief 与存储维护窗互斥地设置睡眠转换标志，避免清理或重命名中途进入深睡。 */
bool begin_sleep_transition()
{
    std::unique_lock<std::mutex> lock(s_storage_mutex, std::try_to_lock);
    if (!lock.owns_lock() || s_storage_maintenance_active.load() || s_factory_reset_active.load() ||
        s_going_to_sleep.load()) {
        return false;
    }
    s_going_to_sleep.store(true);
    return true;
}

uint32_t active_idle_timeout_ms()
{
    return s_interactive_wake.load() ? kIdleSleepMs : kTimerAutoSleepMs;
}

QueueHandle_t s_cmds;

/**
 * @brief 电源守护任务：决定什么时候睡。
 *
 * 单独一个任务，不挂在显示任务上——显示任务初始化失败退出、或者卡在刷屏里，
 * 设备照样要能睡着，否则电池会一直耗到没电。屏幕上有没有画面是另一回事。
 */
void power_guard_task(void *)
{
    bool was_powered = board_wifi_active();
    bool was_online = false;
    bool was_standby = false;
    bool charge_irq_enabled = true;
    TickType_t wait_ticks = 0;
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
    const auto awake = s_awake_lock;
    bool speed_released = false;
    esp_pm_lock_handle_t panel_lock = nullptr;
    bool panel_locked = false;
    (void)esp_pm_lock_create(ESP_PM_NO_LIGHT_SLEEP, 0, "panel", &panel_lock);
#endif
    for (;;) {
        (void)ulTaskNotifyTake(pdTRUE, wait_ticks);
        wait_ticks = pdMS_TO_TICKS(1000);
        // 仅当卡检测电平与挂载状态不一致时由守护任务唤醒兜底，避免稳态每 30 s 空转拿锁。
        if (s_hotplug_task && s_hotplug_irq_installed.load() &&
            board_sd_present() != board_sd_mounted()) {
            xTaskNotifyGive(s_hotplug_task);
        }

        otaStatus_t status = {};
        otaUpdateGetStatus(&status);
        const bool ota_busy = ota_phase_busy(status.phase);
        const auto display = s_display_state.load();
        const bool busy = weather_busy() || s_frame_transfer_count.load() > 0 ||
                          display == display_state::starting || display == display_state::busy ||
                          ota_busy || app_storage_transfer_pending() ||
                          s_factory_reset_active.load() || s_storage_maintenance_active.load() ||
                          app_frame_worker_busy() || usb_disk_busy() ||
                          (s_cmds && uxQueueMessagesWaiting(s_cmds) > 0) ||
                          board_keys_has_pending();
        // 浅睡中可能错过充电边沿，守护任务醒来时用实际电平兜底。
        const uint8_t pins = board_power_charge_pins();
        const bool charging = pins != power::kPinsIdle;
        if (s_power_task && pins != s_last_raw_pins.load(std::memory_order_relaxed)) {
            xTaskNotify(s_power_task, kPowerNotifyEdge, eSetBits);
        }
        const bool usb_serial = usb_serial_jtag_is_connected();
        const bool usb_disk = usb_disk_active();
        const bool powered = charging || usb_serial || usb_disk;
        if (s_serial_console_resume_pending.load() && !usb_disk) {
            app_serial_console_resume();
        }
        const bool online = env_online();
        if (online != was_online && s_env_task) xTaskNotifyGive(s_env_task);
        was_online = online;
        if (powered != was_powered) {
            usb_disk_notify_config_changed();
            if (s_serial_task) xTaskNotifyGive(s_serial_task);
            if (power::current() != power::Level::shutdown) board_ble_refresh_advertising();
        }
        was_powered = powered;
        // 充电时也允许空闲 Wi-Fi 在 10 s 后停用，避免常开射频拖慢充电并挡住 TP4056 截止报满。
        if (!busy && board_wifi_active()) board_wifi_stop(true);
        const auto level = power::current();
        deviceStatusSetWifiIdleMs(level == power::Level::protect ? 3000 : 10000);
        if (level == power::Level::shutdown && !busy && !external_power()) {
            if (!begin_sleep_transition()) continue;
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
            if (speed_released && awake) esp_pm_lock_acquire(awake);
#endif
            enter_deep_sleep(true);
        }
        if (s_sleep_requested && !busy) {
            if (!begin_sleep_transition()) continue;
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
            if (speed_released && awake) esp_pm_lock_acquire(awake);
#endif
            enter_deep_sleep();
        }
        const uint8_t standby_mode = power::effective_mode(board_wifi_standby_mode(), level);
        const bool keep_ble = board_ble_has_bonds() && standby_mode != 0;
        // 间歇档也需检查僵尸连接。关闭随时蓝牙时，空闲连接仍可浅睡，断开后再按原策略深睡。
        const bool connected = !powered && !busy && board_ble_connected();
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
        // 无 USB 串口/磁盘会话且无线与显示空闲时，充电态也允许自动浅睡以降低系统负载。
        // 首次满电待复核的两秒内保持 GPIO 中断可见，避免浅睡恢复清掉真正的回落沿。
        const bool charge_sleep = charging && !usb_serial && !usb_disk;
        // 波形期只释放满频锁，另持禁浅睡锁，避免自动浅睡改变面板控制脚。
        const bool can_slow = awake && !s_full_pending && !usb_serial && !usb_disk && !s_sleep_hold &&
                              !board_wifi_active() && !board_ble_needs_full_speed() && !ota_busy &&
                              s_frame_transfer_count.load() == 0;
        const bool standby = can_slow && !busy && !board_keys_interacting() &&
                             (charge_sleep || power::allow_idle_sleep(standby_mode, keep_ble, connected));
        // 满频锁刚释放时仍保留直接重刷的手感，持续闲置 10 s 才采用唤醒首击。
        const int64_t idle_us = esp_timer_get_time() - s_idle_since_us;
        const bool keys_standby = standby && standby_mode == 1 && idle_us >= 10000000;
        board_keys_set_standby(keys_standby);
        if (was_standby && !standby && !powered && display == display_state::idle) app_sample_power_now();
        was_standby = standby;
        const bool panel = can_slow && panel_lock && s_panel_wait;
        if (panel && !panel_locked) esp_pm_lock_acquire(panel_lock);
        const bool release = standby || panel;
        if (speed_released != release) {
            if (release) esp_pm_lock_release(awake);
            else esp_pm_lock_acquire(awake);
            speed_released = release;
            std::lock_guard lock(s_sensor_mutex);
            s_thermal.advance(esp_rtc_get_time_us(), !release);
        }
        if (!panel && panel_locked) esp_pm_lock_release(panel_lock);
        panel_locked = panel;
        // 电池浅睡期间关掉非 RTC 充电脚边沿中断，插拔由守护任务兜底发现；充电时恢复中断以捕捉充满脉冲。
        const bool want_charge_irq = !(standby && !charging);
        if (charge_irq_enabled != want_charge_irq) {
            if (want_charge_irq) {
                gpio_ll_clear_intr_status_high(&GPIO, kChargeIntrHighMask);
                gpio_intr_enable(lumenfolio::board::kPowerChgStat);
                gpio_intr_enable(lumenfolio::board::kPowerFullStat);
            } else {
                gpio_intr_disable(lumenfolio::board::kPowerChgStat);
                gpio_intr_disable(lumenfolio::board::kPowerFullStat);
                gpio_ll_clear_intr_status_high(&GPIO, kChargeIntrHighMask);
            }
            charge_irq_enabled = want_charge_irq;
        }
        if (standby && (keep_ble || charge_sleep)) {
            uint32_t standby_wait_ms = 30000;
            if (standby_mode == 1 && !keys_standby) {
                const uint32_t remain_ms = idle_us < 10000000 ? static_cast<uint32_t>((10000000 - idle_us) / 1000) + 50 : 50;
                standby_wait_ms = std::min<uint32_t>(standby_wait_ms, remain_ms);
            } else if (!charge_sleep) {
                // 对齐轮播 RTC 倒推的 300 s 电池采样相位，避免守护任务与 power_task 错开唤醒。
                const uint32_t phase_ms = playlist_power_wait_ms() % 30000U;
                standby_wait_ms = phase_ms == 0 ? 30000U : (phase_ms < 1000U ? 30000U + phase_ms : phase_ms);
            }
            wait_ticks = pdMS_TO_TICKS(standby_wait_ms + portTICK_PERIOD_MS - 1);
            continue;
        }
#endif
        if (board_ble_active()) {
            s_interactive_wake.store(true);
        }
        if (s_sleep_hold || powered || busy || keep_ble || board_keys_interacting() ||
            board_ble_active() || connected ||
            !gpio_get_level(lumenfolio::board::kKey1) ||
            !gpio_get_level(lumenfolio::board::kKey2) ||
            !gpio_get_level(lumenfolio::board::kKey3)) {
            continue;
        }
        const bool aux_wake_timed_out = board_keys_aux_wake_timed_out();
        const uint32_t timeout_ms = active_idle_timeout_ms();
        if (!aux_wake_timed_out &&
            esp_timer_get_time() - s_idle_since_us < static_cast<int64_t>(timeout_ms) * 1000) {
            continue;
        }
        if (!begin_sleep_transition()) continue;
        if (aux_wake_timed_out) {
            ESP_LOGI(kTag, "KEY3 亮电量灯后 5 秒内无第二次操作，进入深度睡眠");
        } else {
            ESP_LOGI(kTag, "空闲 %u ms 且未接充电器，进入深度睡眠", static_cast<unsigned>(timeout_ms));
        }
        enter_deep_sleep();
    }
}

/** @brief 按键语义转成刷屏命令。KEY3 没有翻页含义，当作原地重刷。 */
display_cmd cmd_for_key(board_key_t key)
{
    switch (key) {
    case BOARD_KEY_PREV: return display_cmd::prev;
    case BOARD_KEY_NEXT: return display_cmd::next;
    default:             return display_cmd::refresh;
    }
}

// 信号可以合并，实际命令始终由两条队列保存，显示任务初始化前投递也有效。
StaticSemaphore_t s_display_signal_storage;
SemaphoreHandle_t s_display_signal;

// 投递入口 app_post_display() 在文件末尾实现，控制台和按键都走它。

/**
 * @brief 调试串口控制台：按行收，回车执行。
 *
 * 命令语义全在 console.cpp，和 HTTP 的 /console 完全一致；这里只做收字节、
 * 回显、按行切分。串口是 USB-SERIAL-JTAG，和日志同一个口。
 */
void serial_cmd_task(void *)
{
    char line[192] = {};
    size_t length = 0;

    for (;;) {
        if (s_serial_console_stop_requested.load()) {
            if (s_serial_console_stopped != nullptr) {
                xSemaphoreGive(s_serial_console_stopped);
            }
            (void)ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        // 电池待机时由供电边沿唤醒，无需定时轮询串口。
        if (!s_plugged && !usb_serial_jtag_is_connected()) {
            (void)ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            continue;
        }
        uint8_t ch = 0;
        if (usb_serial_jtag_read_bytes(&ch, 1, pdMS_TO_TICKS(50)) != 1) {
            continue;
        }

        if (ch == '\r' || ch == '\n') {
            if (length == 0) {
                continue;
            }
            line[length] = '\0';
            char out[512] = {};
#ifdef LUMEN_BLE_POWER_TEST
            if (strcmp(line, "!blepower") == 0) {
                otaStatus_t ota = {};
                otaUpdateGetStatus(&ota);
                if (s_display_state != display_state::idle || weather_busy() || s_frame_transfer_count.load() > 0 ||
                    ota.phase != otaIdle || otaServicePendingVerification()) {
                    ESP_LOGW(kTag, "blepower busy");
                    length = 0;
                    continue;
                }
                led_fsm_suspend();
                ble_power_test_request();
            }
#endif
            // 私钥仅走 USB，凭据行从首字节开始禁止回显，HTTP 控制台无法调用此入口。
            if (strncmp(line, "!weather ", 9) == 0) {
                const bool saved = weather_provision(line + 9);
                explicit_bzero(line, sizeof(line));
                bool ensured = false;
                bool deferred = false;
                if (saved) {
                    std::unique_lock<std::mutex> lock(s_storage_mutex, std::try_to_lock);
                    if (!lock.owns_lock() || s_going_to_sleep.load() ||
                        app_storage_maintenance_active() || app_factory_reset_in_progress() ||
                        weather_busy()) {
                        deferred = true;
                    } else {
                        ensured = weather_ensure_file(playlist_weather());
                    }
                }
                if (!saved) {
                    snprintf(out, sizeof(out), "weather provision failed");
                } else if (deferred) {
                    snprintf(out, sizeof(out), "weather provision ok (deferred: busy, will apply on next refresh)");
                } else {
                    snprintf(out, sizeof(out), "weather provision ok%s", ensured ? "" : " (snapshot pending)");
                }
            } else {
                console_execute(line, out, sizeof(out));
            }
            // 回执自带换行，去掉行尾再交给日志，免得每次多一个空行。
            for (size_t i = strlen(out); i > 0 && out[i - 1] == '\n'; --i) {
                out[i - 1] = '\0';
            }
            ESP_LOGI(kTag, "%s", out);
            length = 0;
            continue;
        }

        if (ch == 0x08 || ch == 0x7f) {  // 退格
            if (length > 0) {
                --length;
            }
            continue;
        }

        if (ch >= 0x20 && ch < 0x7f && length + 1 < sizeof(line)) {
            line[length++] = static_cast<char>(ch);
            if (line[0] != '!') usb_serial_jtag_write_bytes(&ch, 1, 0);
        }
    }
}

bool factory_reset_screen_power_safe();

struct restore_outcome {
    bool complete;
    const char *status;
};

/** @brief 恢复时直接用卡中天气快照，不等待联网。损坏或丢失的文件按原位置向后查找。 */
restore_outcome restore_display()
{
    const DisplayKeyLock key_lock;
    if (factory_reset_screen_pending()) {
        if (!factory_reset_screen_power_safe()) {
            ESP_LOGW(kTag, "恢复出厂画面延后：当前处于低电、关机或睡眠保护状态");
            return {true, "factory-reset-deferred"};
        }
        if (s_factory_screen_attempted.exchange(true)) {
            return {true, "factory-reset-deferred"};
        }
        if (!factory_reset_claim_screen(true)) {
            ESP_LOGW(kTag, "恢复出厂画面无法开始：标记耗尽、损坏或 NVS 不可用");
            return {true, "factory-reset-claim-failed"};
        }
        const bool shown = present_factory_reset_screen();
        return {true, shown ? "factory-reset-ok" : "factory-reset-failed"};
    }

    // 只重放本卡已有的画面。文件丢失或损坏时，沿用上次成功画面和后继选择。
    if (s_screen == RefreshingFrame) {
        const auto pending = read_frame_reference("pending_frame");
        if (pending.name[0] && pending.card == board_sd_serial() &&
            playlist_frame_index(pending.name) >= 0) {
            bool sent = false;
            if (show_sd_file(pending.name, 0, true, &sent) == ESP_OK) return {true, "restored-target"};
            if (sent) return {false, "restore-failed"};
        }
    }
    char name[BOARD_SD_FRAME_NAME_BYTES] = {};
    playlist_current(name, sizeof(name));
    if (name[0]) {
        bool sent = false;
        if (show_sd_file(name, 0, true, &sent) == ESP_OK) return {true, "restored"};
        if (sent) return {false, "restore-failed"};
    }
    char fallback[BOARD_SD_FRAME_NAME_BYTES] = {};
    if (playlist_replacement(s_frame_index, name, fallback, sizeof(fallback))) {
        const bool shown = show_sd_file(fallback, 0, true) == ESP_OK;
        return {shown, shown ? "restored" : "restore-failed"};
    }
    if (s_screen == StorageNotice) return {true, "restored"};
    const DisplayBusyLight busy_light;
    auto *pixels = const_cast<uint8_t *>(epd_fb_front());
    draw_storage_notice(pixels, board_sd_mounted());
    epd_fb_draw_rows(pixels);
    mark_screen(Refreshing);
    if (!present_back("SD 提示")) return {false, "restore-failed"};
    mark_screen(StorageNotice);
    return {true, "restored"};
}

/** @brief 关机后先等电压稳定，沿用已有的 3700 mV 解锁阈值。普通断电续播不额外送屏。 */
bool recovery_power_ready()
{
    board_power_sample_t sample = {};
    if (sample_power_sync(true) != ESP_OK || !deviceStatusPower(&sample)) return false;
    if (sample.charge == BOARD_CHARGE_FULL) return true;
    if (sample.charge == BOARD_CHARGE_CHARGING) return sample.millivolts >= kShutdownUnlockMv;
    return sample.millivolts > power::kShutdownMv && power::current() != power::Level::shutdown;
}

/** @brief 三路启动回调并发到达，只有最后完成的一方可以开放 OTA 确认。 */
void report_startup_success(lumenfolio::StartupCheck::Part part)
{
    static lumenfolio::StartupCheck check;
    if (check.report(part)) otaServiceReady();
}

/** @brief 与正常刷屏共用存储锁，避免维修上传和首次 PSRAM 自检同时进行。 */
bool init_display()
{
    std::unique_lock lock(s_storage_mutex);
    while (ota_writing()) {
        lock.unlock();
        vTaskDelay(pdMS_TO_TICKS(200));
        lock.lock();
    }
    // 3V3_EXT 在这里才打开做开机自检；完成帧缓冲分配后即断电，后续每次刷屏按需上电、刷完即关。
    if (!ensure_panel_powered()) {
        s_display_state = display_state::dead;
        s_last_result = "epd-init-failed";
        led_event_post(LED_EV_ANOMALY, 0);
        return false;
    }
    ESP_LOGI(kTag, "PSRAM 空闲 %u B", (unsigned)heap_caps_get_free_size(MALLOC_CAP_SPIRAM));

    if (epd_fb_init() != ESP_OK) {
        mark_screen(Refreshing);
        if (epdDisplayColorBar() == DONE) {
            mark_screen(Diagnostic);
            ESP_LOGW(kTag, "PSRAM 不可用，降级为六色条纹");
            led_event_post(LED_EV_DONE, 0);
        } else {
            ESP_LOGE(kTag, "六色条纹刷新失败");
            led_event_post(LED_EV_ANOMALY, 0);
        }
        s_display_state = display_state::dead;
        s_last_result = "no-fb";
        power_down_panel();
        return false;
    }

    power_down_panel();
    s_idle_since_us = esp_timer_get_time();
    s_display_state = display_state::idle;
    return true;
}

/** @brief 只在有未完成刷新或关机画面时补刷；普通开机保留双稳态画面。 */
void display_task(void *)
{
    if (!init_display()) {
        vTaskDelete(nullptr);  // init_display 已释放存储锁，自删任务不会执行栈析构。
        return;
    }
    report_startup_success(lumenfolio::StartupCheck::Part::display);
    if (!s_boot_reset_pending.load() && !factory_reset_screen_pending()) app_frame_precache_thumbs();

    // 按键队列可能为 NULL（按键初始化失败），照样要能刷屏，所以先取出来判空。
    QueueHandle_t keys = board_keys_queue();
    bool restoring = false;
    int retries = 0;
    int64_t retry_at = 0;

    for (;;) {
        std::unique_lock<std::mutex> storage_lock(s_storage_mutex, std::defer_lock);
        // 最早轮播、换日或维护截止时重查。已到期但业务忙时按 1 秒重试。
        if (s_restore_requested.exchange(false)) {
            restoring = true;
            retries = 0;
            retry_at = esp_timer_get_time() + 1500000;
        }
        if (restoring) {
            const int64_t remaining = retry_at - esp_timer_get_time();
            if (remaining > 0) {
                xSemaphoreTake(s_display_signal, pdMS_TO_TICKS(remaining / 1000 + portTICK_PERIOD_MS));
            }
            if (s_going_to_sleep) {
                vTaskSuspend(nullptr);
                continue;
            }
            if (esp_timer_get_time() < retry_at) continue;
            retry_at = esp_timer_get_time() + 5000000;
            // 已经排队的选图、上传和天气请求优先，否则等待上传完成会与显示队列互锁。
            const bool queued = s_cmds && uxQueueMessagesWaiting(s_cmds) > 0;
            if (!queued && !quiet_for_power()) continue;
            if (!recovery_power_ready()) {
                if (!queued) continue;
                // 排队时若供电已不足，下面的请求必须结束并释放上传占用。
                display_request rejected = {};
                while (xQueueReceive(s_cmds, &rejected, 0) == pdTRUE) {
                    update_transfer(rejected.transfer_id, transfer_stage::failed, "电量恢复中，请稍后重试");
                    if (rejected.cmd == display_cmd::weather ||
                        (rejected.cmd == display_cmd::pick_sd &&
                         lumenfolio::storage::same_name(rejected.sd_name, kWeatherFile))) {
                        weather_finish("电量恢复中");
                    }
                }
                continue;
            }
            if (!queued) {
                if (app_factory_reset_in_progress()) {
                    vTaskDelay(pdMS_TO_TICKS(50));
                    continue;
                }
                storage_lock.lock();
                if (app_factory_reset_in_progress() || ota_writing()) {
                    storage_lock.unlock();
                    vTaskDelay(pdMS_TO_TICKS(50));
                    continue;
                }
                s_display_state = display_state::busy;
                const restore_outcome restored = restore_display();
                s_last_result = restored.status;
                s_display_state = display_state::idle;
                app_status_changed();
                restoring = !restored.complete && ++retries < 3;
                retry_at = esp_timer_get_time() + 10000000;
                if (restoring) continue;
            }
        } else {
            xSemaphoreTake(s_display_signal, pdMS_TO_TICKS(playlist_sleep_seconds() * 1000));
            if (s_restore_requested.load()) continue;
        }
        if (!storage_lock.owns_lock()) {
            if (app_factory_reset_in_progress()) {
                vTaskDelay(pdMS_TO_TICKS(50));
                continue;
            }
            storage_lock.lock();
            if (app_factory_reset_in_progress()) {
                storage_lock.unlock();
                vTaskDelay(pdMS_TO_TICKS(50));
                continue;
            }
        }
        // 不在写 Flash 或即将重启时启动面板。失败退出 OTA 后继续处理排队的请求。
        if (ota_writing()) {
            storage_lock.unlock();
            vTaskDelay(pdMS_TO_TICKS(200));
            app_wake_display();
            continue;
        }
        // 刷新期间翻页键被锁定；HTTP/串口命令在这里合并成一个净步数，只刷一次。
        int step = 0;
        bool woke = false;

        board_key_event_t key = {};
        while (keys != nullptr && xQueueReceive(keys, &key, 0) == pdTRUE) {
            woke = true;
            s_interactive_wake.store(true);
            if (key.key == BOARD_KEY_PREV) {
                --step;
            } else if (key.key == BOARD_KEY_NEXT) {
                ++step;
            }
        }

        display_request request = {};
        display_request picked = {};
        if (s_cmds == nullptr) {
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }
        // 取走最后一条命令后队列暂时为空，状态查询仍应看到任务正在准备画面。
        if (woke || uxQueueMessagesWaiting(s_cmds)) s_display_activating.store(true);
        while (xQueueReceive(s_cmds, &request, pdMS_TO_TICKS(woke ? 20 : 0)) == pdTRUE) {
            if (!woke) s_display_activating.store(true);
            woke = true;
            if (request.cmd != display_cmd::refresh || !s_wake.timer) {
                s_interactive_wake.store(true);
            }
            if (request.cmd == display_cmd::next) {
                ++step;
            } else if (request.cmd == display_cmd::prev) {
                --step;
            } else if (request.cmd != display_cmd::refresh) {
                if (request.preserves_upload(picked)) continue;
                if (picked.cmd == display_cmd::pick_sd &&
                    lumenfolio::storage::same_name(picked.sd_name, kWeatherFile) &&
                    request.cmd != display_cmd::weather &&
                    !lumenfolio::storage::same_name(request.sd_name, kWeatherFile)) {
                    weather_finish("已切换到其他画面");
                }
                update_transfer(picked.transfer_id, transfer_stage::failed, "显示请求被后续命令替代");
                picked = request;
                if (picked.cmd == display_cmd::weather) {
                    picked.cmd = display_cmd::pick_sd;
                    strlcpy(picked.sd_name, kWeatherFile, sizeof(picked.sd_name));
                }
            }
        }

        // 先取本轮最后一次点选，再查是否已经完成。刷 A 时先点 B 再点 A 也应停在 A。
        if (s_completed_display.covers(picked, app_gallery_version())) {
            ESP_LOGI(kTag, "同一画面已在本轮刷新完成，合并点选");
            s_display_activating.store(false);
            app_status_changed();
            app_wake_guard();
            continue;
        }

        // 同一轮最多翻一张。按键抖动、唤醒补投和命令叠加都不能一次跨多张。
        if (step > 1) {
            step = 1;
        } else if (step < -1) {
            step = -1;
        }

        // 设置变更和维护超时也会叫醒显示任务，仅在确实准备刷屏时复核电量。
        if (!woke) {
            if (!playlist_due() || s_frame_transfer_count.load() > 0 || weather_busy()) continue;
            otaStatus_t ota = {};
            otaUpdateGetStatus(&ota);
            if (ota_phase_busy(ota.phase)) continue;
        }
        if (!external_power()) (void)sample_power_sync();
        // 手动指令和上传优先，只有空闲的显示任务可以启动自动刷新。
        bool automatic = false;
        if (power::current() == power::Level::shutdown || s_going_to_sleep ||
            (s_low_confirm_pending.load() && !external_power())) {
            if (!woke && !s_going_to_sleep && power::current() != power::Level::shutdown) {
                s_display_activating.store(false);
                continue;
            }
            const char *reason = power::current() == power::Level::shutdown ? "低电关机" : "低电复测中";
            update_transfer(picked.transfer_id, transfer_stage::failed, reason);
            if (picked.cmd == display_cmd::pick_sd &&
                lumenfolio::storage::same_name(picked.sd_name, kWeatherFile)) {
                weather_finish(reason);
            }
            if (woke && !s_going_to_sleep) {
                led_event_post(LED_EV_TIMEOUT, 0);
            }
            s_display_activating.store(false);
            app_wake_guard();
            continue;
        }
        if (!woke) {
            // 采样期间可能已有按键、点选或上传到达，此时尚未消费定时插播。
            if (board_keys_has_pending() || uxQueueMessagesWaiting(s_cmds) ||
                s_frame_transfer_count.load() || weather_busy()) continue;
            s_display_state = display_state::busy;
            if (!playlist_next(picked.sd_name, sizeof(picked.sd_name))) {
                s_display_state = display_state::idle;
                continue;
            }
            picked.cmd = display_cmd::pick_sd;
            automatic = true;
        }
        s_idle_since_us = esp_timer_get_time();

        s_display_state = display_state::busy;
        s_display_activating.store(false);
        const DisplayKeyLock key_lock;
        // 取键与锁键之间的重刷短按由本轮满足，不再回投。长按配对由按键任务独立处理。
        while (keys && xQueueReceive(keys, &key, 0) == pdTRUE) {
            s_interactive_wake.store(true);
        }

        if (picked.cmd != display_cmd::refresh) {
            const bool is_weather =
                lumenfolio::storage::same_name(picked.sd_name, kWeatherFile);
            const esp_err_t err = show_picked_frame(picked, &storage_lock, !automatic);
            if (automatic && s_wake.timer && !s_interactive_wake.load() &&
                (!s_cmds || uxQueueMessagesWaiting(s_cmds) == 0) &&
                s_frame_transfer_count.load() == 0) {
                s_idle_since_us = esp_timer_get_time() - int64_t(kTimerAutoSleepMs) * 1000;
            }
            if (err == ESP_OK) {
                s_last_result = is_weather ? "weather-ok" : "ok";
            } else {
                update_transfer(picked.transfer_id, transfer_stage::failed, "无法读取画面或送达面板");
                s_last_result = is_weather ? "weather-failed" : "load-failed";
                if (!is_weather) led_event_post(LED_EV_ANOMALY, 0);
            }
        } else if (playlist_step(s_frame_index, step, picked.sd_name, sizeof(picked.sd_name)) > 0) {
            const bool shown = show_sd_file(picked.sd_name, 0) == ESP_OK;
            s_last_result = shown ? "ok" : "load-failed";
            if (!shown) {
                ESP_LOGE(kTag, "%s 载入或上屏失败", picked.sd_name);
                led_event_post(LED_EV_ANOMALY, 0);
            }
        } else {
            s_last_result = "no-image";
            led_event_post(LED_EV_NO_IMAGE, 0);
        }
        if (s_screen == Normal) restoring = false;
        s_display_state = display_state::idle;
        app_status_changed();
    }
}

}  // namespace

lumenfolio::power::Level lumenfolio::power::current()
{
    return s_level.load();
}

static esp_err_t post_display(display_cmd cmd, const char *sd_name, uint32_t transfer_id)
{
    s_display_submit_count.fetch_add(1);
    const auto state = s_display_state.load();
    if (s_going_to_sleep || app_factory_reset_in_progress() || app_storage_maintenance_active() ||
        power::current() == power::Level::shutdown ||
        s_cmds == nullptr || state == display_state::dead ||
        (transfer_id != 0 && state == display_state::starting)) {
        s_display_submit_count.fetch_sub(1);
        return ESP_ERR_INVALID_STATE;
    }
    display_request request = {cmd, {}, transfer_id, esp_timer_get_time()};
    if (cmd == display_cmd::pick_sd) {
        if (sd_name == nullptr || strlen(sd_name) >= sizeof(request.sd_name)) {
            s_display_submit_count.fetch_sub(1);
            return ESP_ERR_INVALID_ARG;
        }
        request.bound_to_card = true;
        request.generation = app_storage_generation();
        strcpy(request.sd_name, sd_name);
    }
    if (xQueueSend(s_cmds, &request, 0) != pdTRUE) {
        s_display_submit_count.fetch_sub(1);
        return ESP_ERR_NO_MEM;
    }
    if (cmd != display_cmd::refresh || !s_wake.timer) {
        s_interactive_wake.store(true);
    }
    s_display_submit_count.fetch_sub(1);
    app_wake_display();
    return ESP_OK;
}

esp_err_t app_post_display(display_cmd cmd, const char *sd_name)
{
    return post_display(cmd, sd_name, 0);
}

uint32_t app_post_transfer_display(display_cmd cmd, const char *sd_name)
{
    uint32_t id;
    {
        std::lock_guard lock(s_transfer_mutex);
        // 记录容量大于队列和显示任务当前取出的项目，至少有一条可用记录。
        transfer_status *oldest = nullptr;
        for (auto &record : s_transfers) {
            if ((record.id == 0 || !transfer_active(record.stage)) &&
                (oldest == nullptr || record.id < oldest->id)) {
                oldest = &record;
            }
        }
        id = ++s_last_transfer_id;
        if (id == 0) id = ++s_last_transfer_id;
        *oldest = {id, transfer_stage::queued, "已保存，等待发送到面板"};
    }
    if (post_display(cmd, sd_name, id) != ESP_OK) {
        update_transfer(id, transfer_stage::failed, "显示任务不可用或队列已满");
    }
    return id;
}

bool app_display_transfer_status(uint32_t id, const char *&stage, const char *&message)
{
    constexpr const char *names[] = {"queued", "spi", "done", "failed"};
    std::lock_guard lock(s_transfer_mutex);
    for (const auto &record : s_transfers) {
        if (id != 0 && record.id == id) {
            stage = names[static_cast<size_t>(record.stage)];
            message = record.message;
            return true;
        }
    }
    return false;
}

bool app_storage_transfer_pending()
{
    std::lock_guard lock(s_transfer_mutex);
    for (const auto &record : s_transfers) {
        if (record.id != 0 && transfer_active(record.stage)) return true;
    }
    return false;
}

bool app_display_busy(void)
{
    const auto state = s_display_state.load();
    return state == display_state::starting || state == display_state::busy ||
           s_display_activating.load() ||
           s_display_submit_count.load() > 0 || app_storage_transfer_pending() ||
           (s_cmds != nullptr && uxQueueMessagesWaiting(s_cmds) > 0);
}

namespace {

bool low_power_screen(int value)
{
    return value == Shutdown || value == ShuttingDown;
}

bool preserve_power_screen_state()
{
    const int persisted = power_nvs_read("shut_scr", static_cast<int32_t>(s_screen));
    return low_power_screen(static_cast<int>(s_screen)) ||
           low_power_screen(s_visible_screen.load()) ||
           low_power_screen(persisted) || s_shutdown_latched;
}

bool factory_reset_screen_power_safe()
{
    return factory_reset_screen_allowed(
        power::current() == power::Level::normal,
        preserve_power_screen_state(),
        s_going_to_sleep.load());
}

void clear_user_restore_state(bool preserve_power_screen)
{
    playlist_reset_restore_state();
    std::lock_guard frame_lock(s_frame_mutex);
    s_last_frame = {};
    s_frame_index = 0;
    s_restore_requested.store(false);
    if (!preserve_power_screen) {
        s_screen = Normal;
        s_visible_screen.store(Normal);
    }
}

bool storage_idle_locked()
{
    const auto display = s_display_state.load();
    otaStatus_t ota = {};
    otaUpdateGetStatus(&ota);
    return !s_factory_reset_active.load() && !s_boot_reset_pending.load() &&
           !s_going_to_sleep.load() && !s_shutdown_latched &&
           power::current() != power::Level::shutdown &&
           display != display_state::starting && display != display_state::busy &&
           !ota_phase_busy(ota.phase) && !otaServicePendingVerification() &&
           !weather_busy() && !app_frame_worker_busy() &&
           s_frame_transfer_count.load() == 0 && s_display_submit_count.load() == 0 &&
           !app_storage_transfer_pending() &&
           (s_cmds == nullptr || uxQueueMessagesWaiting(s_cmds) == 0);
}

}  // namespace

bool app_storage_maintenance_begin()
{
    if (!s_storage_mutex.try_lock()) return false;
    if (s_storage_maintenance_active.load() || s_factory_reset_active.load() ||
        s_boot_reset_pending.load()) {
        s_storage_mutex.unlock();
        return false;
    }
    s_storage_maintenance_active.store(true);
    if (!storage_idle_locked()) {
        s_storage_maintenance_active.store(false);
        s_storage_mutex.unlock();
        return false;
    }
    s_interactive_wake.store(true);
    s_idle_since_us = esp_timer_get_time();
    app_wake_guard();
    return true;
}

void app_storage_maintenance_end()
{
    s_storage_maintenance_active.store(false);
    s_storage_mutex.unlock();
    s_idle_since_us = esp_timer_get_time();
    app_wake_guard();
}

bool app_storage_maintenance_active()
{
    return s_storage_maintenance_active.load() || s_boot_reset_pending.load();
}

bool app_frame_precache_allowed()
{
    if (app_storage_maintenance_active() || app_storage_transfer_pending()) return false;
    if (weather_busy() || usb_disk_busy()) return false;
    otaStatus_t ota = {};
    otaUpdateGetStatus(&ota);
    if (ota_phase_busy(ota.phase) || otaServicePendingVerification()) return false;
    const auto display = s_display_state.load();
    if (display == display_state::starting || display == display_state::busy) return false;
    if (s_factory_reset_active.load() || s_boot_reset_pending.load() ||
        s_going_to_sleep.load() || s_shutdown_latched) return false;
    return true;
}

void app_wake_storage()
{
    if (s_hotplug_task != nullptr) xTaskNotifyGive(s_hotplug_task);
}

uint32_t app_storage_generation()
{
    return s_storage_generation.load();
}

bool app_serial_console_suspend()
{
    if (s_serial_task == nullptr) {
        if (usb_serial_jtag_is_driver_installed()) {
            const esp_err_t err = usb_serial_jtag_driver_uninstall();
            if (err != ESP_OK) {
                ESP_LOGW(kTag, "USB 串口驱动卸载失败：%s", esp_err_to_name(err));
                return false;
            }
        }
        return true;
    }
    if (s_serial_console_stopped != nullptr) {
        while (xSemaphoreTake(s_serial_console_stopped, 0) == pdTRUE) {}
    }
    s_serial_console_stop_requested.store(true);
    xTaskNotifyGive(s_serial_task);
    if (s_serial_console_stopped == nullptr ||
        xSemaphoreTake(s_serial_console_stopped, pdMS_TO_TICKS(1500)) != pdTRUE) {
        s_serial_console_stop_requested.store(false);
        xTaskNotifyGive(s_serial_task);
        return false;
    }
    if (usb_serial_jtag_is_driver_installed()) {
        const esp_err_t err = usb_serial_jtag_driver_uninstall();
        if (err != ESP_OK) {
            s_serial_console_stop_requested.store(false);
            xTaskNotifyGive(s_serial_task);
            ESP_LOGW(kTag, "USB 串口驱动卸载失败：%s", esp_err_to_name(err));
            return false;
        }
    }
    return true;
}

void app_serial_console_resume()
{
    if (!usb_serial_jtag_is_driver_installed()) {
        usb_serial_jtag_driver_config_t config = {};
        config.tx_buffer_size = 256;
        config.rx_buffer_size = 256;
        const esp_err_t err = usb_serial_jtag_driver_install(&config);
        if (err != ESP_OK) {
            if (!s_serial_console_resume_pending.exchange(true)) {
                ESP_LOGW(kTag, "USB 串口驱动恢复失败：%s", esp_err_to_name(err));
            }
            return;
        }
    }
    s_serial_console_resume_pending.store(false);
    s_serial_console_stop_requested.store(false);
    if (s_serial_task != nullptr) xTaskNotifyGive(s_serial_task);
}

namespace {

bool same_card_id(const board_sd_card_id &left, const board_sd_card_id &right)
{
    return memcmp(&left, &right, sizeof(left)) == 0;
}

bool has_valid_card_id(const board_sd_card_id &card)
{
    const board_sd_card_id empty = {};
    return memcmp(&card, &empty, sizeof(card)) != 0;
}

// 两条重挂路径在同一存储锁下共享上次成功挂载的卡身份。
board_sd_card_id mounted_card = {};
bool has_mounted_card = false;

/** @brief 在释放存储所有权之前恢复播放列表和图库代次。调用方持有 s_storage_mutex。 */
bool finish_remount(const board_sd_card_id &card)
{
    device_name_on_usb_disk_exit();
    const bool same_card = has_mounted_card && same_card_id(card, mounted_card);
    const esp_err_t recovered = playlist_recover_rename();
    const esp_err_t reloaded = recovered == ESP_OK ? playlist_reload_after_remount(same_card) : recovered;
    if (reloaded != ESP_OK) {
        // 当前持有存储锁，直接冻结后续写入，重启后沿用启动恢复路径。
        s_boot_reset_pending.store(true);
        ESP_LOGE(kTag, "SD 重挂恢复失败，冻结写入，请重启：%s", esp_err_to_name(reloaded));
        (void)led_event_post(LED_EV_ANOMALY, 0);
        return false;
    }
    if (!same_card) {
        std::lock_guard frame_lock(s_frame_mutex);
        s_last_frame = {};
        s_frame_index = 0;
    }
    const esp_err_t name_sync = device_name_sync_with_card(card);
    if (name_sync != ESP_OK) {
        ESP_LOGW(kTag, "设备名称与卷标同步未完成：%s", esp_err_to_name(name_sync));
    }
    if (s_visible_screen.load() == StorageNotice && playlist_frame_count() > 0) {
        s_restore_requested.store(true);
    }
    mounted_card = card;
    has_mounted_card = true;
    s_storage_generation.fetch_add(1);
    app_gallery_changed();
    app_frame_precache_thumbs();
    s_idle_since_us = esp_timer_get_time();
    app_wake_guard();
    app_wake_display();
    (void)led_event_post(LED_EV_DONE, 0);
    ESP_LOGI(kTag, "SD 卡自动重挂完成（%s）", same_card ? "同一张卡" : "检测到换卡");
    return true;
}

}  // namespace

bool app_restore_usb_storage()
{
    board_sd_card_id card = {};
    if (board_sd_mount() != ESP_OK || board_sd_card_identity(card) != ESP_OK) {
        app_wake_storage();
        return false;
    }
    return finish_remount(card);
}

namespace {

void storage_hotplug_task(void *)
{
    uint32_t now_ms = static_cast<uint32_t>(esp_timer_get_time() / 1000);
    s_sd_removed_edge.store(false, std::memory_order_relaxed);
    board_sd_hotplug_init(now_ms);
    {
        std::lock_guard lock(s_storage_mutex);
        has_mounted_card = board_sd_card_identity(mounted_card) == ESP_OK;
    }
    s_hotplug_task = xTaskGetCurrentTaskHandle();
    const esp_err_t irq = install_sd_card_edge_watch(s_hotplug_task);
    if (irq != ESP_OK) {
        ESP_LOGW(kTag, "SD 卡检测中断不可用，回退 50 ms 轮询：%s", esp_err_to_name(irq));
    }

    TickType_t wait = 0;
    for (;;) {
        (void)ulTaskNotifyTake(pdTRUE, wait);
        now_ms = static_cast<uint32_t>(esp_timer_get_time() / 1000);
        if (s_sd_removed_edge.exchange(false, std::memory_order_relaxed)) {
            board_sd_hotplug_mark_removed(now_ms);
        }
        std::unique_lock<std::mutex> storage_lock(s_storage_mutex, std::defer_lock);
        bool allow_storage = false;
        if (!s_going_to_sleep.load() && storage_lock.try_lock()) {
            allow_storage = !s_going_to_sleep.load() && !s_storage_maintenance_active.load() &&
                            !s_factory_reset_active.load() && !s_boot_reset_pending.load() &&
                            s_display_state.load() == display_state::idle &&
                            s_frame_transfer_count.load() == 0 && !weather_busy() &&
                            !app_frame_worker_busy() && !app_storage_transfer_pending();
        }

        const board_sd_hotplug_result result = board_sd_hotplug_tick(now_ms, allow_storage);
        const uint32_t delay_ms = irq == ESP_OK ? board_sd_hotplug_wait_ms(now_ms) : 50;
        const bool maintenance_busy = !allow_storage &&
                                      (s_storage_maintenance_active.load() || s_factory_reset_active.load());
        // 稳态（30 s 保底）阻塞等待边沿中断或守护任务电平不一致唤醒；维护/磁盘锁忙期间放宽退避，避免每 50 ms 抢锁。
        wait = (irq == ESP_OK && delay_ms == 30000)
                   ? portMAX_DELAY
                   : pdMS_TO_TICKS((maintenance_busy ? std::max<uint32_t>(delay_ms, 1000) : delay_ms) +
                                   portTICK_PERIOD_MS - 1);
        if (result.event == board_sd_hotplug_event::removed) {
            device_name_on_usb_disk_enter();
            if (has_valid_card_id(result.card)) {
                mounted_card = result.card;
                has_mounted_card = true;
            }
            app_gallery_changed();
            ESP_LOGW(kTag, "SD 卡已意外拔出：%s", esp_err_to_name(result.error));
            (void)led_event_post(LED_EV_ANOMALY, 0);
        } else if (result.event == board_sd_hotplug_event::mounted) {
            (void)finish_remount(result.card);
        } else if (result.event == board_sd_hotplug_event::mount_failed) {
            ESP_LOGW(kTag, "SD 卡重挂失败：%s", esp_err_to_name(result.error));
        }
        if (storage_lock.owns_lock()) storage_lock.unlock();
    }
}

}  // namespace

esp_err_t app_rename_frame_reference(const char *old_name, const char *new_name, bool &changed)
{
    changed = false;
    if (old_name == nullptr || new_name == nullptr ||
        strlen(old_name) >= BOARD_SD_FRAME_NAME_BYTES ||
        strlen(new_name) >= BOARD_SD_FRAME_NAME_BYTES) {
        return ESP_ERR_INVALID_ARG;
    }
    if (strcmp(old_name, new_name) == 0) return ESP_OK;
    if (!s_nvs_ready) return ESP_OK;
    std::lock_guard lock(s_frame_mutex);
    const esp_err_t err = lumenfolio::storage::rename_power_frame_reference(old_name, new_name, changed);
    if (err != ESP_OK) return err;
    if (s_last_frame.card == board_sd_serial() &&
        lumenfolio::storage::same_name(s_last_frame.name, old_name)) {
        memset(s_last_frame.name, 0, sizeof(s_last_frame.name));
        strlcpy(s_last_frame.name, new_name, sizeof(s_last_frame.name));
    }
    return ESP_OK;
}

esp_err_t app_clear_frame_reference(const char *name, bool &changed)
{
    changed = false;
    if (name == nullptr || strlen(name) >= BOARD_SD_FRAME_NAME_BYTES) {
        return ESP_ERR_INVALID_ARG;
    }
    if (!s_nvs_ready) return ESP_OK;
    std::lock_guard lock(s_frame_mutex);
    const esp_err_t err = lumenfolio::storage::clear_power_frame_reference(name, changed);
    if (err != ESP_OK) return err;
    if (s_last_frame.card == board_sd_serial() &&
        lumenfolio::storage::same_name(s_last_frame.name, name)) {
        memset(s_last_frame.name, 0, sizeof(s_last_frame.name));
    }
    return ESP_OK;
}

bool app_factory_reset_begin(bool &preserve_power_screen)
{
    preserve_power_screen = false;
    {
        std::unique_lock<std::mutex> lock(s_storage_mutex, std::try_to_lock);
        if (!lock.owns_lock() || s_storage_maintenance_active.load() ||
            s_factory_reset_active.load() || s_boot_reset_pending.load() ||
            usb_disk_busy()) {
            return false;
        }
        s_storage_maintenance_active.store(true);
        if (!storage_idle_locked()) {
            s_storage_maintenance_active.store(false);
            return false;
        }
        s_factory_reset_active.store(true);
        preserve_power_screen = preserve_power_screen_state();
        s_factory_reset_wifi_active = board_wifi_active();
    }
    board_wifi_stop();
    s_interactive_wake.store(true);
    s_idle_since_us = esp_timer_get_time();
    app_wake_guard();
    return true;
}

void app_factory_reset_cancel()
{
    std::lock_guard lock(s_storage_mutex);
    s_factory_reset_active.store(false);
    if (s_factory_reset_wifi_active) (void)board_wifi_start_sta();
    s_storage_maintenance_active.store(false);
    s_factory_reset_wifi_active = false;
    s_idle_since_us = esp_timer_get_time();
    app_wake_guard();
}

void app_factory_reset_commit(bool preserve_power_screen)
{
    std::lock_guard lock(s_storage_mutex);
    clear_user_restore_state(preserve_power_screen);
    s_factory_reset_wifi_active = false;
}

bool app_factory_reset_in_progress()
{
    return s_factory_reset_active.load() || s_boot_reset_pending.load();
}

void app_factory_reset_hold_boot_pending(bool preserve_power_screen)
{
    app_storage_hold_boot_pending(preserve_power_screen);
}

void app_storage_hold_boot_pending(bool preserve_power_screen)
{
    std::lock_guard lock(s_storage_mutex);
    clear_user_restore_state(preserve_power_screen);
    s_boot_reset_pending.store(true);
}

void app_factory_reset_clear_boot_restore_state(bool preserve_power_screen)
{
    clear_user_restore_state(preserve_power_screen);
}

void app_request_sleep()
{
    s_sleep_requested = true;
}

void app_hold_awake()
{
    s_sleep_hold = true;
    app_wake_guard();
}

void app_wake_display()
{
    board_keys_clear_aux_wake_timeout();
    if (s_display_signal) xSemaphoreGive(s_display_signal);
}

void app_ble_synced()
{
    report_startup_success(lumenfolio::StartupCheck::Part::bluetooth);
}

void app_wake_guard()
{
    if (s_guard_task != nullptr) {
        xTaskNotifyGive(s_guard_task);
    }
}

void app_reschedule_power()
{
    if (s_power_task && !s_going_to_sleep) xTaskNotify(s_power_task, kPowerNotifySchedule, eSetBits);
}

void app_sample_power_now()
{
    if (s_power_task != nullptr && !s_going_to_sleep.load()) {
        xTaskNotify(s_power_task, kPowerNotifyNow, eSetBits);
    }
}

bool app_external_power()
{
    return external_power();
}

uint8_t app_battery_percent()
{
    board_power_sample_t sample = {};
    if (deviceStatusPower(&sample) && !sample.percent_unknown) return sample.percent;
    return 50;
}

void app_weather_network_done()
{
    otaStatus_t ota = {};
    otaUpdateGetStatus(&ota);
    if (!external_power() && !ota_phase_busy(ota.phase) && s_frame_transfer_count.load() == 0) {
        board_wifi_release_weather();
    }
}

void app_frame_transfer_begin()
{
    s_interactive_wake.store(true);
    s_frame_transfer_count.fetch_add(1);
    app_wake_guard();
}

void app_frame_transfer_end()
{
    s_idle_since_us = esp_timer_get_time();
    board_wifi_touch();
    s_frame_transfer_count.fetch_sub(1);
    app_wake_guard();
}

void app_status_changed()
{
    board_ble_status_changed();
}

void app_gallery_changed()
{
    ++s_gallery_version;
    app_status_changed();
}

uint32_t app_gallery_version()
{
    return s_gallery_version.load();
}

void app_usb_written()
{
    const uint32_t version = ++s_usb_revision;
    power_nvs_write("usb_rev", static_cast<int32_t>(version));
}

uint32_t app_usb_revision()
{
    return s_usb_revision.load();
}

int app_append_status(char *buf, size_t size, int used)
{
    char shown[BOARD_SD_FRAME_NAME_BYTES]{};
    char next[BOARD_SD_FRAME_NAME_BYTES]{};
    const int remaining = playlist_snapshot(shown, next, sizeof(shown));
    const bool mounted = board_sd_mounted() && !usb_disk_media_ready();
    cJSON *live = cJSON_CreateObject();
    if (!live) return used;
    cJSON_AddNumberToObject(live, "gallery_version", s_gallery_version.load());
    cJSON_AddNumberToObject(live, "usb_revision", app_usb_revision());
    cJSON_AddNumberToObject(live, "card_id", mounted ? board_sd_serial() : 0);
    cJSON_AddBoolToObject(live, "mounted", mounted);
    cJSON_AddStringToObject(live, "display_state", display_state_name());
    cJSON_AddStringToObject(live, "display_result", s_last_result.load());
    const auto level = power::current();
    cJSON_AddStringToObject(live, "power_mode", level == power::Level::normal ? "normal" :
                            level == power::Level::protect ? "protect" : "shutdown");
    cJSON_AddBoolToObject(live, "weather_busy", weather_busy());
    cJSON_AddBoolToObject(live, "ble_ping", true);
    cJSON_AddNumberToObject(live, "battery_capacity_mah", power::kCapacityMah);
    cJSON_AddNumberToObject(live, "standby_mode", power::effective_mode(board_wifi_standby_mode(), level));
    cJSON_AddNumberToObject(live, "uptime_s", esp_timer_get_time() / 1000000);
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
    if (s_measure_sleep) {
        cJSON_AddNumberToObject(live, "light_sleep_s", s_light_sleep_s.load());
        cJSON_AddNumberToObject(live, "sleep_cyc", s_light_sleep_cycles.load());
        cJSON_AddNumberToObject(live, "sleep_short", s_light_sleep_short.load());
        cJSON_AddNumberToObject(live, "sleep_short_ms", s_light_sleep_short_ms.load());
        cJSON_AddNumberToObject(live, "panel_s", panel_power_seconds());
        cJSON *wakes = cJSON_AddArrayToObject(live, "slp_w");
        if (wakes) {
            cJSON_AddItemToArray(wakes, cJSON_CreateNumber(s_sleep_wake_timer.load()));
            cJSON_AddItemToArray(wakes, cJSON_CreateNumber(s_sleep_wake_gpio.load()));
            cJSON_AddItemToArray(wakes, cJSON_CreateNumber(s_sleep_wake_other.load()));
        }
        cJSON *bins = cJSON_AddArrayToObject(live, "slp_b");
        if (bins) {
            for (const auto &bin : s_sleep_bins) {
                cJSON_AddItemToArray(bins, cJSON_CreateNumber(bin.load()));
            }
        }
    }
#endif
    cJSON_AddNumberToObject(live, "keys_irq", board_keys_irq_ready() ? 1 : 0);
    cJSON_AddNumberToObject(live, "sd_irq", s_hotplug_irq_installed.load() ? 1 : 0);
    cJSON_AddNumberToObject(live, "rtc", widget_day() ? time(nullptr) : 0);
    cJSON_AddNumberToObject(live, "reset_reason", esp_reset_reason());
    cJSON_AddNumberToObject(live, "factory_reset_epoch", factory_reset_epoch());
    cJSON_AddNumberToObject(live, "remaining", remaining);
    cJSON_AddStringToObject(live, "current_frame", shown);
    {
        std::lock_guard lock(s_frame_mutex);
        const int elapsed = s_refresh_start_us ? (esp_timer_get_time() - s_refresh_start_us) / 1000000 : 0;
        cJSON_AddNumberToObject(live, "refresh_left", s_refresh_start_us ? std::max(0, s_refresh_seconds - elapsed) : -1);
        cJSON_AddStringToObject(live, "pending_frame", s_pending_name);
    }
    cJSON_AddStringToObject(live, "next_frame", next);
    // 超长转义文件名优先保留当前画面及基本状态，旧客户端忽略扩展字段。
    for (const char *drop : {"next_frame", "pending_frame", "current_frame", ""}) {
        if (cJSON_PrintPreallocated(live, buf + used, size - used, false)) {
            const int bytes = strlen(buf + used);
            if (bytes > 2) {
                buf[used] = ',';
                used += bytes - 1;
            }
            break;
        }
        cJSON_DeleteItemFromObject(live, drop);
    }
    cJSON_Delete(live);
    buf[used] = 0;
    return used;
}

/** @brief 只在复制诊断时读取历史，避免放大蓝牙周期状态包。按距今秒数从旧到新输出。 */
static esp_err_t send_battery_history(httpd_req_t *request)
{
    power::BatteryHistory history;
    power::ChargeEventLog events;
    const uint8_t raw_pins = s_last_raw_pins.load(std::memory_order_relaxed);
    {
        std::lock_guard lock(s_history_mutex);
        history = s_battery_history;
        events = s_charge_events;
    }
    const auto now = static_cast<uint32_t>(esp_rtc_get_time_us() / 1000000);
    constexpr size_t kJsonCap = 4096;
    char *json = static_cast<char *>(std::malloc(kJsonCap));
    if (!json) {
        return httpd_resp_send_err(request, HTTPD_500_INTERNAL_SERVER_ERROR, "out of memory");
    }
    size_t used = 0;
    append(json, kJsonCap, &used, "{\"capacity_mah\":%u", power::kCapacityMah);
    if (raw_pins <= 3) {
        append(json, kJsonCap, &used, ",\"charge_pins\":%u", unsigned(raw_pins));
    }
    const auto ble = board_ble_power_stats();
    append(json, kJsonCap, &used,
           ",\"ble_interval_us\":%u,\"ble_latency\":%u,\"ble_conn_s\":%u,\"ble_conn_count\":%u,\"ble_updates\":%u",
           unsigned(ble.interval) * 1250U, unsigned(ble.latency), unsigned(ble.connected_seconds),
           unsigned(ble.connections), unsigned(ble.updates));
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
    if (s_measure_sleep) {
        append(json, kJsonCap, &used,
               ",\"slp_state_s\":[%u,%u,%u],\"slp_state_cyc\":[%u,%u,%u]",
               unsigned(s_state_seconds[0].load()), unsigned(s_state_seconds[1].load()),
               unsigned(s_state_seconds[2].load()), unsigned(s_state_cycles[0].load()),
               unsigned(s_state_cycles[1].load()), unsigned(s_state_cycles[2].load()));
    }
#endif
    const auto &shutdown = history.last_shutdown;
    if (history.has_shutdown && now - shutdown.second <= 48 * 3600) {
        append(json, kJsonCap, &used, ",\"last_shutdown\":[%u,%u,%u]",
               unsigned(now - shutdown.second), unsigned(shutdown.mv), unsigned(shutdown.percent));
    }
    if (history.trend_mv) {
        append(json, kJsonCap, &used, ",\"filtered_mv\":%u", unsigned(history.trend_mv));
    }
    if (history.discharging) {
        append(json, kJsonCap, &used, ",\"baseline_mv\":%u", unsigned(history.baseline.mv));
    }
    const int ma10 = history.estimated_tenths_ma();
    if (ma10 >= 0) {
        append(json, kJsonCap, &used, ",\"estimated_ma10\":%d,\"discharge_s\":%u",
               ma10, unsigned(history.latest.second - history.baseline.second));
    }
    append(json, kJsonCap, &used, ",\"samples\":[");
    unsigned written = 0;
    for (unsigned i = 0; history.count && i <= history.count; ++i) {
        if (used + 96 >= kJsonCap) break;
        const bool last = i == history.count;
        const auto &point = last ? history.latest : history.points[(history.start + i) % history.kSlots];
        const uint32_t age = now - point.second;
        if (age > 48 * 3600 || (!last && point.second == history.latest.second)) continue;
        char percent[5] = "null";
        if (point.has_percent()) snprintf(percent, sizeof(percent), "%u", unsigned(point.percent));
        append(json, kJsonCap, &used, "%s[%u,%u,%s,%u]", written++ ? "," : "",
               unsigned(age), unsigned(point.mv), percent, unsigned(point.plugged));
    }
    append(json, kJsonCap, &used, "],\"charge_events\":[");
    unsigned ev_written = 0;
    for (unsigned i = 0; i < events.count; ++i) {
        if (used + 96 >= kJsonCap) break;
        const auto &ev = events.events[(events.start + i) % events.kSlots];
        const uint32_t age = now - ev.second;
        if (age > 48 * 3600) continue;
        char percent[5] = "null";
        if (ev.has_percent()) snprintf(percent, sizeof(percent), "%u", unsigned(ev.percent));
        append(json, kJsonCap, &used, "%s[%u,%u,%s,%u,\"%s\",%u,%u]", ev_written++ ? "," : "",
               unsigned(age), unsigned(ev.mv), percent, unsigned(ev.pins()),
               charge_state_code(ev.state()), unsigned(ev.pending()), unsigned(ev.edge()));
    }
    append(json, kJsonCap, &used, "]}");
    const esp_err_t err = http_send_json(request, nullptr, json);
    std::free(json);
    return err;
}

void app_describe(char *buf, size_t size)
{
    if (buf == nullptr || size == 0) {
        return;
    }
    size_t used = 0;
    buf[0] = '\0';

    const char *wake = "cold";
    if (s_wake.timer) {
        wake = "timer";
    } else if (s_wake.key) {
        wake = s_wake.which == BOARD_KEY_PREV ? "key2"
             : s_wake.which == BOARD_KEY_NEXT ? "key1" : "key3";
    }

    const int64_t idle_ms = (esp_timer_get_time() - s_idle_since_us) / 1000;
    const bool usb = usb_serial_jtag_is_connected() || usb_disk_active();
    const char *sleep_state = s_sleep_hold ? "hold"
                            : (s_plugged || usb) ? "off-powered"
                            : (idle_ms < static_cast<int64_t>(active_idle_timeout_ms()) ? "waiting" : "due");

    append(buf, size, &used,
           "wake=%s rst=%d causes=0x%lx display=%s last=%s frames=%d idx=%d plugged=%d usb=%d idle=%lldms sleep=%s\n",
           wake, static_cast<int>(esp_reset_reason()), static_cast<unsigned long>(esp_sleep_get_wakeup_causes()),
           display_state_name(), s_last_result.load(), playlist_frame_count(), s_frame_index,
           s_plugged ? 1 : 0, usb ? 1 : 0, static_cast<long long>(idle_ms), sleep_state);

    board_power_sample_t power = {};
    if (deviceStatusPower(&power)) {
        const auto level = lumenfolio::power::current();
        const char *name = level == lumenfolio::power::Level::normal ? "normal"
                         : level == lumenfolio::power::Level::protect ? "protect" : "shutdown";
        char percent[8] = "unknown";
        if (!power.percent_unknown) snprintf(percent, sizeof(percent), "%u%%", unsigned(power.percent));
        append(buf, size, &used, "battery=%dmV %s %s level=%s standby=%u\n", power.millivolts,
               percent, charge_name(power.charge), name,
               static_cast<unsigned>(lumenfolio::power::effective_mode(board_wifi_standby_mode(), level)));
        if (!power.percent_unknown) {
            append(buf, size, &used, "estimated_mah=%u capacity_mah=%u\n",
                   lumenfolio::power::remaining_mah(power.percent), lumenfolio::power::kCapacityMah);
        }
    }
    shtc3_sample_t env = {};
    if (deviceStatusEnv(&env)) {
        append(buf, size, &used, "env=%.1fC %.1f%%RH\n", env.temperature_c, env.humidity_percent);
    }
    char current[BOARD_SD_FRAME_NAME_BYTES] = {};
    playlist_current(current, sizeof(current));
    append(buf, size, &used, "sd=%s screen=%d current=%s\n", board_sd_mounted() ? "mounted" : "none",
           int(s_visible_screen.load()), current[0] ? current : "-");
    append(buf, size, &used, "usb_disk=%d usb_state=%s usb_error=%s storage_generation=%u\n",
           board_wifi_usb_disk_mode() ? 1 : 0, usb_disk_state_name(), usb_disk_error_name(),
           static_cast<unsigned>(s_storage_generation.load()));
    int rssi = 0, ch = 0, ps = -1;
    append(buf, size, &used, "ble_encrypted=%d ble_awake=%d\n", board_ble_encrypted(), board_ble_active());
    if (board_wifi_rf_info(&rssi, &ch, &ps)) {
        append(buf, size, &used, "wifi rssi=%ddBm ch=%d ps=%d ble=%d\n",
               rssi, ch, ps, board_ble_active() ? 1 : 0);
    }
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
    append(buf, size, &used, "auto_sleep=%d ", s_awake_lock != nullptr);
#if CONFIG_PM_LIGHT_SLEEP_CALLBACKS
    if (s_measure_sleep) {
        append(buf, size, &used, "sleep_s=%u sleep_cyc=%u short=%u/%ums panel_s=%u wake=%u/%u/%u bins=%u/%u/%u/%u/%u ",
               static_cast<unsigned>(s_light_sleep_s.load()),
               static_cast<unsigned>(s_light_sleep_cycles.load()),
               static_cast<unsigned>(s_light_sleep_short.load()),
               static_cast<unsigned>(s_light_sleep_short_ms.load()),
               static_cast<unsigned>(panel_power_seconds()),
               static_cast<unsigned>(s_sleep_wake_timer.load()),
               static_cast<unsigned>(s_sleep_wake_gpio.load()),
               static_cast<unsigned>(s_sleep_wake_other.load()),
               static_cast<unsigned>(s_sleep_bins[0].load()),
               static_cast<unsigned>(s_sleep_bins[1].load()),
               static_cast<unsigned>(s_sleep_bins[2].load()),
               static_cast<unsigned>(s_sleep_bins[3].load()),
               static_cast<unsigned>(s_sleep_bins[4].load()));
    }
#endif
#if CONFIG_PM_ESP_SLEEP_POWER_DOWN_CPU
    append(buf, size, &used, "cpu_pd=%d ", cpu_domain_pd_allowed());
#endif
#endif
    append(buf, size, &used, "keys_irq=%d sd_irq=%d\n",
           board_keys_irq_ready() ? 1 : 0, s_hotplug_irq_installed.load() ? 1 : 0);
    append(buf, size, &used, "heap=%u/%u psram=%u largest=%u psram_min=%u alloc_fail=%u last_fail=%u/%08lx/%s\n",
           static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
           static_cast<unsigned>(heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
           static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)),
           static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
           static_cast<unsigned>(heap_caps_get_minimum_free_size(MALLOC_CAP_SPIRAM)),
           s_alloc_failures.load(),
           static_cast<unsigned>(s_alloc_fail_size.load()),
           static_cast<unsigned long>(s_alloc_fail_caps.load()),
           s_alloc_fail_func.load());
}

/** @brief OTA 组件不依赖灯语模块，通过统一引用计数驱动对应通道的传输灯与共存偏好。 */
extern "C" void ota_transfer_light(bool on, bool bluetooth)
{
    const transfer_light_t channel = bluetooth ? TRANSFER_LIGHT_BLE : TRANSFER_LIGHT_WIFI;
    if (on) transfer_light_begin(channel);
    else transfer_light_end(channel);
}

namespace {

void *cjson_psram_malloc(size_t size)
{
    return heap_caps_malloc(size, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
}

void cjson_psram_free(void *ptr)
{
    heap_caps_free(ptr);
}

}  // namespace

extern "C" void app_main(void)
{
    heap_caps_register_failed_alloc_callback([](size_t bytes, uint32_t caps, const char *fn) {
        s_alloc_fail_size.store(bytes, std::memory_order_relaxed);
        s_alloc_fail_caps.store(caps, std::memory_order_relaxed);
        s_alloc_fail_func.store(fn ? fn : "?", std::memory_order_relaxed);
        s_alloc_failures.fetch_add(1, std::memory_order_relaxed);
    });
    cJSON_Hooks hooks = {cjson_psram_malloc, cjson_psram_free};
    cJSON_InitHooks(&hooks);

    // 深睡会锁住一部分脚的保持位，开机第一件事先解开，否则 LED / ADC_CTL 可能一直是死的。
    lumenfolio::board_sleep::release_holds();

    board_gpio_init();
    s_idle_since_us = esp_timer_get_time();

#ifdef LUMEN_BLE_POWER_TEST
    ble_power_test_boot();
#endif
#ifdef LUMEN_EPD_SELF_TEST
    epd_self_test_run();
#endif
#ifdef LUMEN_KEY_SELF_TEST
    key_self_test_run();
#endif

    s_wake = lumenfolio::board_sleep::wakeup();
    if (esp_reset_reason() != ESP_RST_DEEPSLEEP) {
        s_discharge = {};
        s_battery_history.reset_trend();
    }
    const bool aux_wake = s_wake.key && s_wake.which == BOARD_KEY_AUX;
    const bool aux_released = aux_wake && gpio_get_level(lumenfolio::board::kKey3);
    s_interactive_wake.store(!s_wake.timer);
    bool refresh_on_start = false;
    bool preserve_power_screen = false;
    const bool was_shutdown_latched = s_shutdown_latched;
    // 关机只轮询 TP4056。USB 驱动启动时默认已连接，不能用它解除关机锁存。
    if (s_shutdown_latched && board_power_charge() != BOARD_CHARGE_IDLE) {
        vTaskDelay(pdMS_TO_TICKS(60));
        s_shutdown_latched = board_power_charge() == BOARD_CHARGE_IDLE;
    }
    // 无线和面板尚未上电，先拦截低电冷启动、按键翻页和定时轮播；
    // 锁存后按按键唤醒时复核一次 ADC，只有电压明显恢复到高阈值才解锁，否则仍忽略回弹。
    board_power_sample_t initial = {};
    const bool check_adc = !s_shutdown_latched || s_wake.key;
    const bool sampled = check_adc && board_power_init() == ESP_OK && read_power(initial) == ESP_OK;
    if (s_shutdown_latched && sampled && initial.millivolts >= kShutdownUnlockMv) {
        s_shutdown_latched = false;
    }
    // 早期启动阶段 USB-SERIAL-JTAG 驱动尚未安装，仅以 TP4056 充电状态判断外接供电。
    bool plugged = !s_shutdown_latched && board_power_charge() != BOARD_CHARGE_IDLE;
    // 防止冷启动或插拔瞬变单次毛刺误触发关机刷屏：首次 <= 3500 mV 时等 1.5 秒二次确认。
    if (!s_shutdown_latched && sampled && !plugged && initial.millivolts <= power::kShutdownMv) {
        ESP_LOGW(kTag, "开机首次测得电压 %d mV（%u%%），等待 1.5 秒二次确认",
                 initial.millivolts, static_cast<unsigned>(initial.percent));
        vTaskDelay(pdMS_TO_TICKS(1500));
        board_power_sample_t confirm = {};
        if (read_power(confirm) == ESP_OK) {
            initial = confirm;
        } else {
            // 无有效复测时保持低负载，稍后再测，不能把首个样本算两次。
            lumenfolio::board_sleep::enter(power::kChargeCheckSeconds);
        }
        plugged = board_power_charge() != BOARD_CHARGE_IDLE;
    }
    if (sampled || s_shutdown_latched) {
        s_level.store(power::classify(initial.millivolts, initial.percent, plugged, s_shutdown_latched));
    }
    if (power::current() == power::Level::shutdown) {
        const bool first_shutdown = !s_shutdown_latched;
        s_shutdown_latched = true;
        if (first_shutdown) {
            if (sampled && initial.charge == BOARD_CHARGE_IDLE && initial.millivolts <= power::kShutdownMv) {
                record_battery(initial, true);
                s_battery_history.mark_shutdown();
            }
            // 早期低电路径不启动无线和 SD；仅存在恢复标记时按白名单清理用户配置。
            s_nvs_ready = nvs_flash_init() == ESP_OK;
            const Screen runtime_screen = s_screen;
            const auto saved = static_cast<Screen>(power_nvs_read("shut_scr", s_screen));
            preserve_power_screen = low_power_screen(runtime_screen) || low_power_screen(saved) ||
                                    s_shutdown_latched;
            if (s_nvs_ready) (void)factory_reset_resume_pending(preserve_power_screen);
            s_screen = static_cast<Screen>(power_nvs_read("shut_scr", s_screen));
            if (s_screen != Shutdown && s_screen != ShuttingDown) present_shutdown_screen();
        }
        if (s_wake.key && led_fsm_init() == ESP_OK) {
            led_event_post(LED_EV_TIMEOUT, 0);
            vTaskDelay(pdMS_TO_TICKS(700));
            led_fsm_suspend();
        }
        lumenfolio::board_sleep::enter(power::kChargeCheckSeconds);
    }
    if (was_shutdown_latched && !s_shutdown_latched && s_screen == Normal) s_screen = ShuttingDown;
    if (s_wake.timer) {
        // 到期轮播优先于维护补刷，其余唤醒只检查供电。
        if (plugged) {
            ESP_LOGI(kTag, "定时唤醒：检测到充电器，按正常开机处理");
            s_interactive_wake.store(true);
        } else if (playlist_due()) {
            ESP_LOGI(kTag, "定时唤醒：准备轮播");
        } else if (!lumenfolio::board_sleep::take_refresh_slot()) {
            ESP_LOGI(kTag, "定时唤醒：没有接充电器，继续睡");
            if (sampled && initial.charge == BOARD_CHARGE_IDLE) record_battery(initial, true);
            lumenfolio::board_sleep::enter(playlist_sleep_seconds());
        } else {
            ESP_LOGI(kTag, "定时唤醒：到了补刷时间，本次开机刷一张防残影");
            refresh_on_start = true;
        }
    }

    bool sleep_ready = true;
#if CONFIG_PM_ENABLE && CONFIG_BT_CTRL_MODEM_SLEEP
    const esp_err_t sleep_init = init_auto_sleep();
    sleep_ready = sleep_init == ESP_OK;
    if (!sleep_ready) ESP_LOGE(kTag, "自动浅睡初始化失败：%s", esp_err_to_name(sleep_init));
#if CONFIG_PM_ESP_SLEEP_POWER_DOWN_CPU
    // IDF 6.1 的 esp_pm_configure 未向上传递 CPU 保持内存分配失败。
    if (!cpu_domain_pd_allowed()) {
        sleep_ready = false;
        ESP_LOGE(kTag, "浅睡 CPU 断电所需的保持内存不可用");
    }
#endif
#endif
    const esp_err_t led = led_fsm_init();
    if (led != ESP_OK) {
        ESP_LOGW(kTag, "LED 不可用：%s，继续运行", esp_err_to_name(led));
    }
    otaServiceSetTransferLight(ota_transfer_light);

    // 必须先于 nvs_flash_init()：待确认镜像遇到 NVS 错误时不能擦除，
    // 否则回滚回去的旧镜像会丢数据。
    ESP_ERROR_CHECK(otaServiceInit());
    // 身份在任何网络初始化之前定下来；状态里再带上电池与温湿度。
    deviceStatusInit();
    otaServiceSetStatusExtra(deviceStatusJson);
    const esp_err_t nvs = nvs_flash_init();
    if (nvs != ESP_OK) {
        ESP_LOGE(kTag, "NVS 初始化失败，保留分区并停止启动：%s", esp_err_to_name(nvs));
        (void)led_event_post(LED_EV_ANOMALY, 0);
        // 待确认镜像交给引导程序回滚，正常镜像停留在诊断状态。
        if (otaServicePendingVerification()) esp_restart();
        return;
    }
    s_nvs_ready = true;
    s_display_signal = xSemaphoreCreateBinaryStatic(&s_display_signal_storage);
    // KEY3 独立判定长按，启动时尽早接管唤醒键，免得 SD 和 Wi-Fi 初始化吞掉长按。
    const esp_err_t keys = board_keys_init(aux_wake, aux_released);
    if (keys != ESP_OK) {
        ESP_LOGE(kTag, "按键不可用");
    }

    const esp_err_t name_init = device_name_init();
    if (name_init != ESP_OK) {
        ESP_LOGW(kTag, "设备名称初始化失败：%s", esp_err_to_name(name_init));
    }
    s_gallery_version.store(esp_random());
    s_usb_revision.store(static_cast<uint32_t>(power_nvs_read("usb_rev", 0)));
    const Screen runtime_screen = s_screen;
    const auto saved_screen = static_cast<Screen>(power_nvs_read("shut_scr", s_screen));
    preserve_power_screen = low_power_screen(runtime_screen) || low_power_screen(saved_screen) ||
                            s_shutdown_latched;
    (void)factory_reset_resume_pending(preserve_power_screen);
    s_charge_drop_mv = std::clamp<int>(power_nvs_read("chg_drop_mv", kDefaultChargeDropMv),
                                       kMinChargeDropMv, kMaxChargeDropMv);
    if (s_screen == Normal) s_screen = saved_screen;
    s_visible_screen.store(s_screen);
    // 耗尽后刚接电时先让电池恢复，避免启动无线和电子纸升压造成复位循环。
    if (low_power_screen(s_screen) && sampled && initial.charge == BOARD_CHARGE_CHARGING &&
        initial.millivolts < kShutdownUnlockMv && !otaServicePendingVerification()) {
        s_shutdown_latched = true;
        board_keys_prepare_sleep();
        led_fsm_suspend();
        lumenfolio::board_sleep::enter(power::kChargeCheckSeconds);
    }
    if (sampled) {
        if (initial.charge == BOARD_CHARGE_CHARGING || initial.charge == BOARD_CHARGE_FULL) {
            // 从关机检测到接电时才开始计时，深睡等待充电器的时间不计入充电。
            const auto reason = esp_reset_reason();
            int baseline = -1;
            if (was_shutdown_latched || low_power_screen(s_screen)) {
                baseline = s_battery_history.has_shutdown ? s_battery_history.last_shutdown.percent : 5;
            } else if (reason == ESP_RST_DEEPSLEEP && s_battery_history.count &&
                       !s_battery_history.latest.plugged && s_battery_history.latest.has_percent()) {
                baseline = s_battery_history.latest.percent;
            } else if (reason == ESP_RST_USB || reason == ESP_RST_SW) {
                baseline = power::restore_charge_hint(power_nvs_read("charge_hint", 0), initial.millivolts);
                s_full_confirmation.confirmed = baseline == 100;
            }
            if (baseline < 0 && initial.millivolts > 0 &&
                (initial.charge_pins == power::kPinsCharging ||
                 (initial.charge_pins == power::kPinsFull && initial.millivolts >= 4150))) {
                const int comp_mv = compensated_charge_mv(initial.millivolts);
                baseline = std::min<int>(board_power_percent(comp_mv), 99);
                ESP_LOGI(kTag, "无历史充电基准，按开机补偿电压 %d mV（%d%%）开始积分", comp_mv, baseline);
            }
            s_charge_estimate.start(baseline, esp_timer_get_time());
        }
        power_effects boot_fx;
        apply_charge_compensation(initial, true, false, boot_fx);
        publish_power(initial, true, boot_fx);
        run_power_effects(boot_fx);
        s_quiet_sample_us = esp_timer_get_time();
    }
    board_wifi_load_config();
    s_thermal.advance(esp_rtc_get_time_us(), true);
    // 温湿度挂在 3V3_MCU 常电上，不依赖 3V3_EXT，可以先于屏幕起来。
    if (board_i2c_init() == ESP_OK && shtc3_init(board_i2c_bus()) == ESP_OK) {
        if (xTaskCreate(env_task, "env", 4096, nullptr, 3, &s_env_task) != pdPASS) {
            ESP_LOGE(kTag, "温湿度任务创建失败");
        }
    }


    // TF 卡：插着就挂上并把根目录打出来；挂载失败绝不格式化。
    bool reset_pending = factory_reset_pending();
    bool rename_recovery_pending = false;
    if (board_sd_mount() == ESP_OK) {
        board_sd_card_id card = {};
        if (board_sd_card_identity(card) == ESP_OK) {
            const esp_err_t name_sync = device_name_sync_with_card(card);
            if (name_sync != ESP_OK) {
                ESP_LOGW(kTag, "设备名称与卷标同步未完成：%s", esp_err_to_name(name_sync));
            }
        }
        if (reset_pending) {
            (void)factory_reset_resume_sd(preserve_power_screen);
            reset_pending = factory_reset_pending();
        }
        if (!reset_pending) {
            const esp_err_t rename_recovery = playlist_recover_rename();
            if (rename_recovery != ESP_OK) {
                ESP_LOGE(kTag, "重命名恢复尚未完成：%s", esp_err_to_name(rename_recovery));
                rename_recovery_pending = true;
            }
        }
        const int entries = board_sd_list(BOARD_SD_MOUNT_POINT, 20);
        ESP_LOGI(kTag, "根目录共 %d 个条目", entries);
    }
    bool storage_recovery_pending = reset_pending || rename_recovery_pending;
    if (storage_recovery_pending) {
        ESP_LOGE(kTag, "启动存储恢复尚未完成，冻结写入并保留恢复日志；重启后继续");
        app_storage_hold_boot_pending(preserve_power_screen);
    }

    // HTTP 服务绑定所有接口，先启动回环和路由，BLE 不依赖 Wi-Fi 拿到 IP。
    ESP_ERROR_CHECK(esp_netif_init());
    board_wifi_suspend_lwip_timers();
    ESP_ERROR_CHECK(esp_event_loop_create_default());
    otaServiceSetLowPowerCheck(ota_low_power_blocked);
    otaServiceSetMaintenanceCheck(storage_write_locked_for_ota);
    otaServiceSetAuthorize(app_authorize_request);
    ESP_ERROR_CHECK(otaServiceStart());
    esp_err_t load_error = ESP_OK;
    const esp_err_t playlist = playlist_init(!storage_recovery_pending, &load_error);
    if (load_error != ESP_OK || playlist != ESP_OK) {
        ESP_LOGE(kTag, "播放列表初始化异常，冻结写入：%s",
                 esp_err_to_name(load_error != ESP_OK ? load_error : playlist));
        storage_recovery_pending = true;
        s_boot_reset_pending.store(true);
        (void)led_event_post(LED_EV_ANOMALY, 0);
        if (playlist != ESP_OK) return;
    }
    if (!storage_recovery_pending) resume_frame();
    const bool factory_screen_pending =
        !storage_recovery_pending && factory_reset_screen_pending();
    if (factory_screen_pending) s_restore_requested.store(true);
    if (board_power_init() == ESP_OK) {
#if CONFIG_PM_ENABLE
        (void)esp_pm_lock_create(ESP_PM_CPU_FREQ_MAX, 0, "adc", &s_sampling_lock);
#endif
        if (xTaskCreate(power_task, "power", 4096, nullptr, 3, &s_power_task) != pdPASS) {
            ESP_LOGE(kTag, "电池采样任务创建失败");
        }
    }
    static const httpd_uri_t history_route = {
        .uri = "/power/history", .method = HTTP_GET, .handler = send_battery_history, .user_ctx = nullptr,
    };
    const esp_err_t history = otaServiceRegisterHandler(&history_route);
    ESP_ERROR_CHECK_WITHOUT_ABORT(history);
    const esp_err_t browse = app_register_frame_browse();
    if (browse != ESP_OK) {
        ESP_LOGE(kTag, "画面浏览接口注册失败：%s", esp_err_to_name(browse));
    }
    const esp_err_t wifi_config = app_register_wifi_config();
    if (wifi_config != ESP_OK) {
        ESP_LOGE(kTag, "Wi-Fi 配置接口注册失败：%s", esp_err_to_name(wifi_config));
    }
    const esp_err_t device_name = app_register_device_name();
    if (device_name != ESP_OK) {
        ESP_LOGE(kTag, "设备改名接口注册失败：%s", esp_err_to_name(device_name));
    }
    const esp_err_t factory_reset = app_register_factory_reset();
    if (factory_reset != ESP_OK) {
        ESP_LOGE(kTag, "恢复出厂设置接口注册失败：%s", esp_err_to_name(factory_reset));
    }
    board_ble_resume_update(otaServicePendingVerification());

    // 普通定时轮播复用 RTC 时间，只有天气等联网业务按需拉起 STA。
    lumenfolio::board_wifi::status_t boot_wifi = {};
    board_wifi_get_status(&boot_wifi);
    if (boot_wifi.configured && (!s_wake.timer || plugged || otaServicePendingVerification())) {
        const esp_err_t wifi = board_wifi_start_sta();
        if (wifi != ESP_OK) ESP_LOGW(kTag, "Wi-Fi 未启动：%s", esp_err_to_name(wifi));
    }

    ESP_LOGI(kTag, "board ready");
    ESP_LOGI(kTag, "epd   sclk=%d mosi=%d miso=%d cs0=%d cs1=%d dc=%d rst=%d busy=%d",
             lumenfolio::board::kEpdSclk, lumenfolio::board::kEpdMosi, lumenfolio::board::kEpdMiso,
             lumenfolio::board::kEpdCs0, lumenfolio::board::kEpdCs1, lumenfolio::board::kEpdDc,
             lumenfolio::board::kEpdRst, lumenfolio::board::kEpdBusy);
    ESP_LOGI(kTag, "sd    clk=%d cmd=%d d0=%d d1=%d d2=%d d3=%d cd=%d",
             lumenfolio::board::kSdClk, lumenfolio::board::kSdCmd, lumenfolio::board::kSdD0,
             lumenfolio::board::kSdD1, lumenfolio::board::kSdD2, lumenfolio::board::kSdD3,
             lumenfolio::board::kSdCardDetect);
    ESP_LOGI(kTag, "keys  %d %d %d | led=%d | i2c sda=%d scl=%d",
             lumenfolio::board::kKey1, lumenfolio::board::kKey2, lumenfolio::board::kKey3,
             lumenfolio::board::kLedWs2812, lumenfolio::board::kI2cSda, lumenfolio::board::kI2cScl);
    ESP_LOGI(kTag, "pwr   en=%d adc=%d ctl=%d chg=%d full=%d",
             lumenfolio::board::kPeriphPowerEn, lumenfolio::board::kBatteryAdc, lumenfolio::board::kBatteryAdcCtl,
             lumenfolio::board::kPowerChgStat, lumenfolio::board::kPowerFullStat);

    // 刷屏命令共用一条队列：按键、串口控制台、HTTP 控制台。
    s_cmds = xQueueCreate(kDisplayQueueSize, sizeof(display_request));
    if (s_cmds == nullptr) {
        ESP_LOGE(kTag, "命令队列创建失败");
    }

    // 唤醒的那一下按键本身就是一次操作，补投成命令，否则用户得按第二次才看得到画面。
    if (s_restore_requested.load()) {
        s_interactive_wake.store(true);
        ESP_LOGI(kTag, "%s", factory_screen_pending
                     ? "恢复出厂画面待显示，检查供电后单次刷新"
                     : "上次画面待恢复，检查供电后从 SD 读取");
    } else if (s_wake.key && s_wake.which != BOARD_KEY_AUX) {
        ESP_LOGI(kTag, "按键唤醒，按 KEY%d 处理", (int)s_wake.which + 1);
        app_post_display(cmd_for_key(s_wake.which));
    } else if (refresh_on_start) {
        app_post_display(display_cmd::refresh);
    }

    // 调试串口：USB-SERIAL-JTAG 的输入方向，和日志同一个口。
    s_serial_console_stopped = xSemaphoreCreateBinary();
    usb_serial_jtag_driver_config_t serial_cfg = {};
    serial_cfg.tx_buffer_size = 256;
    serial_cfg.rx_buffer_size = 256;
    if (usb_serial_jtag_driver_install(&serial_cfg) == ESP_OK) {
        if (xTaskCreate(serial_cmd_task, "serial_cmd", 5120, nullptr, 3, &s_serial_task) != pdPASS) {
            s_serial_task = nullptr;
            ESP_LOGE(kTag, "串口命令任务创建失败");
        }
    } else {
        ESP_LOGW(kTag, "USB 串口驱动安装失败，串口命令不可用");
    }

    if (!s_cmds || !s_display_signal ||
        xTaskCreate(display_task, "display", 16384, nullptr, 5, nullptr) != pdPASS) {
        s_display_state = display_state::dead;
        s_last_result = "display-start-failed";
        ESP_LOGE(kTag, "显示任务创建失败");
    }

    // 睡眠由独立任务看管：显示任务挂了也不能让设备一直醒着耗电。保留适中栈余量避免挤占内部堆。
    if (xTaskCreate(power_guard_task, "power_guard", 5120, nullptr, 4, &s_guard_task) != pdPASS) {
        ESP_LOGE(kTag, "电源守护任务创建失败");
    }
    if (xTaskCreate(storage_hotplug_task, "sd_hotplug", 4096, nullptr, 3, &s_hotplug_task) != pdPASS) {
        ESP_LOGE(kTag, "SD 热插拔检测任务创建失败");
        s_hotplug_task = nullptr;
    }
    const esp_err_t usb_disk = usb_disk_init();
    if (usb_disk != ESP_OK) {
        ESP_LOGE(kTag, "USB 移动磁盘任务创建失败");
    }

    // 未通过自检时仍提供维修接口，待验证镜像由 OTA 超时回滚。
    const bool tasks_ready = sleep_ready && s_power_task && s_guard_task && s_hotplug_task &&
                             keys == ESP_OK && led == ESP_OK && usb_disk == ESP_OK;
    const bool routes_ready = history == ESP_OK && browse == ESP_OK && wifi_config == ESP_OK &&
                              device_name == ESP_OK && factory_reset == ESP_OK;
    if (tasks_ready && routes_ready && name_init == ESP_OK && !storage_recovery_pending) {
        report_startup_success(lumenfolio::StartupCheck::Part::services);
    } else {
        ESP_LOGE(kTag, "启动自检未通过，暂停 OTA 确认");
    }
}
