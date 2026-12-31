#include "board_power.h"

#include "board_pins.h"
#include "driver/gpio.h"
#include "esp_adc/adc_cali.h"
#include "esp_adc/adc_cali_scheme.h"
#include "esp_adc/adc_oneshot.h"
#include "esp_check.h"
#include "esp_log.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

namespace {

constexpr const char *kTag = "power";

// 实测板端焊盘 3.592–4.180 V 区间与 ADC1_CH0 分压还原值存在约 -108 mV 系统偏置，
// 补偿后全段残差收敛到 -8～+14 mV，避免低电保护与 5% 关机阈值提前触发。
constexpr int kAdcOffsetMv = 108;
// 分压接通时 C58 看到的等效源阻抗为 220k ∥ 110k，配 10 nF 时间常数约 0.73 ms。
constexpr uint32_t kSettleMs = 10;
// 取 64 点去头尾均值（保留中间 32 点）：既剔除 Wi-Fi 突发毛刺，又利用本底抖动突破约 3 mV 的单码量化台阶。
constexpr int kSampleCount = 64;
constexpr int kTrimEachSide = 16;
constexpr int kKeepCount = kSampleCount - 2 * kTrimEachSide;

adc_oneshot_unit_handle_t s_adc;
adc_cali_handle_t s_cali;
bool s_ready;

// 单节锂电的开路电压-电量对照，单位 mV。中间值线性插值。
struct curve_point {
    int millivolts;
    uint8_t percent;
};

// 25 °C 静置开路电压-电量对照（每档 5%），中间值线性插值。低电关机独立按 3500 mV 判定。
constexpr curve_point kCurve[] = {
    {4200, 100}, {4150, 95}, {4110, 90}, {4080, 85}, {4020, 80},
    {3980, 75},  {3950, 70}, {3910, 65}, {3870, 60}, {3850, 55},
    {3840, 50},  {3820, 45}, {3800, 40}, {3790, 35}, {3770, 30},
    {3750, 25},  {3730, 20}, {3710, 15}, {3690, 10}, {3610, 5},
    {3270, 0},
};

uint8_t voltage_to_percent(int millivolts)
{
    constexpr size_t kCount = sizeof(kCurve) / sizeof(kCurve[0]);
    if (millivolts >= kCurve[0].millivolts) {
        return kCurve[0].percent;
    }
    if (millivolts <= kCurve[kCount - 1].millivolts) {
        return kCurve[kCount - 1].percent;
    }
    for (size_t i = 1; i < kCount; ++i) {
        if (millivolts >= kCurve[i].millivolts) {
            const int hi_mv = kCurve[i - 1].millivolts;
            const int lo_mv = kCurve[i].millivolts;
            const int hi_pc = kCurve[i - 1].percent;
            const int lo_pc = kCurve[i].percent;
            return static_cast<uint8_t>(lo_pc + (millivolts - lo_mv) * (hi_pc - lo_pc) / (hi_mv - lo_mv));
        }
    }
    return 0;
}

void sort_ints(int *values, int count)
{
    for (int i = 1; i < count; ++i) {
        const int key = values[i];
        int j = i - 1;
        while (j >= 0 && values[j] > key) {
            values[j + 1] = values[j];
            --j;
        }
        values[j + 1] = key;
    }
}

}  // namespace

uint8_t board_power_percent(int millivolts)
{
    return voltage_to_percent(millivolts);
}

esp_err_t board_power_init()
{
    if (s_ready) {
        return ESP_OK;
    }

    adc_oneshot_unit_init_cfg_t unit = {};
    unit.unit_id  = ADC_UNIT_1;
    unit.ulp_mode = ADC_ULP_MODE_DISABLE;
    ESP_RETURN_ON_ERROR(adc_oneshot_new_unit(&unit, &s_adc), kTag, "ADC 单元");

    adc_oneshot_chan_cfg_t channel = {};
    channel.atten    = ADC_ATTEN_DB_12;
    channel.bitwidth = ADC_BITWIDTH_DEFAULT;
    ESP_RETURN_ON_ERROR(adc_oneshot_config_channel(s_adc, lumenfolio::board::kBatteryChannel, &channel), kTag, "ADC 通道");

    adc_cali_curve_fitting_config_t cali = {};
    cali.unit_id  = ADC_UNIT_1;
    cali.chan     = lumenfolio::board::kBatteryChannel;
    cali.atten    = ADC_ATTEN_DB_12;
    cali.bitwidth = ADC_BITWIDTH_DEFAULT;
    if (adc_cali_create_scheme_curve_fitting(&cali, &s_cali) != ESP_OK) {
        // 没有校准也能看趋势，只是绝对电压有偏差，这里不阻断采样。
        ESP_LOGW(kTag, "ADC 校准不可用，改按满量程折算");
        s_cali = nullptr;
    }

    s_ready = true;
    return ESP_OK;
}

esp_err_t board_power_read(board_power_sample_t *out)
{
    if (!s_ready || out == nullptr) {
        return ESP_ERR_INVALID_STATE;
    }

    gpio_set_level(lumenfolio::board::kBatteryAdcCtl, 1);
    // FreeRTOS 默认 10 ms tick，向上多等 1 个 tick，保证完整跨过 10 ms RC 建立时间。
    vTaskDelay(pdMS_TO_TICKS(kSettleMs) + 1);

    int raw[kSampleCount] = {};
    esp_err_t err = ESP_OK;
    for (int i = 0; i < kSampleCount; ++i) {
        err = adc_oneshot_read(s_adc, lumenfolio::board::kBatteryChannel, &raw[i]);
        if (err != ESP_OK) {
            break;
        }
    }
    // 采样结束立刻断开分压，别让这条支路一直漏电。
    gpio_set_level(lumenfolio::board::kBatteryAdcCtl, 0);
    if (err != ESP_OK) {
        ESP_LOGE(kTag, "ADC 读取失败：%s", esp_err_to_name(err));
        return err;
    }

    sort_ints(raw, kSampleCount);
    int sum = 0;
    for (int i = kTrimEachSide; i < kSampleCount - kTrimEachSide; ++i) {
        sum += raw[i];
    }
    // 保留小数码值并做校准曲线相邻点插值，乘分压比后再取整，避免退回约 3 mV 量化步进。
    const int64_t div_num = static_cast<int64_t>(lumenfolio::board::kBatteryDividerNum);
    const int64_t div_den = static_cast<int64_t>(lumenfolio::board::kBatteryDividerDen);
    int raw_mv = 0;
    if (s_cali != nullptr) {
        const int code_lo = sum / kKeepCount;
        const int rem = sum % kKeepCount;
        // 校准函数返回整数 mV（单码约 0.75 mV），在 ±8 码区间取割线插值可消除整数台阶。
        const int c_lo = code_lo > 8 ? code_lo - 8 : 0;
        const int c_hi = code_lo < 4087 ? code_lo + 8 : 4095;
        const int span = c_hi - c_lo;
        int mv_lo = 0;
        int mv_hi = 0;
        err = adc_cali_raw_to_voltage(s_cali, c_lo, &mv_lo);
        if (err == ESP_OK) {
            err = adc_cali_raw_to_voltage(s_cali, c_hi, &mv_hi);
        }
        if (err != ESP_OK) {
            ESP_LOGE(kTag, "校准换算失败：%s", esp_err_to_name(err));
            return err;
        }
        const int64_t offset_num = int64_t(code_lo - c_lo) * kKeepCount + rem;
        const int64_t pin_mv_num =
            int64_t(mv_lo) * span * kKeepCount + int64_t(mv_hi - mv_lo) * offset_num;
        const int64_t den = int64_t(span) * kKeepCount * div_den;
        raw_mv = static_cast<int>((pin_mv_num * div_num + den / 2) / den);
    } else {
        // 12 dB 档满量程约 3.1 V，按平均码值直接折算后再乘分压比。
        const int64_t den = int64_t(kKeepCount) * 4095 * div_den;
        raw_mv = static_cast<int>((int64_t(sum) * 3100 * div_num + den / 2) / den);
    }
    out->millivolts = raw_mv > 0 ? raw_mv + kAdcOffsetMv : 0;
    out->percent = voltage_to_percent(out->millivolts);

    out->charge_pins = board_power_charge_pins();
    out->charge = (out->charge_pins & 2U) == 0 ? BOARD_CHARGE_CHARGING
                  : ((out->charge_pins & 1U) == 0 ? BOARD_CHARGE_FULL : BOARD_CHARGE_IDLE);
    out->percent_unknown = false;
    return ESP_OK;
}

uint8_t board_power_charge_pins()
{
    const uint8_t chg_high  = gpio_get_level(lumenfolio::board::kPowerChgStat) != 0 ? 1U : 0U;
    const uint8_t full_high = gpio_get_level(lumenfolio::board::kPowerFullStat) != 0 ? 1U : 0U;
    return static_cast<uint8_t>((chg_high << 1) | full_high);
}

board_charge_t board_power_charge()
{
    const uint8_t pins = board_power_charge_pins();
    // 0b00（两脚同低）仍视为有外供信号以防误判拔线，原始双脚另由事件日志与诊断接口保留。
    if ((pins & 2U) == 0) return BOARD_CHARGE_CHARGING;
    return (pins & 1U) == 0 ? BOARD_CHARGE_FULL : BOARD_CHARGE_IDLE;
}
