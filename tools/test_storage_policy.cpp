#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

#include "cJSON.h"
#include "epd_frame.h"
#include "storage_name.h"
#include "storage_reset_policy.h"
#include "template_payload.h"
#include "weather_policy.h"
#include "power_policy.h"
#include "battery_history.h"
#include "ble_power_policy.h"
#include "key_hold.h"
#include "startup_check.h"
#include "environment_filter.h"
#include "widget.h"

namespace {

int failures = 0;

void check(bool condition, const char *label)
{
    if (condition) return;
    std::fprintf(stderr, "FAIL: %s\n", label);
    ++failures;
}

void test_startup_check()
{
    using Check = lumenfolio::StartupCheck;
    using Part = Check::Part;
    const Part parts[] = {Part::services, Part::display, Part::bluetooth};
    for (Part first : parts) {
        for (Part second : parts) {
            if (first == second) continue;
            Check check_state;
            check(!check_state.report(first), "one startup task cannot confirm");
            check(!check_state.report(first), "repeated readiness is idempotent");
            check(!check_state.report(second), "missing service, display or BLE sync must block confirmation");
            check(!check_state.report(first), "repeated BLE sync cannot supply a missing check");
            for (Part last : parts) {
                if (last == first || last == second) continue;
                check(check_state.report(last), "last distinct startup task opens confirmation");
                check(!check_state.report(last), "OTA readiness is signalled only once");
            }
        }
    }
}

void test_key_hold()
{
    using lumenfolio::board::KeyHold;
    KeyHold hold{100};
    check(hold.elapsed(900, false, 900, 50) == 800, "pause on release");
    check(hold.elapsed(920, true, 920, 50) == 800, "wait for stable re-press");
    check(hold.elapsed(970, true, 920, 50) == 870, "20 ms bounce resumes original hold");
    check(hold.elapsed(2100, true, 920, 50) == 2000, "held key reaches pairing threshold");
    hold = {100};
    check(hold.elapsed(2090, false, 2090, 50) == 1990 &&
          hold.elapsed(2110, true, 2110, 50) == 1990 &&
          hold.elapsed(2180, false, 2130, 50) == 1990,
          "release bounce cannot turn 1990 ms short press into pairing");
    hold = {100};
    check(hold.elapsed(2100, false, 2100, 50) == 2000, "release exactly at threshold pairs");
    hold = {UINT32_MAX - 999};
    check(hold.elapsed(1000, true, hold.pressed_at, 50) == 2000, "tick wrap preserves elapsed time");
}

void test_charge_edges()
{
    using namespace lumenfolio::power;
    FullConfirmation full;
    check(!full.update(kPinsFull, 180000, 3790, 1) &&
          !full.update(kPinsFull, 2250000, 3790, 3) &&
          !full.update(kPinsFull, 30000000, kFullMinMv - 1, 3) && !full.pending(),
          "low voltage cannot confirm full even after the original two second timeout");

    full = {};
    check(!full.update(kPinsFull, 180000, 4190, 1) &&
          !full.update(kPinsFull, 1680000, 4190, 3) &&
          !full.update(kPinsFull, 2250000, 4190, 3) && full.pulse_count == 1,
          "coalesced falling and rising IRQs break continuity without inventing a new pulse");
    check(!full.update(kPinsCharging, 2600000, 4190, 4) && !full.pending(),
          "interrupted full clears timer");
    check(!full.update(kPinsFull, 3000000, 4150, 5) &&
          !full.update(kPinsFull, 5000000, 4149, 5) &&
          !full.update(kPinsFull, 6000000, 4150, 5) &&
          full.update(kPinsFull, 8000000, 4150, 5), "both ends require threshold voltage");
    check(full.update(kPinsBothLow, 9000000, 3750, 6) &&
          full.update(kPinsCharging, 700000000, 4080, 7) &&
          !full.update(kPinsIdle, 701000000, 3990, 8),
          "only unplug clears confirmed full even during prolonged recharge");
    check(!full.update(kPinsFull, 0, 4180) && !full.update(kPinsCharging, 200000, 4180) &&
          !full.update(kPinsFull, 45000000, 4180) && !full.update(kPinsCharging, 45200000, 4180) &&
          !full.update(kPinsFull, 65000000, 4180) && !full.update(kPinsCharging, 65200000, 4180) &&
          full.update(kPinsFull, 75000000, 4180),
          "45s 65s 75s remain within sliding minute after first pulse expires");

    ChargeEstimate estimate;
    estimate.start(40, 0);
    check(estimate.observe(kPinsCharging, kPinsBothLow, 99, 100000) == 40 &&
          estimate.observe(kPinsBothLow, kPinsBothLow, 99, 180000000) == 40 &&
          estimate.observe(kPinsBothLow, kPinsCharging, 99, 200000000) == 40 &&
          estimate.observe(kPinsCharging, kPinsFull, 99, 300000000) == 40 &&
          estimate.observe(kPinsFull, kPinsCharging, 99, 400000000) == 40 &&
          estimate.observe(kPinsCharging, kPinsCharging, 99, 400010000) == 40,
          "both-low and unconfirmed intervals cannot accrue or backfill charge");
    estimate.start(kUnknownPercent, 0);
    check(estimate.observe(kPinsCharging, kPinsCharging, 99, 300000000) == -1,
          "an unknown discharge origin does not become 99 percent");
    check(restore_charge_hint(charge_hint(4190, 100), 4125) == 100 &&
          restore_charge_hint(charge_hint(4190, 100), 4124) == -1 &&
          restore_charge_hint(charge_hint(3790, 100), 3790) == -1 &&
          restore_charge_hint(kChargeHint | (4190 << 8) | 100, 4190) == -1 &&
          restore_charge_hint(charge_hint(4000, 67), 4000) == 67,
          "software restart accepts a verified full hint only within its voltage window");
}

void test_link_power()
{
    using namespace lumenfolio::power;
    LinkPolicy link{};
    constexpr auto idle = LinkPolicy::idle_us;
    check(!link.target(idle - 1, 48, 0, false), "wait before requesting parameters");
    check(link.target(idle, 48, 0, false) == 160, "Windows 60 ms to idle 200 ms");
    check(!link.target(idle, 160, 0, false) && !link.target(idle, 240, 0, false), "never speed up idle link");
    check(!link.target(idle, 48, 3, false) && !link.target(idle, 48, 0, true), "respect latency and traffic");
    link.pending = true;
    check(!link.target(idle, 48, 0, false), "avoid overlapping GAP updates");
    link.pending = false;
    link.original = 48;
    check(link.target(idle, 160, 0, true) == 48, "restore speed for transfer");
    link.declined = true;
    check(!link.target(idle, 160, 0, true), "no renegotiation loop");
    SleepFraction standby{}, ble{};
    check(standby.consume(950000) == 0 && ble.consume(50000) == 0 &&
          standby.consume(50000) == 1 && ble.consume(950000) == 1, "independent sleep fractions");
}

void test_battery_history()
{
    using namespace lumenfolio::power;
    check(allow_idle_sleep(0, false, true), "idle connection allows automatic light sleep");
    check(!allow_idle_sleep(0, false, false), "unconnected off mode follows deep sleep timeout");
    check(allow_idle_sleep(1, true, false), "intermittent advertising allows light sleep");
    check(allow_idle_sleep(2, true, true), "legacy mode 2 normalizes to intermittent light sleep");
    check(effective_mode(2, Level::normal) == 1 && effective_mode(0, Level::normal) == 0,
          "effective_mode normalizes legacy mode 2 to intermittent");
    check(interval(0, Level::normal, false, false, false) == 1600, "battery normal stays 1s bonded adv");
    check(interval(0, Level::normal, false, true, false) == 1600, "external power upgrades off mode to 1s adv");
    check(interval(1, Level::normal, false, true, false) == 1600, "external power keeps intermittent 1s adv");
    check(interval(2, Level::normal, false, false, false) == 1600, "legacy mode 2 uses 1s intermittent adv");
    check(interval(0, Level::normal, true, false, false) == 160, "pairing window keeps 100ms adv");
    check(interval(0, Level::normal, false, false, true) == 160, "post-OTA normal verify speeds up bonded adv");
    check(interval(1, Level::protect, false, false, false) == 8000, "battery protect stays 5s bonded adv");
    check(interval(1, Level::protect, false, false, true) == 160, "post-OTA protect verify speeds up bonded adv");
    check(remaining_mah(100) == kCapacityMah && remaining_mah(0) == 0, "rated battery range");

    FullConfirmation full;
    check(!full.update(kPinsFull, 0, 4197) && full.pending() && full.recheck_delay_ms(0) > 2000,
          "single full sample waits for confirmation");
    check(!full.update(kPinsFull, kFullConfirmUs - 1, 4197), "full before two seconds stays pending");
    check(!full.update(kPinsCharging, kFullConfirmUs, 4230) && !full.pending(),
          "charging cancels pending full timer");
    // 从未接电复位后单独验证高压 10 脉冲计数：低压脉冲与双低不计入，60 s 内第 3 次高压 10 锁存满电。
    check(!full.update(kPinsIdle, 2500000, 4100), "reset confirmation state");
    check(!full.update(kPinsFull, 3000000, 4100) && !full.update(kPinsCharging, 3500000, 4220),
          "low-voltage full pulse ignored");
    check(!full.update(kPinsFull, 4000000, 4197) && !full.update(kPinsBothLow, 4500000, 4220),
          "both-low pins cannot confirm full");
    check(!full.update(kPinsFull, 15000000, 4200) && !full.update(kPinsCharging, 16000000, 4230),
          "second high-voltage pulse stays pending");
    check(full.update(kPinsFull, 25000000, 4197) && !full.pending(),
          "three high-voltage full pulses within 60s latch full");
    check(full.update(kPinsCharging, 50000000, 4230) && full.update(kPinsCharging, 999999999, 4070),
          "latched full holds across charging bounces until unplug");
    check(!full.update(kPinsIdle, 1000000000, 4070) && !full.confirmed && !full.pending(),
          "unplug clears latched full immediately");
    // 连续 2 秒报 10 同样锁存满电。
    check(!full.update(kPinsFull, 1001000000, 4197) && full.update(kPinsFull, 1001000000 + kFullConfirmUs, 4197),
          "continuous two-second full latches");
    check(!full.update(kPinsIdle, 1005000000, 4070) && !full.confirmed,
          "unplug clears continuous-confirmed full");
    // 超过 60 秒窗口的旧脉冲不累计到新窗口。
    check(!full.update(kPinsFull, 2000000000, 4200) && !full.update(kPinsCharging, 2001000000, 4227),
          "first pulse in old window");
    check(!full.update(kPinsFull, 2070000000, 4200) && !full.update(kPinsCharging, 2071000000, 4227),
          "window resets after 60 seconds");
    check(!full.update(kPinsFull, 2080000000, 4200),
          "second pulse in new window does not latch yet");

    ChargeEventLog charge_log{};
    charge_log.record({1, 4190, 99, ChargeEvent::pack(kPinsCharging, kStateCharging, false, false)});
    charge_log.record({2, 4200, 99, ChargeEvent::pack(kPinsCharging, kStateCharging, false, true)});
    check(charge_log.count == 1, "steady charge state deduplicated");
    charge_log.record({3, 4205, 99, ChargeEvent::pack(kPinsFull, kStateCharging, true, true)});
    charge_log.record({5, 4205, 100, ChargeEvent::pack(kPinsFull, kStateFull, false, false)});
    charge_log.record({8, 4200, kUnknownPercent, ChargeEvent::pack(kPinsBothLow, kStateCharging, false, true)});
    check(charge_log.count == 4 && charge_log.events[3].pins() == kPinsBothLow && !charge_log.events[3].has_percent(),
          "raw dual-pin and unknown percent preserved");
    for (unsigned s = 10; s < 50; ++s) {
        const uint8_t pins = (s & 1) ? kPinsCharging : kPinsFull;
        charge_log.record({s, 4200, 99, ChargeEvent::pack(pins, kStateCharging, pins == kPinsFull, true)});
    }
    check(charge_log.count == ChargeEventLog::kSlots, "charge event ring bounded");
    charge_log.record({1, 3900, 75, ChargeEvent::pack(kPinsIdle, kStateIdle, false, false)});
    check(charge_log.count == 1 && charge_log.events[0].pins() == kPinsIdle, "clock reset clears charge events");

    ChargeEstimate charge;
    check(charge.update(91, 10000000) == -1, "unknown charge origin stays unknown");
    charge.start(5, 1000000);
    const int64_t one_point_us = (int64_t(kCapacityMah) * 36000000 + kNetChargeLimitMa - 1) / kNetChargeLimitMa;
    check(charge.update(76, 11000000) == 5, "charging voltage cannot inflate shutdown charge at ten seconds");
    check(charge.update(91, 1000000 + one_point_us - 1) == 5, "fractional charge never rounds up");
    check(charge.update(91, 1000000 + one_point_us) == 6, "charge rises only after a full point");
    check(charge.update(4, 1000000 + 12 * one_point_us) == 6, "charging stays monotonic at low voltage");
    check(charge.update(97, 1000000 + 13 * one_point_us) == 7, "unused allowance cannot cause jumps");
    charge.start(90, 0);
    check(charge.update(100, 23LL * 60 * 1000000) == 93, "CV taper avoids jumping 90 to 99 in 23 minutes");
    charge.start(89, 0);
    check(charge.update(100, 20LL * 60 * 1000000) < 95, "crossing 90% switches to slower CV tier");
    charge.start(98, 0);
    check(charge.update(100, 100 * one_point_us) == 99, "only the charger can report full");

    DischargeFilter filter{};
    check(filter.update(3660, 1000000) == 3660, "first reading");
    check(filter.update(3636, 2000000) == 3660, "short dip smoothed");
    check(filter.update(3636, 302000000) == 3648, "five minute voltage response");
    check(filter.update(3700, 1) == 3700, "invalid RTC gap resets filter");

    BatteryHistory startup{};
    startup.record({1, 4164, kUnknownPercent, true});
    startup.record({240, 3555, 15, false});
    check(startup.points[0].mv == 4164 && startup.points[0].plugged && !startup.points[0].has_percent(),
          "unanchored charge retains voltage without inventing a percentage");
    check(!startup.discharging && startup.estimated_tenths_ma() < 0,
          "unknown charge is never a discharge baseline");

    BatteryHistory shutdown_skip{};
    shutdown_skip.record({15, 3501, 3, false});
    shutdown_skip.mark_shutdown();
    check(!shutdown_skip.has_shutdown, "voltage above shutdown threshold does not record shutdown");
    BatteryHistory shutdown{};
    shutdown.record({15, 3490, 3, false});
    shutdown.mark_shutdown();
    shutdown.record({120, 4125, 3, true});
    check(shutdown.has_shutdown && shutdown.last_shutdown.mv == 3490 && shutdown.last_shutdown.percent == 3,
          "charge in the same hour preserves shutdown confirmation");
    BatteryHistory replay{};
    replay.record({1, 4066, 83, false});
    replay.record({28, 4050, 83, false});
    replay.record({92, 4057, 83, false});
    replay.record({195, 4057, 83, false});
    replay.record({253, 4051, 83, false});
    check(!replay.discharging, "rapid samples cannot fill the baseline");
    replay.record({501, 4052, 83, false});
    check(replay.discharging && replay.baseline.mv == 4057 && replay.baseline.second == 195,
          "median rejects boot rebound");
    replay.record({7395, 3980, 75, false}, 3990);
    check(replay.estimated_tenths_ma() == 408, "fractional OCV uses filtered endpoint");
    replay.reset_trend();
    check(!replay.discharging && replay.count && replay.estimated_tenths_ma() < 0, "reset invalidates trend only");

    BatteryHistory history{};
    history.record({0, 4210, 100, false});
    history.record({61, 4200, 100, false});
    history.record({121, 4200, 100, false});
    history.record({181, 4200, 100, false});
    history.record({3601, 4040, 90, false});
    check(history.estimated_tenths_ma() < 0, "short sample window excluded");
    history.record({7321, 4160, 97, false});
    check(history.estimated_tenths_ma() < 0, "small percentage changes excluded");
    history.record({48 * 3600 + 121, 3670, 8, false});
    check(history.estimated_tenths_ma() == 228, "48 hour equivalent current");
    history.record({48 * 3600 + 122, 4000, 35, true});
    history.record({48 * 3600 + 123, 3880, 34, false});
    check(history.estimated_tenths_ma() < 0, "charge interrupts discharge even within one hour");
    for (unsigned hour = 49; hour <= 150; ++hour) {
        history.record({hour * 3600, 3700, 40, false});
        history.record({hour * 3600 + 30, 3700, 40, false});
        check(history.count <= BatteryHistory::kSlots, "history ring bounded");
    }
    check(history.count == 48 && history.points[history.start].second == 103 * 3600,
          "stale hours evicted and hourly sampling deduplicated");
    history.record({1, 4200, 100, true});
    check(history.count == 1 && !history.discharging, "clock reset drops old data");
}

void test_environment_filter()
{
    using namespace lumenfolio::environment;
    ThermalState state{};
    state.advance(1000000, true);
    check(state.heat == 0, "cold start has no accumulated heat");
    state.advance(181000000, false);
    check(std::abs(state.heat - 0.63212f) < 0.001f, "one thermal time constant");
    state.advance(361000000, false);
    check(std::abs(state.heat - 0.23254f) < 0.001f, "deep sleep cools retained state");
    check(ambient_humidity(25, 24, 99) == 100, "relative humidity saturates");
    Filter uncalibrated;
    uncalibrated.sample(1000000, 23, 50, 1, 0);
    check(uncalibrated.temperature == 23 && uncalibrated.humidity == 50, "no speculative heating correction");
    uncalibrated.sample(6000000, 24, 51, 1, 0);
    check(std::abs(uncalibrated.temperature - 23.341f) < 0.001f, "smooth a five-second step");
    Filter filter;
    check(filter.sample(1000000, 23, 50, 0), "accept cold sample");
    check(!filter.sample(2000000, NAN, 40, 0), "ignore invalid reading");
    filter.sample(1000000, 40, 75, 0);
    check(filter.temperature == 23 && filter.humidity == 50, "duplicate sample has zero weight");
    filter.sample(61000000, 24, 47.08f, 1, 1.0f);
    check(std::abs(filter.temperature - 23) < 0.01f &&
          std::abs(filter.humidity - 50) < 0.1f, "correct simulated 1C heating at constant vapor pressure");
    filter.sample(361000000, 27, 55, 0);
    check(std::abs(filter.temperature - 27) < 0.01f, "long sample interval follows room changes");
}

void test_frame_names()
{
    using namespace lumenfolio::storage;
    check(!valid_frame_name(nullptr), "null frame name");
    check(valid_frame_name("a.bin"), "short ASCII frame name");
    check(valid_frame_name("照片.bin"), "UTF-8 frame name");
    check(valid_frame_name("Mixed.BIN"), "case-insensitive bin suffix");

    std::string max_name;
    for (int i = 0; i < 30; ++i) max_name += "照";
    max_name += "a.bin";
    check(max_name.size() == 95 && valid_frame_name(max_name.c_str()), "95-byte UTF-8 name accepted");
    const std::string too_long = max_name.substr(0, 90) + "aa.bin";
    check(too_long.size() == 96 && !valid_frame_name(too_long.c_str()), "96-byte name rejected");

    const char *invalid[] = {
        ".bin", "a.txt", " a.bin", ".a.bin", "a .bin", "a..bin", "a/b.bin", "a\\b.bin",
        "a:b.bin", "a*b.bin", "a?b.bin", "a\"b.bin", "a<b.bin", "a>b.bin", "a|b.bin",
        "CON.bin", "con.photo.bin", "NUL.bin", "COM1.bin", "lpt9.anything.bin",
    };
    for (const char *name : invalid) {
        check(!valid_frame_name(name), name);
    }
    const char control[] = {'a', '\x1f', 'b', '.', 'b', 'i', 'n', '\0'};
    const char bad_utf8[] = {'a', '\xc0', '\xaf', '.', 'b', 'i', 'n', '\0'};
    const char truncated_utf8[] = {'a', '\xe7', '\x85', '.', 'b', 'i', 'n', '\0'};
    const char c1_control_utf8[] = {'a', '\xc2', '\x85', '.', 'b', 'i', 'n', '\0'};
    check(!valid_frame_name(control), "control byte rejected");
    check(!valid_frame_name(bad_utf8), "UTF-8 overlong rejected");
    check(!valid_frame_name(truncated_utf8), "truncated UTF-8 rejected");
    check(!valid_frame_name(c1_control_utf8), "UTF-8 C1 control rejected");

    check(same_name("Photo.BIN", "photo.bin"), "ASCII case fold");
    check(!same_name("É.bin", "é.bin"), "non-ASCII bytes remain exact");
    check(system_component_name("weather.bin"), "weather protected");
    check(system_component_name("WEATHER.BIN"), "weather case variant protected");
    check(system_component_name("LF-calendar.bin"), "calendar protected");
    check(system_component_name("LF-memo-1234567890123.bin"), "memo variant protected");
    check(system_component_name("lf-countdown-1234567890123.bin"), "countdown variant protected");
    check(!system_component_name("holiday.bin"), "ordinary photo name");
}

void test_reset_classification()
{
    using namespace lumenfolio::storage;
    check(classify_reset_entry("notes.txt", true, true, ResetTailKind::none) == ResetEntryKind::unrelated,
          "non-bin remains unrelated");
    check(classify_reset_entry("photo.bin", false, true, ResetTailKind::none) == ResetEntryKind::uncertain,
          "directory named .bin preserved");
    check(classify_reset_entry("photo.bin", true, false, ResetTailKind::none) == ResetEntryKind::uncertain,
          "invalid frame preserved");
    check(classify_reset_entry("photo.bin", true, true, ResetTailKind::none) == ResetEntryKind::ordinary_photo,
          "plain valid photo removable");
    check(classify_reset_entry("photo.bin", true, true, ResetTailKind::thumbnail) ==
              ResetEntryKind::ordinary_photo,
          "photo with valid embedded thumbnail removable");
    check(classify_reset_entry("photo.bin", true, true, ResetTailKind::unknown) == ResetEntryKind::uncertain,
          "unknown trailing area preserved");
    check(classify_reset_entry("renamed.bin", true, true, ResetTailKind::component) ==
              ResetEntryKind::component,
          "content-detected component preserved");
    check(classify_reset_entry("weather.bin", true, true, ResetTailKind::none) == ResetEntryKind::component,
          "weather component preserved");
    check(classify_reset_entry("weather.bin", true, true, ResetTailKind::thumbnail) ==
              ResetEntryKind::component,
          "weather with tail preserved");
    check(classify_reset_entry("weather.bin", true, true, ResetTailKind::unknown) == ResetEntryKind::uncertain,
          "malformed weather preserved as uncertain");
    check(classify_reset_entry("weather.bin", true, false, ResetTailKind::none) == ResetEntryKind::uncertain,
          "invalid weather frame preserved");
    check(classify_reset_entry("LF-calendar.bin", true, true, ResetTailKind::none) == ResetEntryKind::component,
          "LF component name protected even without tail");
}

void test_nvs_policy()
{
    using lumenfolio::storage::reset_nvs_entry;
    check(reset_nvs_entry("nimble_bond", "peer_sec_0", false), "BLE bond cleared");
    check(reset_nvs_entry("nimble_bond", "our_sec_0", false), "BLE local security cleared");
    check(reset_nvs_entry("nimble_bond", "cccd_sec_0", false), "BLE CCCD cleared");
    check(reset_nvs_entry("nimble_bond", "csfc_sec_0", false), "BLE CSFC cleared");
    check(reset_nvs_entry("nimble_bond", "ead_sec_0", false), "BLE encrypted adv data cleared");
    check(reset_nvs_entry("nimble_bond", "p_dev_rec_0", false), "BLE peer record cleared");
    check(reset_nvs_entry("nimble_bond", "rpa_rec_0", false), "BLE RPA record cleared");
    check(!reset_nvs_entry("nimble_bond", "local_irk_0", false), "BLE local IRK preserved");
    check(!reset_nvs_entry("nimble_bond", "local_irk_1", true), "BLE local IRK preserved for low power");
    check(!reset_nvs_entry("nimble_bond", "peer_sec_x", false), "malformed BLE peer key preserved");
    check(!reset_nvs_entry("nimble_bond", "peer_sec_", false), "empty BLE suffix preserved");
    check(!reset_nvs_entry("nimble_bond", "vendor_future", false), "unknown BLE key preserved");
    check(!reset_nvs_entry("qweather", "jwt", false), "weather credential preserved");
    check(!reset_nvs_entry("qweather", "unknown", false), "unknown weather key preserved");
    check(reset_nvs_entry("wifi", "ssid", false), "Wi-Fi SSID cleared");
    check(reset_nvs_entry("wifi", "password", false), "Wi-Fi password cleared");
    check(reset_nvs_entry("wifi", "standby", false), "BLE standby cleared");
    check(!reset_nvs_entry("wifi", "future_setting", false), "unknown Wi-Fi setting preserved");
    check(reset_nvs_entry("power", "frame_v1", false), "display restore reference cleared");
    check(reset_nvs_entry("power", "shut_scr", false), "normal screen marker cleared");
    check(!reset_nvs_entry("power", "shut_scr", true), "low-power screen marker preserved");
    check(!reset_nvs_entry("power", "chg_drop_mv", false), "battery calibration preserved");
    check(reset_nvs_entry("nvs.net80211", "sta.ssid", false), "Wi-Fi driver user copy cleared");
    check(!reset_nvs_entry("nvs.net80211", "ap.ssid", false), "unrelated driver key preserved");
}

void test_widget_tail()
{
    using namespace lumenfolio::storage;
    const std::string json = R"({"kind":"memo","title":"t","body":"b"})";
    std::vector<uint8_t> tail(kWidgetPrefix + json.size(), 0);
    std::memcpy(tail.data(), "LFW1", 4);
    std::memcpy(tail.data() + kWidgetPrefix, json.data(), json.size());
    check(has_component_magic(tail.data(), tail.size()), "LFW1 magic detected");
    check(widget_payload_valid(tail.data(), tail.size()), "valid widget payload accepted");

    tail[kWidgetPrefix + 1] = 'x';
    check(!widget_payload_valid(tail.data(), tail.size()), "malformed widget payload rejected");
    std::memcpy(tail.data(), "LFW9", 4);
    check(!has_component_magic(tail.data(), tail.size()), "unknown component generation rejected");
    check(!widget_payload_valid(tail.data(), tail.size()), "unknown component generation cannot classify photo");

    const std::string calendar_json = R"({"kind":"calendar","title":"t","body":"b"})";
    std::vector<uint8_t> calendar(kCalHeaderBytes + kCalDayBytes + calendar_json.size(), 0);
    std::memcpy(calendar.data(), "LFW2", 4);
    uint8_t *calendar_header = calendar.data() + kWidgetPrefix + kCalAtlasBytes + kCalQuotesBytes;
    calendar_header[0] = 0x89;
    calendar_header[1] = 0x4e;
    calendar_header[2] = 1;
    calendar_header[3] = 0;
    std::memcpy(calendar.data() + kCalHeaderBytes + kCalDayBytes, calendar_json.data(), calendar_json.size());
    check(widget_payload_valid(calendar.data(), calendar.size()), "valid LFW2 calendar payload accepted");

    const std::string countdown_json = R"({"kind":"countdown","title":"t","body":"b","target":100})";
    std::vector<uint8_t> countdown(kAnnivPrefixBytes + countdown_json.size(), 0);
    std::memcpy(countdown.data(), "LFW3", 4);
    std::memcpy(countdown.data() + kAnnivPrefixBytes, countdown_json.data(), countdown_json.size());
    check(widget_payload_valid(countdown.data(), countdown.size()), "valid LFW3 countdown payload accepted");
}

void test_playlist_reset_json()
{
    using namespace lumenfolio::storage;
    const char *input =
        R"({"enabled":true,"minutes":15,"order":["old.bin","weather.bin"],"photos":{"old.bin":{"enabled":false,"minutes":5}},"weather":{"enabled":true,"minutes":90,"hours":24,"latitude":10.5,"longitude":20.25,"province":"江苏省","city":"苏州市","name":"姑苏区","city_bitmap_crc":12345,"extra":"kept"},"custom":{"value":7}})";
    size_t length = 0;
    char *output = build_playlist_reset_json(input, std::strlen(input), length);
    check(output != nullptr && length == std::strlen(output), "reset JSON built");
    cJSON *root = output ? cJSON_ParseWithLength(output, length + 1) : nullptr;
    check(cJSON_IsObject(root), "reset JSON parses to object");
    const cJSON *enabled = cJSON_GetObjectItemCaseSensitive(root, "enabled");
    const cJSON *minutes = cJSON_GetObjectItemCaseSensitive(root, "minutes");
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(root, "order");
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    const cJSON *weather = cJSON_GetObjectItemCaseSensitive(root, "weather");
    const cJSON *custom = cJSON_GetObjectItemCaseSensitive(root, "custom");
    const cJSON *extra = weather ? cJSON_GetObjectItemCaseSensitive(weather, "extra") : nullptr;
    check(cJSON_IsFalse(enabled), "slideshow disabled");
    check(cJSON_IsNumber(minutes) && minutes->valueint == 60, "slideshow default duration");
    check(order == nullptr, "custom order cleared");
    check(cJSON_IsObject(photos) && photos->child == nullptr, "photo rules cleared");
    check(cJSON_IsObject(weather), "weather defaults present");
    check(weather && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(weather, "enabled")),
          "weather disabled");
    const cJSON *weather_minutes = weather ? cJSON_GetObjectItemCaseSensitive(weather, "minutes") : nullptr;
    const cJSON *weather_hours = weather ? cJSON_GetObjectItemCaseSensitive(weather, "hours") : nullptr;
    const cJSON *lat = weather ? cJSON_GetObjectItemCaseSensitive(weather, "latitude") : nullptr;
    const cJSON *lon = weather ? cJSON_GetObjectItemCaseSensitive(weather, "longitude") : nullptr;
    const cJSON *location_configured =
        weather ? cJSON_GetObjectItemCaseSensitive(weather, "location_configured") : nullptr;
    const cJSON *province = weather ? cJSON_GetObjectItemCaseSensitive(weather, "province") : nullptr;
    const cJSON *city = weather ? cJSON_GetObjectItemCaseSensitive(weather, "city") : nullptr;
    const cJSON *place_name = weather ? cJSON_GetObjectItemCaseSensitive(weather, "name") : nullptr;
    const cJSON *bitmap_crc =
        weather ? cJSON_GetObjectItemCaseSensitive(weather, "city_bitmap_crc") : nullptr;
    check(cJSON_IsNumber(weather_minutes) && weather_minutes->valueint == 30, "weather default duration");
    check(cJSON_IsNumber(weather_hours) && weather_hours->valueint == 12, "weather default hours");
    check(lat == nullptr && lon == nullptr, "weather coordinates cleared on reset");
    check(province == nullptr && city == nullptr && place_name == nullptr && bitmap_crc == nullptr,
          "weather city display fields and label reference cleared on reset");
    check(cJSON_IsFalse(location_configured), "weather location explicitly unconfigured");
    check(cJSON_IsString(extra) && std::strcmp(extra->valuestring, "kept") == 0,
          "unknown weather extension preserved");
    check(cJSON_IsObject(custom) && cJSON_GetObjectItemCaseSensitive(custom, "value")->valueint == 7,
          "unknown playlist extension preserved");
    cJSON_Delete(root);
    free_playlist_reset_json(output);

    size_t default_length = 0;
    char *defaults = build_playlist_reset_json(nullptr, 0, default_length);
    check(defaults != nullptr && default_length > 0, "default JSON works without existing file");
    free_playlist_reset_json(defaults);

    const char *duplicates =
        R"({"enabled":true,"enabled":true,"minutes":15,"minutes":5,"order":["old.bin"],"order":["new.bin"],"photos":{"old.bin":{"enabled":false}},"photos":{},"weather":{"enabled":true,"enabled":true,"minutes":90,"hours":24,"latitude":1,"longitude":2,"extra":"kept"},"weather":{"enabled":false}})";
    size_t duplicate_length = 0;
    char *deduplicated =
        build_playlist_reset_json(duplicates, std::strlen(duplicates), duplicate_length);
    cJSON *duplicate_root =
        deduplicated ? cJSON_ParseWithLength(deduplicated, duplicate_length + 1) : nullptr;
    auto count_key = [](const cJSON *object, const char *key) {
        int count = 0;
        for (const cJSON *item = object ? object->child : nullptr; item != nullptr; item = item->next) {
            if (item->string != nullptr && std::strcmp(item->string, key) == 0) ++count;
        }
        return count;
    };
    check(count_key(duplicate_root, "enabled") == 1, "duplicate slideshow switch normalized");
    check(count_key(duplicate_root, "minutes") == 1, "duplicate slideshow duration normalized");
    check(count_key(duplicate_root, "order") == 0, "duplicate order arrays removed");
    check(count_key(duplicate_root, "photos") == 1, "duplicate photo tables normalized");
    check(count_key(duplicate_root, "weather") == 1, "duplicate weather objects normalized");
    const cJSON *duplicate_weather =
        duplicate_root ? cJSON_GetObjectItemCaseSensitive(duplicate_root, "weather") : nullptr;
    check(count_key(duplicate_weather, "enabled") == 1, "duplicate weather switch normalized");
    const cJSON *duplicate_extra =
        duplicate_weather ? cJSON_GetObjectItemCaseSensitive(duplicate_weather, "extra") : nullptr;
    check(cJSON_IsString(duplicate_extra) && std::strcmp(duplicate_extra->valuestring, "kept") == 0,
          "duplicate weather keeps unknown extension");
    cJSON_Delete(duplicate_root);
    free_playlist_reset_json(deduplicated);
}

std::vector<uint8_t> minimal_frame(const char *tail, size_t tail_size, bool raw = false)
{
    const size_t frame_bytes = raw ? EPD_FRAME_RAW_HEADER_BYTES + EPD_FRAME_PIXEL_BYTES : 24;
    std::vector<uint8_t> frame(frame_bytes + tail_size, 0);
    std::memcpy(frame.data(), raw ? "EPD1" : "EPD2", 4);
    frame[8] = static_cast<uint8_t>(EPD_FRAME_WIDTH & 0xff);
    frame[9] = static_cast<uint8_t>(EPD_FRAME_WIDTH >> 8);
    frame[10] = static_cast<uint8_t>(EPD_FRAME_HEIGHT & 0xff);
    frame[11] = static_cast<uint8_t>(EPD_FRAME_HEIGHT >> 8);
    if (!raw) {
        const size_t payload = frame_bytes - EPD_FRAME_ZLIB_HEADER_BYTES;
        frame[12] = static_cast<uint8_t>(payload & 0xff);
        frame[13] = static_cast<uint8_t>((payload >> 8) & 0xff);
    } else {
        std::memset(frame.data() + EPD_FRAME_RAW_HEADER_BYTES, 0x23, EPD_FRAME_PIXEL_BYTES);
    }
    if (tail != nullptr && tail_size != 0) {
        std::memcpy(frame.data() + frame_bytes, tail, tail_size);
    }
    return frame;
}

std::vector<uint8_t> widget_frame(WidgetKind kind, const char *version, const std::string &json)
{
    std::vector<uint8_t> tail;
    if (std::strcmp(version, "LFW3") == 0) {
        tail.resize(kAnnivPrefixBytes + json.size(), 0);
    } else if (std::strcmp(version, "LFW2") == 0) {
        tail.resize(kCalHeaderBytes + kCalDayBytes + json.size(), 0);
        uint8_t *header = tail.data() + kWidgetPrefix + kCalAtlasBytes + kCalQuotesBytes;
        header[0] = 0x89;
        header[1] = 0x4e;
        header[2] = 1;
        header[3] = 0;
    } else {
        tail.resize(kWidgetPrefix + json.size(), 0);
    }
    (void)kind;
    std::memcpy(tail.data(), version, 4);
    const size_t offset = std::strcmp(version, "LFW3") == 0
                              ? kAnnivPrefixBytes
                              : (std::strcmp(version, "LFW2") == 0 ? kCalHeaderBytes + kCalDayBytes
                                                                   : kWidgetPrefix);
    std::memcpy(tail.data() + offset, json.data(), json.size());
    for (size_t index = 4; index < offset && index < kWidgetPrefix; ++index) tail[index] = 0x5a;
    return minimal_frame(reinterpret_cast<const char *>(tail.data()), tail.size());
}

void test_template_payloads_and_weather_policy()
{
    check(!weather_location_valid({}), "default weather has no valid location");
    WeatherOptions explicit_default;
    explicit_default.location_configured = true;
    explicit_default.latitude = 39.12;
    explicit_default.longitude = 117.20;
    check(weather_location_valid(explicit_default),
          "explicitly confirmed legacy default coordinates remain valid");
    check(weather_cache_matches(explicit_default, 39.12, 117.20, 12),
          "matching cache accepted for confirmed coordinates");
    check(!weather_cache_matches(explicit_default, 39.13, 117.20, 12),
          "cache from another coordinate rejected");
    check(!weather_cache_matches(explicit_default, 39.12, 117.20, 6),
          "cache for another forecast duration rejected");
    WeatherOptions changed = explicit_default;
    changed.latitude = 31.0;
    check(weather_snapshot_options_changed(explicit_default, changed),
          "coordinate change invalidates snapshot");

    WeatherOptions with_city = explicit_default;
    weather_place_text_copy(with_city.province, sizeof(with_city.province), "江苏省");
    weather_place_text_copy(with_city.city, sizeof(with_city.city), "苏州市");
    with_city.city_bitmap_crc = 2468;
    check(weather_cache_matches(with_city, 39.12, 117.20, 12, "苏州市", 2468),
          "matching city label accepted for cache");
    check(!weather_cache_matches(with_city, 39.12, 117.20, 12, "北京市", 2468),
          "cache from another city name rejected");
    check(!weather_cache_matches(with_city, 39.12, 117.20, 12, "苏州市", 1357),
          "cache from another city label bitmap rejected");
    WeatherOptions relabeled = with_city;
    relabeled.city_bitmap_crc = 1357;
    check(weather_snapshot_options_changed(with_city, relabeled),
          "city label bitmap change invalidates snapshot");

    auto weather = minimal_frame(nullptr, 0);
    std::vector<uint8_t> output(kBlankComponentMaxBytes);
    size_t output_size = 0;
    check(build_blank_component(weather.data(), weather.size(), "weather.bin", output.data(),
                                output.size(), output_size),
          "weather blank template builds");
    check(output_size == kBlankEpdFrameBytes && is_blank_epd1(output.data(), output_size),
          "weather output is canonical blank EPD1");

    auto frameless_memo = minimal_frame(nullptr, 0);
    check(build_blank_component(frameless_memo.data(), frameless_memo.size(), "LF-memo-123.bin",
                                output.data(), output.size(), output_size),
          "legacy named widget without tail gets a blank template");

    const char *memo_json = R"({"kind":"memo","title":"private","body":"secret"})";
    auto memo = widget_frame(WidgetKind::memo, "LFW1", memo_json);
    output.assign(kBlankComponentMaxBytes, 0xa5);
    check(build_blank_component(memo.data(), memo.size(), "LF-memo-1234567890123.bin",
                                output.data(), output.size(), output_size),
          "memo blank template builds");
    WidgetPayloadInfo info;
    check(widget_payload_inspect(output.data() + kBlankEpdFrameBytes, output_size - kBlankEpdFrameBytes,
                                 &info) &&
              info.version == 1 && info.kind == WidgetKind::memo && !info.user_data,
          "memo blank keeps LFW1 and clears user fields");
    bool digits_preserved = true;
    for (size_t index = 4; index < kWidgetPrefix; ++index) {
        if (output[kBlankEpdFrameBytes + index] != 0x5a) {
            digits_preserved = false;
            break;
        }
    }
    check(digits_preserved, "memo fixed digit asset preserved");
    const char needle[] = "private";
    check(std::search(output.begin() + kBlankEpdFrameBytes, output.begin() + output_size,
                      needle, needle + sizeof(needle) - 1) == output.begin() + output_size,
          "memo user title removed");

    const char *calendar_json = R"({"kind":"calendar","title":"title","body":"body"})";
    auto calendar = widget_frame(WidgetKind::calendar, "LFW2", calendar_json);
    check(build_blank_component(calendar.data(), calendar.size(), "LF-calendar.bin", output.data(),
                                output.size(), output_size),
          "calendar blank template builds");
    check(widget_payload_inspect(output.data() + kBlankEpdFrameBytes, output_size - kBlankEpdFrameBytes,
                                 &info) &&
              info.version == 2 && info.kind == WidgetKind::calendar && !info.user_data,
          "calendar blank keeps LFW2 and clears user fields");
    const uint8_t *day_header =
        output.data() + kBlankEpdFrameBytes + kWidgetPrefix + kCalAtlasBytes + kCalQuotesBytes;
    check(day_header[0] == 0x79 && day_header[1] == 0x4e && day_header[2] == 1 && day_header[3] == 0,
          "calendar blank keeps one-day fixed asset frame");

    const char *countdown_json =
        R"({"kind":"countdown","title":"title","body":"body","target":21000})";
    auto countdown = widget_frame(WidgetKind::countdown, "LFW3", countdown_json);
    check(build_blank_component(countdown.data(), countdown.size(), "LF-countdown-1234567890123.bin",
                                output.data(), output.size(), output_size),
          "countdown blank template builds");
    check(widget_payload_inspect(output.data() + kBlankEpdFrameBytes, output_size - kBlankEpdFrameBytes,
                                 &info) &&
              info.version == 3 && info.kind == WidgetKind::countdown && !info.user_data,
          "countdown blank keeps LFW3 and clears user fields");
    bool header_cleared = true;
    for (size_t index = kWidgetPrefix; index < kAnnivPrefixBytes; ++index) {
        if (output[kBlankEpdFrameBytes + index] != 0) {
            header_cleared = false;
            break;
        }
    }
    check(header_cleared, "countdown personal header bitmaps cleared");
}

void test_weather_city_label_and_text()
{
    char text[kWeatherPlaceTextBytes] = {};
    check(weather_place_text_copy(text, sizeof(text), "  苏州市  ") &&
              std::strcmp(text, "苏州市") == 0,
          "Chinese city text trims ASCII spaces");
    check(!weather_place_text_copy(text, sizeof(text), "苏州\n市"),
          "control character in city text rejected");
    check(!weather_place_text_copy(text, sizeof(text), "\xff"),
          "invalid UTF-8 city text rejected");
    check(!weather_place_text_copy(text, sizeof(text),
                                   "一个超过四十七字节的非常非常非常非常非常非常非常非常长的城市名称"),
          "oversized city text rejected");

    std::string hex(kWeatherCityBitmapHexBytes, 'a');
    for (size_t index = 1; index < hex.size(); index += 2) hex[index] = '5';
    std::vector<uint8_t> bitmap(kWeatherCityBitmapBytes, 0);
    uint32_t crc = 0;
    check(weather_city_bitmap_decode(hex.c_str(), bitmap.data(), bitmap.size(), crc),
          "city label bitmap decoded");
    check(crc != 0 && crc == weather_city_bitmap_crc(bitmap.data(), bitmap.size()),
          "city label checksum matches decoded pixels");
    check(bitmap[0] == 0xa5 && bitmap[bitmap.size() - 1] == 0xa5,
          "city label packs high bit on the left");
    hex[17] = 'z';
    check(!weather_city_bitmap_decode(hex.c_str(), bitmap.data(), bitmap.size(), crc),
          "invalid hex in city label rejected");
    hex[17] = 'a';
    hex.pop_back();
    check(!weather_city_bitmap_decode(hex.c_str(), bitmap.data(), bitmap.size(), crc),
          "truncated city label rejected");
}

}  // namespace

int main()
{
    constexpr auto check_low = [] {
        using namespace lumenfolio::power;
        LowBatteryCheck low;
        low.observe(3500, false, true, 1000);
        low.observe(3490, false, true, 1000000);
        if (low.strikes != 1) return false;
        low.observe(3500, false, false, 3000000);
        if (low.strikes != 1) return false;
        low.observe(3500, false, true, 4000000);
        if (low.strikes != 2) return false;
        low.observe(3501, false, true, 4500000);
        if (low.strikes != 0) return false;
        low.observe(3480, false, true, 5000000);
        low.observe(3480, true, false, 6000000);
        return low.strikes == 0 &&
               classify(3500, 10, false, false, true) == Level::shutdown &&
               classify(3501, 3, false, false, true) == Level::protect &&
               classify(3730, 20, false, false, true) == Level::protect &&
               classify(3740, 21, false, false, true) == Level::normal;
    };
    static_assert(check_low());
    test_startup_check();
    test_key_hold();
    test_charge_edges();
    test_link_power();
    test_battery_history();
    test_environment_filter();
    test_frame_names();
    test_reset_classification();
    test_nvs_policy();
    test_widget_tail();
    test_playlist_reset_json();
    test_template_payloads_and_weather_policy();
    test_weather_city_label_and_text();
    if (failures != 0) {
        std::fprintf(stderr, "%d storage policy test(s) failed\n", failures);
        return 1;
    }
    std::puts("storage policy tests passed");
    return 0;
}
