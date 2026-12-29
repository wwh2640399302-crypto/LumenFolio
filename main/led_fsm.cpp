#include "led_fsm.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdlib>

#include "board_led.h"
#include "esp_check.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

namespace {

constexpr const char *kTag = "led_fsm";

// 灯效时序与亮度由本模块统一控制，下列数值仍待实机标定。
constexpr uint32_t kFadeStepMs = 20;      // 50 Hz 渐变步进，避免肉眼可见阶跃
constexpr uint32_t kFastHalfMs = 160;     // 快呼吸：渐亮 160 ms，渐灭 160 ms
constexpr uint32_t kSlowHalfMs = 600;     // 慢呼吸：渐亮 600 ms，渐灭 600 ms
constexpr uint32_t kEventFadeMs = 220;    // 一次性提示渐亮/渐灭时长
constexpr uint32_t kShortHoldMs = 40;     // 短提示峰值保持
constexpr uint32_t kEventHoldMs = 200;    // 常规提示峰值保持
constexpr uint32_t kWakeFadeMs = 140;     // 唤醒白灯渐亮/渐灭时长
constexpr uint32_t kWakeHoldMs = 260;     // 唤醒白灯峰值保持（总计约 540 ms）
constexpr uint32_t kSteadyFadeMs = 280;   // 常亮切换与熄灯渐变时长
constexpr uint32_t kFullHoldMs = 2400;    // 满电绿灯常亮保持时长
constexpr uint32_t kFullDipMs = 260;      // 满电绿灯间歇暗下的渐灭时长
constexpr uint32_t kHoldMs = 1200;        // 电量提示总时长：约 1.2 s
constexpr uint8_t kBrightness = 32;       // 0–255，3V3 直驱单颗，先压低
constexpr uint8_t kWakeBrightness = 64;   // 唤醒白灯稍亮一些，避免浅睡/亮环境下漏看

constexpr uint8_t kAnomalyFlashes = 10;
constexpr uint8_t kQueueDepth = 8;
constexpr int kStateYieldAny = -1;        // 按 expect_state / 任意持续态让出
constexpr int kStateYieldNone = -2;       // 不因持续状态中断，保证唤醒提示完整播完

struct color { uint8_t r, g, b; };

constexpr color kOff   = {0, 0, 0};
constexpr color kWhite = {kBrightness, kBrightness, kBrightness};
constexpr color kWakeWhite = {kWakeBrightness, kWakeBrightness, kWakeBrightness};
constexpr color kBlue  = {0, 0, kBrightness};
constexpr color kCyan  = {0, kBrightness, kBrightness};
constexpr color kYellow = {kBrightness, kBrightness, 0};
constexpr color kGreen = {0, kBrightness, 0};
constexpr color kRed   = {kBrightness, 0, 0};
constexpr color kPurple = {kBrightness, 0, kBrightness};

// 绿（100%）到红（0%）的线性渐变。满电/低电阈值尚未标定，先按百分比直接映射。
color battery_color(uint8_t percent)
{
    if (percent > 100) {
        percent = 100;
    }
    return { static_cast<uint8_t>(kBrightness * (100 - percent) / 100),
             static_cast<uint8_t>(kBrightness * percent / 100), 0 };
}

struct event_item {
    led_event_t event;
    uint8_t percent;
};

// 出队顺序：唤醒 → 异常/刷新/占用/超时 → 电量 → 其余。同档内按入队先后。
int event_rank(led_event_t event)
{
    switch (event) {
    case LED_EV_WAKE:     return 0;
    case LED_EV_REFRESH:
    case LED_EV_OCCUPIED:
    case LED_EV_ANOMALY:
    case LED_EV_TIMEOUT:  return 1;
    case LED_EV_BATTERY:  return 2;
    default:              return 3;
    }
}

// 刷新与 USB 传输优先，其次无线传输、移动磁盘、Pair 等待、按键电量提示、满电与充电。
int state_rank(led_state_t state)
{
    switch (state) {
    case LED_STATE_EPD_BUSY:     return 0;
    case LED_STATE_USB_XFER:     return 0;
    case LED_STATE_BLE_XFER:     return 1;
    case LED_STATE_WIFI_XFER:    return 1;
    case LED_STATE_USB_DISK:     return 2;
    case LED_STATE_PAIR_WAIT:    return 3;
    case LED_STATE_BATTERY_HOLD: return 4;
    case LED_STATE_FULL:         return 5;
    case LED_STATE_CHARGING:     return 6;
    default:                     return 7;
    }
}

// 两级队列：s_queue 负责跨任务投递，fsm_task 每轮批量取出放进 s_pending。
// s_pending 按优先级插入，所以后到的高优先级会排到已积压的低优先级前面。
// s_pending、s_pending_count、s_battery_percent 只由 fsm_task 读写。
// s_state_on 由调用方写、fsm_task 读，单字节不加锁。
QueueHandle_t s_queue;
TaskHandle_t s_task;
SemaphoreHandle_t s_suspended_sem;
std::atomic<bool> s_suspend_requested{false};
event_item s_pending[kQueueDepth];
uint8_t s_pending_count;
std::atomic<bool> s_state_on[LED_STATE_COUNT];
std::atomic<uint8_t> s_battery_percent{50};
color s_current = kOff;
bool s_led_written = false;

void enqueue(const event_item &item)
{
    for (uint8_t i = 0; i < s_pending_count; ++i) {
        if (s_pending[i].event == item.event) {
            s_pending[i] = item;
            return;
        }
    }
    if (s_pending_count == kQueueDepth) {
        ESP_LOGW(kTag, "事件队列已满，丢弃 %d", item.event);
        return;
    }
    uint8_t at = s_pending_count;
    while (at > 0 && event_rank(item.event) < event_rank(s_pending[at - 1].event)) {
        s_pending[at] = s_pending[at - 1];
        --at;
    }
    s_pending[at] = item;
    ++s_pending_count;
}

void drain_queue()
{
    event_item item;
    while (s_pending_count < kQueueDepth && xQueueReceive(s_queue, &item, 0) == pdTRUE) {
        enqueue(item);
    }
}

bool has_interrupting_event(int current_event_rank)
{
    drain_queue();
    if (s_pending_count == 0) {
        return false;
    }
    if (current_event_rank < 0) {
        return true;
    }
    return event_rank(s_pending[0].event) < current_event_rank;
}

bool dequeue(event_item *out)
{
    if (s_pending_count == 0) {
        return false;
    }
    *out = s_pending[0];
    --s_pending_count;
    for (uint8_t i = 0; i < s_pending_count; ++i) {
        s_pending[i] = s_pending[i + 1];
    }
    return true;
}

// 当前应显示的持续状态；都没有时返回 false。
bool active_state(led_state_t *out)
{
    bool found = false;
    led_state_t best = LED_STATE_CHARGING;
    for (int i = 0; i < LED_STATE_COUNT; ++i) {
        auto state = static_cast<led_state_t>(i);
        if (s_state_on[i] && (!found || state_rank(state) < state_rank(best))) {
            best = state;
            found = true;
        }
    }
    *out = best;
    return found;
}

color state_color(led_state_t state)
{
    switch (state) {
    case LED_STATE_PAIR_WAIT:    return kWhite;
    case LED_STATE_BATTERY_HOLD: return battery_color(s_battery_percent.load());
    case LED_STATE_FULL:         return kGreen;
    case LED_STATE_CHARGING:     return battery_color(s_battery_percent.load());
    case LED_STATE_BLE_XFER:  return kBlue;
    case LED_STATE_WIFI_XFER: return kCyan;
    case LED_STATE_EPD_BUSY:  return kYellow;
    case LED_STATE_USB_DISK:  return kPurple;
    case LED_STATE_USB_XFER:  return kPurple;
    default:                  return kOff;
    }
}

bool state_is_steady(led_state_t state)
{
    return state == LED_STATE_CHARGING || state == LED_STATE_BATTERY_HOLD || state == LED_STATE_USB_DISK;
}

uint32_t state_half_ms(led_state_t state)
{
    return (state == LED_STATE_BLE_XFER || state == LED_STATE_WIFI_XFER ||
            state == LED_STATE_USB_XFER) ? kFastHalfMs : kSlowHalfMs;
}

bool same_color(color a, color b)
{
    return a.r == b.r && a.g == b.g && a.b == b.b;
}

uint8_t ease_channel(uint8_t from, uint8_t to, float t)
{
    const float v = static_cast<float>(from) + (static_cast<float>(to) - static_cast<float>(from)) * t;
    const long rounded = lroundf(v);
    if (rounded < 0) return 0;
    if (rounded > 255) return 255;
    return static_cast<uint8_t>(rounded);
}

void show(color c)
{
    if (s_led_written && same_color(s_current, c)) {
        return;
    }
    if (board_led_set(c.r, c.g, c.b) == ESP_OK) {
        s_current = c;
        s_led_written = true;
    }
}

void check_suspend()
{
    if (!s_suspend_requested.load()) return;
    (void)board_led_set(0, 0, 0);
    s_current = kOff;
    s_led_written = false;
    if (s_suspended_sem) xSemaphoreGive(s_suspended_sem);
    vTaskSuspend(nullptr);
}

/**
 * @brief 用 S 曲线在 duration_ms 内把当前灯色平滑渐变到 target。
 *
 * 持续状态或空闲熄灭期间允许被新事件或更高优先级状态在 20 ms 步界打断，
 * 按剩余色差等比缩放步数，后续动画从 s_current 衔接且不因微差空转 600 ms。
 */
bool fade_to(color target, uint32_t duration_ms, bool interruptible = false,
             bool expect_state = false, led_state_t expected = LED_STATE_CHARGING,
             int interrupt_rank = kStateYieldAny, int current_event_rank = -1)
{
    check_suspend();
    if (s_led_written && same_color(s_current, target)) {
        return true;
    }
    const color start = s_current;
    const int max_delta = std::max({std::abs(static_cast<int>(target.r) - static_cast<int>(start.r)),
                                    std::abs(static_cast<int>(target.g) - static_cast<int>(start.g)),
                                    std::abs(static_cast<int>(target.b) - static_cast<int>(start.b))});
    const uint32_t ref_max = std::max<uint32_t>({kBrightness, target.r, target.g, target.b,
                                                 start.r, start.g, start.b});
    const uint32_t scaled_ms = (ref_max > 0)
        ? std::max<uint32_t>(kFadeStepMs, (duration_ms * static_cast<uint32_t>(max_delta) + ref_max - 1) / ref_max)
        : duration_ms;
    const uint32_t steps = std::max<uint32_t>(1, scaled_ms / kFadeStepMs);
    constexpr float kPi = 3.14159265f;
    TickType_t last_wake = xTaskGetTickCount();
    const TickType_t step_ticks = std::max<TickType_t>(1, pdMS_TO_TICKS(kFadeStepMs));
    for (uint32_t step = 1; step <= steps; ++step) {
        if (s_suspend_requested.load()) return false;
        if (interruptible) {
            if (has_interrupting_event(current_event_rank)) {
                return false;
            }
            if (interrupt_rank != kStateYieldNone) {
                led_state_t now;
                const bool has_state = active_state(&now);
                if (interrupt_rank >= 0) {
                    if (has_state && state_rank(now) <= interrupt_rank) {
                        return false;
                    }
                } else if (expect_state ? (!has_state || now != expected) : has_state) {
                    return false;
                }
            }
        }
        const float ratio = 0.5f * (1.0f - cosf(kPi * static_cast<float>(step) / static_cast<float>(steps)));
        show({ease_channel(start.r, target.r, ratio),
              ease_channel(start.g, target.g, ratio),
              ease_channel(start.b, target.b, ratio)});
        vTaskDelayUntil(&last_wake, step_ticks);
    }
    return true;
}

/** @brief 一次性提示同样按 20 ms 检查更高优先级事件与持续灯语，避免被低优先级事件误掐断。 */
void pulse(color target, uint32_t fade, uint32_t hold, int rank, int current_event_rank = -1)
{
    if (!fade_to(target, fade, true, false, LED_STATE_CHARGING, rank, current_event_rank)) return;
    TickType_t last_wake = xTaskGetTickCount();
    const TickType_t step_ticks = std::max<TickType_t>(1, pdMS_TO_TICKS(kFadeStepMs));
    for (uint32_t elapsed = 0; elapsed < hold; elapsed += kFadeStepMs) {
        led_state_t state;
        if (s_suspend_requested.load() || has_interrupting_event(current_event_rank) ||
            (rank != kStateYieldNone && active_state(&state) && state_rank(state) <= rank)) return;
        vTaskDelayUntil(&last_wake, step_ticks);
    }
    fade_to(kOff, fade, true, false, LED_STATE_CHARGING, rank, current_event_rank);
}

void play(const event_item &item)
{
    const int ev_rank = event_rank(item.event);
    switch (item.event) {
    case LED_EV_ANOMALY:
        for (uint8_t n = 0; n < kAnomalyFlashes; ++n) {
            // 异常灯语较长，但刷新/传输状态出现时必须立即让出，不能把设备状态灯锁死 3 秒。
            if (!fade_to(kRed, kFastHalfMs, true, false, LED_STATE_CHARGING, 3, ev_rank)) return;
            if (!fade_to(kOff, kFastHalfMs, true, false, LED_STATE_CHARGING, 3, ev_rank)) return;
        }
        break;
    case LED_EV_OCCUPIED:
        pulse(kWhite, 100, kShortHoldMs, kStateYieldNone, ev_rank);
        pulse(kWhite, 100, kShortHoldMs, kStateYieldNone, ev_rank);
        break;
    case LED_EV_WAKE:
        pulse(kWakeWhite, kWakeFadeMs, kWakeHoldMs, kStateYieldNone, ev_rank);
        break;
    case LED_EV_REFRESH:
        pulse(kYellow, 100, kShortHoldMs, kStateYieldNone, ev_rank);
        break;
    case LED_EV_BATTERY: {
        s_battery_percent.store(item.percent > 100 ? 100 : item.percent);
        const uint32_t hold_ms = kHoldMs > 2 * kEventFadeMs ? (kHoldMs - 2 * kEventFadeMs) : kEventHoldMs;
        pulse(battery_color(s_battery_percent.load()), kEventFadeMs, hold_ms, 4, ev_rank);
        break;
    }
    case LED_EV_NO_IMAGE:
        pulse(kYellow, 100, kShortHoldMs, 3, ev_rank);
        break;
    case LED_EV_BLE_CONNECTED:
    case LED_EV_WIFI_CONNECTED:
    case LED_EV_DONE:
    case LED_EV_TIMEOUT: {
        const color c = (item.event == LED_EV_BLE_CONNECTED || item.event == LED_EV_WIFI_CONNECTED) ? kWhite
                      : item.event == LED_EV_DONE ? kGreen
                      : kRed;
        pulse(c, kEventFadeMs, kEventHoldMs, item.event == LED_EV_TIMEOUT ? 1 : 3, ev_rank);
        break;
    }
    }
}

// 持续状态的一个节拍：常亮平滑过渡并保持，呼吸态则渐亮渐灭。
void beat(led_state_t state)
{
    if (state == LED_STATE_FULL) {
        if (!fade_to(kGreen, kSteadyFadeMs, true, true, state)) {
            return;
        }
        // WS2812 已锁存绿灯，等待 2.4 秒期间关闭 RMT 以释放 PM 锁，避免阻碍充电浅睡。
        (void)board_led_idle();
        // 满电绿灯常亮，间歇平滑暗一下再恢复，便于肉眼区分充电态。
        if (ulTaskNotifyTake(pdTRUE, pdMS_TO_TICKS(kFullHoldMs)) != 0) {
            return;
        }
        fade_to(kOff, kFullDipMs, true, true, state);
        return;
    }
    if (state_is_steady(state)) {
        if (!fade_to(state_color(state), kSteadyFadeMs, true, true, state)) {
            return;
        }
        // WS2812 锁存颜色，关闭 RMT 释放 PM 锁，下一次状态变化或事件投递才需要运行。
        (void)board_led_idle();
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        return;
    }
    const uint32_t half = state_half_ms(state);
    if (!fade_to(state_color(state), half, true, true, state)) {
        return;
    }
    fade_to(kOff, half, true, true, state);
}

void fsm_task(void *)
{
    show(kOff);
    for (;;) {
        check_suspend();
        drain_queue();

        event_item item;
        if (dequeue(&item)) {
            play(item);
            continue;
        }

        led_state_t state;
        if (active_state(&state)) {
            beat(state);
        } else {
            if (fade_to(kOff, kSteadyFadeMs, true, false)) {
                ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
            }
        }
    }
}

}  // namespace

esp_err_t led_fsm_init(void)
{
    if (s_queue != nullptr) {
        return ESP_OK;
    }
    ESP_RETURN_ON_ERROR(board_led_init(), kTag, "LED");

    s_queue = xQueueCreate(kQueueDepth, sizeof(event_item));
    if (s_queue == nullptr) {
        return ESP_ERR_NO_MEM;
    }
    s_suspended_sem = xSemaphoreCreateBinary();
    if (s_suspended_sem == nullptr) {
        vQueueDelete(s_queue);
        s_queue = nullptr;
        return ESP_ERR_NO_MEM;
    }
    /* 固定在 Core 1 且优先级高于 display_task(5)，避免 Core 0 无线/HTTP 抢占导致 50 Hz 渐变卡顿。 */
    if (xTaskCreatePinnedToCore(fsm_task, "led_fsm", 3072, nullptr, 6, &s_task, 1) != pdPASS) {
        vSemaphoreDelete(s_suspended_sem);
        s_suspended_sem = nullptr;
        vQueueDelete(s_queue);
        s_queue = nullptr;
        return ESP_ERR_NO_MEM;
    }
    return ESP_OK;
}

esp_err_t led_fsm_suspend(void)
{
    if (s_task == nullptr) {
        return ESP_ERR_INVALID_STATE;
    }
    s_suspend_requested.store(true);
    xTaskNotifyGive(s_task);
    if (s_suspended_sem && xSemaphoreTake(s_suspended_sem, pdMS_TO_TICKS(1500)) == pdTRUE) {
        return ESP_OK;
    }
    // 兜底：若任务未能及时响应，强制挂起后补黑。
    vTaskSuspend(s_task);
    s_current = kOff;
    s_led_written = false;
    return board_led_set(0, 0, 0);
}

esp_err_t led_event_post(led_event_t event, uint8_t percent)
{
    if (s_queue == nullptr) {
        return ESP_ERR_INVALID_STATE;
    }
    const event_item item = { event, percent };
    if (!s_task || xQueueSend(s_queue, &item, 0) != pdTRUE) return ESP_ERR_NO_MEM;
    xTaskNotifyGive(s_task);
    return ESP_OK;
}

esp_err_t led_state_set(led_state_t state, bool on)
{
    if (s_queue == nullptr || state >= LED_STATE_COUNT) {
        return ESP_ERR_INVALID_STATE;
    }
    if (s_state_on[state].exchange(on) != on && s_task) xTaskNotifyGive(s_task);
    return ESP_OK;
}

void led_battery_set_percent(uint8_t percent)
{
    const uint8_t clamped = percent > 100 ? 100 : percent;
    if (s_battery_percent.exchange(clamped) != clamped &&
        (s_state_on[LED_STATE_CHARGING] || s_state_on[LED_STATE_BATTERY_HOLD]) && s_task) {
        xTaskNotifyGive(s_task);
    }
}

esp_err_t led_fsm_set_battery_hold(bool on, uint8_t percent)
{
    if (on) s_battery_percent.store(percent > 100 ? 100 : percent);
    return led_state_set(LED_STATE_BATTERY_HOLD, on);
}

bool led_fsm_any_state_active(void)
{
    for (int i = 0; i < LED_STATE_COUNT; ++i) {
        if (s_state_on[i].load()) return true;
    }
    return false;
}
