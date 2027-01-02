#include "host_storage/shim.h"

#include <algorithm>
#include <cctype>
#include <climits>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <filesystem>
#include <fstream>
#include <set>
#include <string>
#include <string_view>
#include <vector>

#include <windows.h>

#include "board_sd.h"
#include "board_sleep.h"
#include "cJSON.h"
#include "display_reference.h"
#include "display_batch.h"
#include "embedded_frame.h"
#include "epd_frame.h"
#include "factory_reset.cpp"
#include "playlist.h"
#include "reset_marker.h"
#include "storage_name.h"
#include "storage_reset_policy.h"
#include "widget.h"
#include "template_payload.h"

namespace fs = std::filesystem;

namespace {

std::string current_reset_target()
{
    return std::to_string(board_sd_serial()) + "/" +
           std::to_string(app_usb_revision()) + "/" +
           std::to_string(app_storage_generation());
}

esp_err_t reset_current_card(bool preserve, ResetApplyResult &result)
{
    const auto target = current_reset_target();
    return apply_factory_reset(target.c_str(), preserve, result);
}

int failures = 0;
fs::path root_path;
int checks = 0;

struct CardPair {
    board_sd_card_id first;
    board_sd_card_id second;
};

board_sd_card_id make_card(uint32_t serial, uint32_t mfg, const char *name, uint32_t date)
{
    board_sd_card_id card = {};
    card.mfg_id = mfg;
    card.oem_id = 0x534d;
    std::strncpy(card.name, name, sizeof(card.name) - 1);
    card.revision = 0x10;
    card.serial = serial;
    card.date = date;
    return card;
}

const CardPair kCards = {
    make_card(0x11223344, 0x03, "SD4GB", 0x018b),
    make_card(0x55667788, 0x03, "SD4GB", 0x018b),
};

std::wstring utf8_to_wide(const std::string &text)
{
    if (text.empty()) return {};
    const int length = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(),
                                           static_cast<int>(text.size()), nullptr, 0);
    if (length <= 0) return {};
    std::wstring result(static_cast<size_t>(length), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, text.data(), static_cast<int>(text.size()),
                        result.data(), length);
    return result;
}

std::string wide_to_utf8(const std::wstring &text)
{
    if (text.empty()) return {};
    const int length = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                                           nullptr, 0, nullptr, nullptr);
    if (length <= 0) return {};
    std::string result(static_cast<size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), result.data(),
                        length, nullptr, nullptr);
    return result;
}

fs::path from_utf8(const std::string &text)
{
    return fs::path(utf8_to_wide(text));
}

void check(bool condition, const std::string &label)
{
    ++checks;
    if (condition) return;
    ++failures;
    std::fprintf(stderr, "FAIL: %s\n", label.c_str());
}

std::string lower_ascii(std::string value)
{
    for (char &ch : value) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
    return value;
}

fs::path test_path(const std::string &relative)
{
    return root_path / from_utf8(relative);
}

void write_bytes(const fs::path &path, const std::vector<uint8_t> &bytes)
{
    fs::create_directories(path.parent_path());
    std::ofstream stream(path, std::ios::binary | std::ios::trunc);
    if (!bytes.empty()) stream.write(reinterpret_cast<const char *>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
}

void write_text(const fs::path &path, const std::string &text)
{
    fs::create_directories(path.parent_path());
    std::ofstream stream(path, std::ios::binary | std::ios::trunc);
    stream.write(text.data(), static_cast<std::streamsize>(text.size()));
}

std::vector<uint8_t> read_bytes(const fs::path &path)
{
    std::ifstream stream(path, std::ios::binary);
    return std::vector<uint8_t>((std::istreambuf_iterator<char>(stream)), std::istreambuf_iterator<char>());
}

std::string read_text(const fs::path &path)
{
    const auto bytes = read_bytes(path);
    return std::string(bytes.begin(), bytes.end());
}

std::vector<std::string> directory_names(const fs::path &directory)
{
    std::vector<std::string> names;
    if (!fs::exists(directory)) return names;
    for (const auto &entry : fs::directory_iterator(directory)) {
        names.push_back(wide_to_utf8(entry.path().filename().wstring()));
    }
    std::sort(names.begin(), names.end());
    return names;
}

bool has_exact_name(const fs::path &directory, const std::string &name)
{
    const auto names = directory_names(directory);
    return std::find(names.begin(), names.end(), name) != names.end();
}

bool has_frame_anywhere(const std::string &name)
{
    return fs::exists(test_path("image/" + name)) || fs::exists(test_path("LumenFolio/" + name)) ||
           fs::exists(test_path(name));
}

std::vector<uint8_t> photo_frame(size_t payload_bytes = 8)
{
    std::vector<uint8_t> frame(EPD_FRAME_ZLIB_HEADER_BYTES + payload_bytes, 0);
    std::memcpy(frame.data(), "EPD2", 4);
    frame[8] = static_cast<uint8_t>(EPD_FRAME_WIDTH & 0xff);
    frame[9] = static_cast<uint8_t>(EPD_FRAME_WIDTH >> 8);
    frame[10] = static_cast<uint8_t>(EPD_FRAME_HEIGHT & 0xff);
    frame[11] = static_cast<uint8_t>(EPD_FRAME_HEIGHT >> 8);
    frame[12] = static_cast<uint8_t>(payload_bytes & 0xff);
    frame[13] = static_cast<uint8_t>((payload_bytes >> 8) & 0xff);
    frame[14] = static_cast<uint8_t>((payload_bytes >> 16) & 0xff);
    frame[15] = static_cast<uint8_t>((payload_bytes >> 24) & 0xff);
    for (size_t index = EPD_FRAME_ZLIB_HEADER_BYTES; index < frame.size(); ++index) {
        frame[index] = static_cast<uint8_t>(index);
    }
    return frame;
}

std::vector<uint8_t> component_photo_frame(
    const std::string &json = R"({"kind":"memo","title":"t","body":"b"})")
{
    auto frame = photo_frame();
    const size_t old_size = frame.size();
    frame.resize(old_size + kWidgetPrefix + json.size(), 0);
    std::memcpy(frame.data() + old_size, "LFW1", 4);
    std::memcpy(frame.data() + old_size + kWidgetPrefix, json.data(), json.size());
    return frame;
}

std::optional<std::string> persisted_display_name()
{
    const auto bytes = hostNvsGet("power", "frame_v1");
    if (!bytes || bytes->size() != sizeof(lumenfolio::storage::FrameReference)) return std::nullopt;
    lumenfolio::storage::FrameReference reference = {};
    std::memcpy(&reference, bytes->data(), sizeof(reference));
    return std::string(reference.name);
}

void set_display_reference(uint32_t card_serial, const std::string &name)
{
    lumenfolio::storage::FrameReference reference = {};
    reference.card = card_serial;
    reference.index = 3;
    strlcpy(reference.name, name.c_str(), sizeof(reference.name));
    hostNvsPutBlob("power", "frame_v1", &reference, sizeof(reference));
}

class Fixture {
public:
    explicit Fixture(const board_sd_card_id &card = kCards.first)
    {
        playlist_reset_restore_state();
        board_sd_test_clear_card();
        hostResetNvs();
        hostClearFaults();
        hostClearEvents();
        hostResetHttp();
        hostResetAppState();
        std::error_code error;
        fs::remove_all(root_path, error);
        fs::create_directories(test_path("LumenFolio"));
        board_sd_test_set_card_identity(card);
        hostNvsPutU8("power", "chg_drop_mv", 140);
    }

    ~Fixture()
    {
        board_sd_test_clear_card();
    }
};

void load_playlist(bool load_saved = true)
{
    playlist_reset_restore_state();
    check(playlist_init(load_saved) == ESP_OK, "playlist_init succeeds");
}

void write_playlist(const std::string &json)
{
    write_text(test_path("LumenFolio/playlist.json"), json);
}

cJSON *parse_playlist()
{
    const std::string text = read_text(test_path("LumenFolio/playlist.json"));
    cJSON *root = cJSON_ParseWithOpts(text.c_str(), nullptr, true);
    check(cJSON_IsObject(root), "playlist.json parses");
    return root;
}

bool order_has(const cJSON *root, const std::string &name)
{
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(root, "order");
    if (!cJSON_IsArray(order)) return false;
    const cJSON *item = nullptr;
    cJSON_ArrayForEach(item, order) {
        if (cJSON_IsString(item) && std::strcmp(item->valuestring, name.c_str()) == 0) return true;
    }
    return false;
}

int order_count(const cJSON *root)
{
    const cJSON *order = cJSON_GetObjectItemCaseSensitive(root, "order");
    if (!cJSON_IsArray(order)) return 0;
    int count = 0;
    const cJSON *item = nullptr;
    cJSON_ArrayForEach(item, order) {
        (void)item;
        ++count;
    }
    return count;
}

bool photos_has_name(const cJSON *root, const std::string &name)
{
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    if (!cJSON_IsObject(photos)) return false;
    const cJSON *item = nullptr;
    cJSON_ArrayForEach(item, photos) {
        if (item->string != nullptr && lumenfolio::storage::same_name(item->string, name.c_str())) return true;
    }
    return false;
}

int photos_matching_count(const cJSON *root, const std::string &name)
{
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    if (!cJSON_IsObject(photos)) return 0;
    int count = 0;
    const cJSON *item = nullptr;
    cJSON_ArrayForEach(item, photos) {
        if (item->string != nullptr && lumenfolio::storage::same_name(item->string, name.c_str())) ++count;
    }
    return count;
}

int photos_count(const cJSON *root)
{
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    if (!cJSON_IsObject(photos)) return 0;
    int count = 0;
    const cJSON *item = nullptr;
    cJSON_ArrayForEach(item, photos) {
        (void)item;
        ++count;
    }
    return count;
}

void write_rename_fixture(const std::string &name = "old.bin", bool case_variant = false)
{
    write_bytes(test_path(name), photo_frame());
    const std::string playlist =
        std::string(R"({"enabled":true,"minutes":10,"order":[")") + name +
        R"(","weather.bin"],"photos":{")" + name +
        R"(":{"enabled":false,"minutes":5},"weather.bin":{"enabled":true,"minutes":15}},"weather":{"enabled":true,"minutes":15,"hours":12,"latitude":39.12,"longitude":117.20},"custom":{"kept":7}})";
    write_playlist(playlist);
    set_display_reference(kCards.first.serial, name);
    load_playlist(true);
    if (case_variant) playlist_reset_restore_state();
}

void verify_rename_references(const std::string &old_name, const std::string &new_name,
                              int expected_minutes = 5, bool expected_enabled = false)
{
    cJSON *root = parse_playlist();
    check(order_has(root, new_name), "order uses new exact name");
    check(!order_has(root, old_name) || old_name == new_name, "order has no old exact name");
    check(order_count(root) == 2, "order keeps weather entry without duplicates");
    check(photos_has_name(root, new_name) && photos_matching_count(root, new_name) == 1,
          "photo rule has one new-name entry");
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    check(old_name == new_name || cJSON_GetObjectItemCaseSensitive(photos, old_name.c_str()) == nullptr,
          "photo rule has no old exact name");
    const cJSON *rule = photos ? cJSON_GetObjectItemCaseSensitive(photos, new_name.c_str()) : nullptr;
    const cJSON *enabled = rule ? cJSON_GetObjectItemCaseSensitive(rule, "enabled") : nullptr;
    const cJSON *minutes = rule ? cJSON_GetObjectItemCaseSensitive(rule, "minutes") : nullptr;
    check(rule && cJSON_IsBool(enabled) && cJSON_IsTrue(enabled) == expected_enabled &&
              minutes && minutes->valueint == expected_minutes,
          "photo rule content preserved");
    check(cJSON_GetObjectItemCaseSensitive(root, "custom") != nullptr, "unknown playlist field preserved");
    cJSON_Delete(root);
    check(persisted_display_name() == new_name, "display reference renamed");
}

void verify_old_state(const std::string &old_name)
{
    cJSON *root = parse_playlist();
    check(order_has(root, old_name), "playlist order restored to old name");
    check(photos_has_name(root, old_name), "photo rule restored to old name");
    cJSON_Delete(root);
    check(persisted_display_name() == old_name, "display reference restored to old name");
}

void verify_no_rename_leftovers(const std::vector<std::string> &allowed_temps = {})
{
    check(!board_sd_rename_journal_pending(), "rename journal cleared");
    check(fs::exists(test_path("LumenFolio/rename.journal.a")) == false, "journal A absent");
    check(fs::exists(test_path("LumenFolio/rename.journal.b")) == false, "journal B absent");
    check(fs::exists(test_path("LumenFolio/rename.journal.new")) == false, "journal new absent");
    for (const auto &name : directory_names(root_path)) {
        if (std::find(allowed_temps.begin(), allowed_temps.end(), name) != allowed_temps.end()) continue;
        check(name.find("LumenFolio-rename-") != 0 ||
                  name.compare(name.size() >= 4 ? name.size() - 4 : 0, 4, ".tmp") != 0,
              "no root rename temp left: " + name);
    }
}

void test_marker_and_policy()
{
    const auto &card = kCards.first;
    uint8_t encoded[kResetMarkerBytes] = {};
    reset_marker_encode(card, encoded, 42);
    board_sd_card_id decoded = {};
    uint32_t decoded_epoch = 0;
    check(reset_marker_decode(encoded, sizeof(encoded), decoded, &decoded_epoch) && decoded_epoch == 42,
          "bound reset epoch round trips");
    check(std::memcmp(&decoded, &card, sizeof(card)) == 0, "marker round-trips full CID");
    encoded[17] ^= 0x01;
    check(!reset_marker_decode(encoded, sizeof(encoded), decoded), "marker rejects CRC mismatch");
    encoded[17] ^= 0x01;
    check(!reset_marker_decode(encoded, sizeof(encoded) - 1, decoded), "marker rejects short buffer");
    board_sd_card_id raw_name_card = card;
    std::memcpy(raw_name_card.name, "12345678", sizeof(raw_name_card.name));
    reset_marker_encode(raw_name_card, encoded);
    check(reset_marker_decode(encoded, sizeof(encoded), decoded) &&
              std::memcmp(decoded.name, "12345678", 8) == 0,
          "marker preserves an 8-byte non-NUL CID name");

    using lumenfolio::storage::reset_nvs_entry;
    check(!reset_nvs_entry("nimble_bond", "local_irk_0", false), "local IRK preserved");
    check(!reset_nvs_entry("nimble_bond", "local_irk_1", true), "local IRK index preserved");
    check(reset_nvs_entry("nimble_bond", "peer_sec_0", false), "peer sec cleared");
    check(reset_nvs_entry("nimble_bond", "our_sec_0", false), "our sec cleared");
    check(reset_nvs_entry("nimble_bond", "cccd_sec_0", false), "CCCD cleared");
    check(reset_nvs_entry("nimble_bond", "csfc_sec_0", false), "CSFC cleared");
    check(reset_nvs_entry("nimble_bond", "ead_sec_0", false), "encrypted adv data cleared");
    check(reset_nvs_entry("nimble_bond", "p_dev_rec_0", false), "peer dev record cleared");
    check(reset_nvs_entry("nimble_bond", "rpa_rec_0", false), "RPA record cleared");
    check(!reset_nvs_entry("nimble_bond", "peer_sec_x", false), "malformed peer key preserved");
    check(!reset_nvs_entry("nimble_bond", "vendor_future", false), "unknown BLE key preserved");
}

void test_embedded_frame_decode_buffer_order()
{
    uint8_t drawable[4] = {1, 2, 3, 4};
    uint8_t workspace[4] = {5, 6, 7, 8};
    hostResetEpdFrameProbe();
    hostSetEpdFrameDecodeResult(ESP_OK);
    check(epd_decode_and_draw_frame(nullptr, nullptr, 0, drawable, workspace) == ESP_OK,
          "embedded frame decode helper succeeds");
    check(hostEpdFrameDecodeCalled(), "embedded frame decode called");
    check(hostEpdFrameDecodePixels() == drawable, "decoded pixels target drawable buffer");
    check(hostEpdFrameDecodeCompressed() == workspace, "compressed workspace is separate");
    check(hostEpdFrameDrawCalled(), "decoded drawable is drawn");
    check(hostEpdFrameDrawRows() == drawable, "draw rows reads decoded pixels not workspace");
    check(hostEpdFrameDrawRows() != workspace, "workspace is never drawn");

    hostResetEpdFrameProbe();
    hostSetEpdFrameDecodeResult(ESP_FAIL);
    check(epd_decode_and_draw_frame(nullptr, nullptr, 0, drawable, workspace) == ESP_FAIL,
          "embedded frame decode error propagates");
    check(hostEpdFrameDecodeCalled(), "failed embedded frame still attempted decode");
    check(!hostEpdFrameDrawCalled(), "failed embedded frame does not draw partial data");

    hostResetEpdFrameProbe();
    hostSetEpdFrameDecodeResult(ESP_OK);
    check(epd_decode_and_draw_frame(nullptr, nullptr, 0, drawable, drawable) == ESP_ERR_INVALID_ARG,
          "embedded frame rejects overlapping buffers");
    check(!hostEpdFrameDecodeCalled() && !hostEpdFrameDrawCalled(),
          "overlapping buffers fail before decode or draw");
    hostResetEpdFrameProbe();
}

void test_rename_basic_and_protection()
{
    Fixture fixture;
    write_rename_fixture("old.bin");
    const auto result_ok = ESP_OK;
    PlaylistRenameResult result = {};
    const esp_err_t err = playlist_rename_frame("old.bin", "new.bin", result);
    check(err == result_ok, "basic rename succeeds");
    check(result.renamed && result.playlist_changed && result.display_changed, "basic rename reports references");
    check(has_exact_name(root_path, "new.bin") && !has_exact_name(root_path, "old.bin"), "basic names swapped");
    verify_rename_references("old.bin", "new.bin");
    verify_no_rename_leftovers();

    Fixture utf8;
    std::string long_name;
    for (int index = 0; index < 30; ++index) long_name += "照";
    long_name += "a.bin";
    check(long_name.size() == 95, "UTF-8 target is exactly 95 bytes");
    write_rename_fixture("before.bin");
    result = {};
    check(playlist_rename_frame("before.bin", long_name.c_str(), result) == ESP_OK, "95-byte UTF-8 rename succeeds");
    check(has_exact_name(root_path, long_name) && !has_exact_name(root_path, "before.bin"),
          "95-byte UTF-8 file moved");
    verify_rename_references("before.bin", long_name);
    verify_no_rename_leftovers();

    Fixture protected_fixture;
    write_rename_fixture("photo.bin");
    write_bytes(test_path("weather.bin"), photo_frame());
    write_bytes(test_path("LF-calendar.bin"), photo_frame());
    write_bytes(test_path("LF-memo-123.bin"), photo_frame());
    write_bytes(test_path("renamed-calendar.bin"), component_photo_frame());
    write_bytes(test_path("target.bin"), photo_frame());
    write_playlist(R"({"enabled":false,"minutes":60,"photos":{}})");
    load_playlist(true);
    result = {};
    check(playlist_rename_frame("weather.bin", "weather2.bin", result) == ESP_ERR_NOT_SUPPORTED,
          "weather source protected");
    check(playlist_rename_frame("photo.bin", "LF-future.bin", result) == ESP_ERR_NOT_SUPPORTED,
          "component target protected");
    check(playlist_rename_frame("LF-calendar.bin", "calendar.bin", result) == ESP_ERR_NOT_SUPPORTED,
          "calendar variant source protected");
    check(playlist_rename_frame("renamed-calendar.bin", "calendar2.bin", result) == ESP_ERR_NOT_SUPPORTED,
          "content-detected component protected");
    check(playlist_rename_frame("photo.bin", "target.bin", result) == ESP_ERR_NOT_ALLOWED,
          "case-insensitive target conflict rejected");
    check(has_exact_name(root_path, "photo.bin") && has_exact_name(root_path, "target.bin"),
          "conflict leaves both files intact");
    check(playlist_rename_frame("photo.bin", "renamed-calendar.bin", result) == ESP_ERR_NOT_SUPPORTED,
          "content-detected component target protected");
    check(playlist_rename_frame("photo.bin", "WEATHER.BIN", result) == ESP_ERR_NOT_SUPPORTED,
          "case-variant weather target protected");
    write_bytes(test_path("unknown.bin"), std::vector<uint8_t>{'b', 'a', 'd'});
    check(playlist_rename_frame("photo.bin", "unknown.bin", result) == ESP_ERR_NOT_ALLOWED,
          "unknown target file cannot be overwritten");
    check(read_text(test_path("unknown.bin")) == "bad", "unknown target content preserved");
    write_bytes(test_path("bad.bin"), std::vector<uint8_t>{'b', 'a', 'd'});
    check(playlist_rename_frame("bad.bin", "bad2.bin", result) == ESP_ERR_INVALID_RESPONSE,
          "invalid frame rename rejected");
    check(!board_sd_rename_journal_pending(), "rejected renames leave no journal");
}

void test_rename_exact_request_and_content_identity()
{
    {
        Fixture fixture;
        write_rename_fixture("Photo.bin");
        PlaylistRenameResult result = {};
        check(playlist_rename_frame("photo.bin", "photo.bin", result) == ESP_OK,
              "exact same request succeeds when disk case differs");
        check(!result.renamed && !result.playlist_changed && !result.display_changed,
              "exact same request does not recase or touch references");
        check(has_exact_name(root_path, "Photo.bin") && !has_exact_name(root_path, "photo.bin"),
              "exact same request preserves disk casing");
        verify_old_state("Photo.bin");
        verify_no_rename_leftovers();
    }
    {
        Fixture fixture;
        write_rename_fixture("Photo.bin");
        PlaylistRenameResult result = {};
        check(playlist_rename_frame("photo.bin", "Photo.bin", result) == ESP_OK,
              "request using actual disk case succeeds as no-op");
        check(!result.renamed && !result.playlist_changed && !result.display_changed,
              "actual-case request reports no rename");
        check(has_exact_name(root_path, "Photo.bin"), "actual-case request keeps file");
        verify_no_rename_leftovers();
    }
    {
        Fixture fixture;
        const std::vector<uint8_t> original = photo_frame();
        write_bytes(test_path("old.bin"), original);
        write_playlist(R"({"enabled":false,"minutes":60,"order":["old.bin"],"photos":{}})");
        load_playlist(true);
        board_sd_rename_info info = {};
        check(board_sd_rename_prepare("old.bin", "new.bin", info) == ESP_OK, "prepare succeeds");
        check(info.changed && board_sd_rename_journal_pending(), "prepare persists journal");
        std::vector<uint8_t> altered = original;
        altered.back() ^= 0x5a;
        write_bytes(test_path("old.bin"), altered);
        check(board_sd_rename_apply(info) == ESP_ERR_INVALID_CRC,
              "apply rejects same-size altered source");
        check(has_exact_name(root_path, "old.bin") && !has_exact_name(root_path, "new.bin"),
              "CRC mismatch does not move file");
        check(read_bytes(test_path("old.bin")) == altered, "CRC mismatch leaves file bytes untouched");
        write_bytes(test_path("old.bin"), original);
        check(board_sd_rename_apply(info) == ESP_OK, "restored exact source can apply");
        check(board_sd_rename_finish() == ESP_OK, "finish clears journal after direct apply");
        verify_no_rename_leftovers();
    }
    {
        Fixture fixture;
        const std::vector<uint8_t> original = photo_frame();
        write_bytes(test_path("Photo.bin"), original);
        write_playlist(
            R"({"enabled":false,"minutes":60,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":true,"minutes":0},"weather.bin":{"enabled":true,"minutes":15}},"custom":{"kept":7}})");
        set_display_reference(kCards.first.serial, "Photo.bin");
        load_playlist(true);
        hostArmPowerLoss({"rename.after_first_rename"});
        PlaylistRenameResult result = {};
        try {
            playlist_rename_frame("Photo.bin", "photo.bin", result);
        } catch (const HostPowerLoss &) {
        }
        std::vector<uint8_t> altered = original;
        altered.back() ^= 0x5a;
        write_bytes(test_path("LumenFolio-rename-0.tmp"), altered);
        check(playlist_recover_rename() == ESP_ERR_INVALID_CRC,
              "recovery rejects wrong same-size photo at recorded temp name");
        check(has_exact_name(root_path, "LumenFolio-rename-0.tmp") &&
                  !has_exact_name(root_path, "photo.bin"),
              "wrong temp photo is not promoted");
        check(board_sd_rename_journal_pending(), "wrong temp photo keeps journal pending");
        write_bytes(test_path("LumenFolio-rename-0.tmp"), original);
        check(playlist_recover_rename() == ESP_OK, "restored original temp photo recovers");
        load_playlist(true);
        verify_rename_references("Photo.bin", "photo.bin", 0, true);
        verify_no_rename_leftovers();
    }
    {
        Fixture fixture;
        write_rename_fixture("old.bin");
        board_sd_rename_info info = {};
        check(board_sd_rename_prepare("old.bin", "new.bin", info) == ESP_OK, "late-conflict prepare succeeds");
        write_bytes(test_path("new.bin"), std::vector<uint8_t>{'K', 'E', 'E', 'P'});
        check(board_sd_rename_apply(info) == ESP_ERR_NOT_ALLOWED,
              "apply rechecks target and rejects late conflict");
        check(has_exact_name(root_path, "old.bin") && has_exact_name(root_path, "new.bin"),
              "late conflict preserves both files");
        check(read_text(test_path("new.bin")) == "KEEP", "late conflict target content unchanged");
        check(board_sd_rename_journal_pending(), "late conflict keeps journal for fail-closed recovery");
    }
}

void test_rename_case_only_and_temp_collision()
{
    Fixture fixture;
    write_bytes(test_path("LumenFolio-rename-0.tmp"), std::vector<uint8_t>{'K', 'E', 'E', 'P'});
    write_bytes(test_path("Photo.bin"), photo_frame());
    write_playlist(
        R"({"enabled":true,"minutes":10,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":true,"minutes":7}},"custom":"keep"})");
    set_display_reference(kCards.first.serial, "Photo.bin");
    load_playlist(true);
    PlaylistRenameResult result = {};
    check(playlist_rename_frame("Photo.bin", "photo.bin", result) == ESP_OK, "case-only rename succeeds");
    check(result.renamed && has_exact_name(root_path, "photo.bin") && !has_exact_name(root_path, "Photo.bin"),
          "case-only file name updated with exact case");
    check(has_exact_name(root_path, "LumenFolio-rename-0.tmp"), "unrelated similar temp preserved");
    check(read_text(test_path("LumenFolio-rename-0.tmp")) == "KEEP", "similar temp content unchanged");
    verify_rename_references("Photo.bin", "photo.bin", 7, true);
    verify_no_rename_leftovers({"LumenFolio-rename-0.tmp"});
}

void test_rename_power_loss_commit_recovery()
{
    for (const char *point_text : {"rename.after_journal", "rename.after_first_rename", "rename.after_second_rename"}) {
        const std::string point = point_text;
        Fixture fixture;
        write_bytes(test_path("LumenFolio-rename-9.tmp"), std::vector<uint8_t>{'S', 'I', 'D', 'E'});
        write_bytes(test_path("Photo.bin"), photo_frame());
        write_playlist(
            R"({"enabled":true,"minutes":10,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":false,"minutes":5}},"custom":"keep"})");
        set_display_reference(kCards.first.serial, "Photo.bin");
        load_playlist(true);
        hostArmPowerLoss({point});
        bool crashed = false;
        PlaylistRenameResult result = {};
        try {
            playlist_rename_frame("Photo.bin", "photo.bin", result);
        } catch (const HostPowerLoss &loss) {
            crashed = loss.point == point;
        }
        check(crashed, "power loss injected at " + point);
        check(playlist_recover_rename() == ESP_OK, "restart recovery completes " + point);
        check(has_exact_name(root_path, "photo.bin") && !has_exact_name(root_path, "Photo.bin"),
              "recovered exact new name " + point);
        check(has_exact_name(root_path, "LumenFolio-rename-9.tmp"), "unrelated similar temp survives " + point);
        load_playlist(true);
        verify_rename_references("Photo.bin", "photo.bin", 5, false);
        verify_no_rename_leftovers({"LumenFolio-rename-9.tmp"});
    }
    for (const char *point_text : {"rename.after_playlist", "rename.after_display"}) {
        const std::string point = point_text;
        Fixture fixture;
        write_rename_fixture("old.bin");
        hostArmPowerLoss({point});
        bool crashed = false;
        PlaylistRenameResult result = {};
        try {
            playlist_rename_frame("old.bin", "new.bin", result);
        } catch (const HostPowerLoss &loss) {
            crashed = loss.point == point;
        }
        check(crashed, "cross-reference power loss injected at " + point);
        check(board_sd_rename_journal_pending(), "cross-reference crash retains journal " + point);
        check(has_exact_name(root_path, "new.bin") && !has_exact_name(root_path, "old.bin"),
              "file remains committed after cross-reference crash " + point);
        check(playlist_recover_rename() == ESP_OK, "restart completes cross-reference commit " + point);
        load_playlist(true);
        verify_rename_references("old.bin", "new.bin");
        verify_no_rename_leftovers();
    }
}

void test_rename_rollback_failures()
{
    Fixture second_failure;
    write_rename_fixture("Photo.bin");
    hostArmFailure("rename.before_second_rename");
    PlaylistRenameResult result = {};
    check(playlist_rename_frame("Photo.bin", "photo.bin", result) == ESP_FAIL, "second rename failure returns error");
    check(has_exact_name(root_path, "Photo.bin") && !has_exact_name(root_path, "photo.bin"),
          "second rename failure restored original case");
    verify_old_state("Photo.bin");
    verify_no_rename_leftovers();

    for (const char *point_text : {"sd.save_system_before_replace", "sd.save_system_after_replace"}) {
        const std::string point = point_text;
        Fixture fixture;
        write_rename_fixture("old.bin");
        hostArmFailure(point);
        result = {};
        check(playlist_rename_frame("old.bin", "new.bin", result) == ESP_FAIL, "playlist failure returns error " + point);
        check(has_exact_name(root_path, "old.bin") && !has_exact_name(root_path, "new.bin"), "playlist failure restores file " + point);
        verify_old_state("old.bin");
        load_playlist(true);
        check(playlist_frame_index("old.bin") == 0, "loaded old playlist after rollback " + point);
        verify_no_rename_leftovers();
    }

    Fixture nvs_failure;
    write_rename_fixture("old.bin");
    hostNvsFailNextCommits(1);
    result = {};
    check(playlist_rename_frame("old.bin", "new.bin", result) == ESP_FAIL, "NVS commit failure returns error");
    check(has_exact_name(root_path, "old.bin") && !has_exact_name(root_path, "new.bin"), "NVS failure restores file");
    verify_old_state("old.bin");
    verify_no_rename_leftovers();

    Fixture double_nvs_failure;
    write_rename_fixture("old.bin");
    hostNvsFailNextCommits(2);
    result = {};
    check(playlist_rename_frame("old.bin", "new.bin", result) == ESP_FAIL, "double NVS failure returns error");
    check(board_sd_rename_journal_pending(), "double NVS failure retains rollback journal");
    check(has_exact_name(root_path, "old.bin"), "file restored despite incomplete NVS rollback");
    hostClearFaults();
    check(playlist_recover_rename() == ESP_OK, "restart finishes pending rollback");
    load_playlist(true);
    verify_old_state("old.bin");
    verify_no_rename_leftovers();
}

void test_rename_recovery_interruptions()
{
    {
        Fixture fixture;
        write_bytes(test_path("Photo.bin"), photo_frame());
        write_playlist(
            R"({"enabled":false,"minutes":60,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":true,"minutes":0}},"custom":"keep"})");
        set_display_reference(kCards.first.serial, "Photo.bin");
        load_playlist(true);
        hostArmPowerLoss({"rename.after_first_rename"});
        PlaylistRenameResult result = {};
        try {
            playlist_rename_frame("Photo.bin", "photo.bin", result);
        } catch (const HostPowerLoss &) {
        }
        hostArmPowerLoss({"rename.recovery_after_second"});
        bool interrupted = false;
        try {
            playlist_recover_rename();
        } catch (const HostPowerLoss &loss) {
            interrupted = loss.point == "rename.recovery_after_second";
        }
        check(interrupted, "recovery interruption simulated");
        check(board_sd_rename_journal_pending(), "recovery interruption retains journal");
        check(playlist_recover_rename() == ESP_OK, "second recovery attempt completes commit");
        load_playlist(true);
        verify_rename_references("Photo.bin", "photo.bin", 0, true);
        verify_no_rename_leftovers();
    }
    {
        Fixture fixture;
        write_bytes(test_path("Photo.bin"), photo_frame());
        write_playlist(
            R"({"enabled":false,"minutes":60,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":true,"minutes":0}},"custom":"keep"})");
        set_display_reference(kCards.first.serial, "Photo.bin");
        load_playlist(true);
        hostArmFailure("sd.save_system_before_replace");
        hostArmPowerLoss({"rename.after_rollback_mark"});
        PlaylistRenameResult result = {};
        try {
            playlist_rename_frame("Photo.bin", "photo.bin", result);
        } catch (const HostPowerLoss &) {
        }
        hostArmPowerLoss({"rename.recovery_after_first"});
        bool interrupted = false;
        try {
            playlist_recover_rename();
        } catch (const HostPowerLoss &loss) {
            interrupted = loss.point == "rename.recovery_after_first";
        }
        check(interrupted, "rollback recovery first-step interruption simulated");
        hostClearFaults();
        check(playlist_recover_rename() == ESP_OK, "rollback recovery retry completes");
        check(has_exact_name(root_path, "Photo.bin") && !has_exact_name(root_path, "photo.bin"),
              "rollback recovery restores original case");
        load_playlist(true);
        verify_old_state("Photo.bin");
        verify_no_rename_leftovers();
    }
}

void test_rename_wrong_card_and_stale_display()
{
    Fixture fixture;
    write_bytes(test_path("Photo.bin"), photo_frame());
    write_playlist(
        R"({"enabled":false,"minutes":60,"order":["Photo.bin","weather.bin"],"photos":{"Photo.bin":{"enabled":true,"minutes":0}},"custom":"keep"})");
    set_display_reference(kCards.first.serial, "Photo.bin");
    load_playlist(true);
    hostArmPowerLoss({"rename.after_first_rename"});
    PlaylistRenameResult result = {};
    try {
        playlist_rename_frame("Photo.bin", "photo.bin", result);
    } catch (const HostPowerLoss &) {
    }
    board_sd_card_id near_card = kCards.first;
    near_card.revision ^= 1;
    board_sd_test_set_card_identity(near_card);
    check(playlist_recover_rename() == ESP_ERR_NOT_ALLOWED,
          "same-serial card with different CID refuses rename recovery");
    check(has_exact_name(root_path, "LumenFolio-rename-0.tmp"), "near-CID card leaves temp untouched");
    check(board_sd_rename_journal_pending(), "near-CID card leaves journal intact");
    verify_old_state("Photo.bin");
    board_sd_test_set_card_identity(kCards.second);
    check(playlist_recover_rename() == ESP_ERR_NOT_ALLOWED, "wrong card refuses rename recovery");
    check(has_exact_name(root_path, "LumenFolio-rename-0.tmp"), "wrong card leaves temp untouched");
    check(board_sd_rename_journal_pending(), "wrong card leaves journal intact");
    verify_old_state("Photo.bin");
    board_sd_test_set_card_identity(kCards.first);
    check(playlist_recover_rename() == ESP_OK, "original card completes recovery");
    load_playlist(true);
    verify_rename_references("Photo.bin", "photo.bin", 0, true);
    verify_no_rename_leftovers();

    Fixture other_card_ref;
    write_rename_fixture("old.bin");
    set_display_reference(kCards.second.serial, "old.bin");
    result = {};
    check(playlist_rename_frame("old.bin", "new.bin", result) == ESP_OK, "rename with other-card reference succeeds");
    check(!result.display_changed, "other-card display reference not reported changed");
    check(persisted_display_name() == "old.bin", "other-card display reference not modified");
}

void seed_reset_settings_and_files()
{
    write_bytes(test_path("photo one.bin"), photo_frame(12));
    write_bytes(test_path("照片.bin"), photo_frame(20));
    write_bytes(test_path("weather.bin"), photo_frame());
    write_bytes(test_path("LF-calendar.bin"), photo_frame());
    write_bytes(test_path("LF-memo-123.bin"), photo_frame());
    write_bytes(test_path("LF-countdown-abc.bin"),
                component_photo_frame(R"({"kind":"countdown","title":"t","body":"b","target":1})"));
    write_bytes(test_path("renamed-component.bin"), component_photo_frame());
    write_bytes(test_path("unknown.bin"), std::vector<uint8_t>{'b', 'a', 'd'});
    write_bytes(test_path("notes.txt"), std::vector<uint8_t>{'h', 'i'});
    write_bytes(test_path("LumenFolio-rename-0.tmp"), std::vector<uint8_t>{'K', 'E', 'E', 'P'});
    write_bytes(test_path("LumenFolio/weather.cache"), std::vector<uint8_t>{1, 2, 3, 4});
    std::vector<uint8_t> city_label(kWeatherCityBitmapBytes, 0x5a);
    write_bytes(test_path("LumenFolio/weather.city"), city_label);
    const uint32_t city_label_crc = weather_city_bitmap_crc(city_label.data(), city_label.size());
    const std::string playlist =
        R"({"enabled":true,"minutes":15,"order":["照片.bin","weather.bin"],"photos":{"照片.bin":{"enabled":false,"minutes":5},"weather.bin":{"enabled":true,"minutes":15}},"weather":{"enabled":true,"minutes":45,"hours":24,"latitude":10.5,"longitude":20.25,"province":"江苏省","city":"苏州市","name":"姑苏区","city_bitmap_crc":)" +
        std::to_string(city_label_crc) + R"(,"extra":"kept"},"custom":{"value":7}})";
    write_playlist(
        playlist);

    hostNvsPutStr("wifi", "ssid", "user-net");
    hostNvsPutStr("wifi", "password", "user-password");
    hostNvsPutU8("wifi", "standby", 2);
    hostNvsPutU8("wifi", "future_setting", 9);
    hostNvsPutBlob("nimble_bond", "peer_sec_0", "peer", 4);
    hostNvsPutBlob("nimble_bond", "our_sec_0", "ours", 4);
    hostNvsPutBlob("nimble_bond", "cccd_sec_0", "cccd", 4);
    hostNvsPutBlob("nimble_bond", "csfc_sec_0", "csfc", 4);
    hostNvsPutBlob("nimble_bond", "ead_sec_0", "ead0", 4);
    hostNvsPutBlob("nimble_bond", "p_dev_rec_0", "prec", 4);
    hostNvsPutBlob("nimble_bond", "rpa_rec_0", "rpa0", 4);
    hostNvsPutBlob("nimble_bond", "local_irk_0", "irk-identity", 12);
    hostNvsPutBlob("nimble_bond", "vendor_future", "future", 6);
    hostNvsPutBlob("qweather", "jwt", "secret-jwt", 10);
    hostNvsPutBlob("qweather", "future", "keep", 4);
    set_display_reference(kCards.first.serial, "照片.bin");
    hostNvsPutU8("power", "shut_scr", 2);
    hostNvsPutU8("power", "chg_drop_mv", 183);
    hostNvsPutU8("power", "future", 7);
    hostNvsPutBlob("nvs.net80211", "sta.ssid", "driver", 6);
    hostNvsPutBlob("nvs.net80211", "sta.password", "driver-pass", 11);
    hostNvsPutBlob("nvs.net80211", "ap.ssid", "ap", 2);
    hostNvsPutBlob("device", "identity", "hardware", 8);
}

void verify_reset_nvs(bool preserve_power_screen)
{
    check(!hostNvsHas("wifi", "ssid") && !hostNvsHas("wifi", "password") && !hostNvsHas("wifi", "standby"),
          "Wi-Fi credentials and standby cleared");
    check(hostNvsGetU8("wifi", "future_setting") == 9, "unknown Wi-Fi key preserved");
    for (const char *key : {"peer_sec_0", "our_sec_0", "cccd_sec_0", "csfc_sec_0", "ead_sec_0", "p_dev_rec_0", "rpa_rec_0"}) {
        check(!hostNvsHas("nimble_bond", key), std::string("BLE peer key cleared: ") + key);
    }
    const auto irk = hostNvsGet("nimble_bond", "local_irk_0");
    check(irk && std::string(irk->begin(), irk->end()) == "irk-identity", "local IRK preserved");
    check(hostNvsGet("nimble_bond", "vendor_future").has_value(), "unknown BLE key preserved");
    const auto jwt = hostNvsGet("qweather", "jwt");
    check(jwt && std::string(jwt->begin(), jwt->end()) == "secret-jwt", "weather JWT unchanged");
    check(hostNvsGet("qweather", "future").has_value(), "unknown weather key preserved");
    check(!hostNvsHas("power", "frame_v1"), "display restore reference cleared");
    check(hostNvsHas("power", "shut_scr") == preserve_power_screen, "screen marker follows low-power policy");
    check(hostNvsGetU8("power", "chg_drop_mv") == 183, "battery calibration preserved");
    check(hostNvsGetU8("power", "future") == 7, "unknown power key preserved");
    check(!hostNvsHas("nvs.net80211", "sta.ssid") && !hostNvsHas("nvs.net80211", "sta.password"),
          "Wi-Fi driver STA copies cleared");
    check(hostNvsGet("nvs.net80211", "ap.ssid").has_value(), "driver AP key preserved");
    check(hostNvsGet("device", "identity").has_value(), "device identity key preserved");
}

void verify_reset_playlist_defaults(bool expect_extensions = true)
{
    cJSON *root = parse_playlist();
    const cJSON *enabled = cJSON_GetObjectItemCaseSensitive(root, "enabled");
    const cJSON *minutes = cJSON_GetObjectItemCaseSensitive(root, "minutes");
    const cJSON *weather = cJSON_GetObjectItemCaseSensitive(root, "weather");
    check(cJSON_IsFalse(enabled), "reset playlist disabled");
    check(minutes && minutes->valueint == 60, "reset playlist default minutes 60");
    check(cJSON_GetObjectItemCaseSensitive(root, "order") == nullptr, "reset drops custom order");
    check(photos_count(root) == 0, "reset clears photo rules");
    check(weather && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(weather, "enabled")), "reset weather disabled");
    check(cJSON_GetObjectItemCaseSensitive(weather, "minutes")->valueint == 30, "reset weather minutes");
    check(cJSON_GetObjectItemCaseSensitive(weather, "hours")->valueint == 12, "reset weather hours");
    check(cJSON_GetObjectItemCaseSensitive(weather, "latitude") == nullptr, "reset removes latitude");
    check(cJSON_GetObjectItemCaseSensitive(weather, "longitude") == nullptr, "reset removes longitude");
    check(cJSON_GetObjectItemCaseSensitive(weather, "province") == nullptr &&
              cJSON_GetObjectItemCaseSensitive(weather, "city") == nullptr &&
              cJSON_GetObjectItemCaseSensitive(weather, "name") == nullptr &&
              cJSON_GetObjectItemCaseSensitive(weather, "city_bitmap_crc") == nullptr,
          "reset removes city display fields and bitmap reference");
    check(cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(weather, "location_configured")),
          "reset weather location is unconfigured");
    if (expect_extensions) {
        const cJSON *extra = cJSON_GetObjectItemCaseSensitive(weather, "extra");
        check(cJSON_IsString(extra) && std::strcmp(extra->valuestring, "kept") == 0,
              "weather extension preserved");
        const cJSON *custom = cJSON_GetObjectItemCaseSensitive(root, "custom");
        check(custom && cJSON_GetObjectItemCaseSensitive(custom, "value")->valueint == 7,
              "custom extension preserved");
    }
    cJSON_Delete(root);
}

void verify_factory_rollback_state(const std::string &original_playlist)
{
    check(!factory_reset_pending(), "failed reset clears marker after rollback");
    check(factory_reset_epoch() == 0, "rollback leaves reset epoch unchanged");
    check(has_frame_anywhere("photo one.bin") && has_frame_anywhere("照片.bin"),
          "failed reset restores both ordinary photos");
    check(!fs::exists(test_path("LumenFolio/factory-reset-photos")),
          "failed reset removes empty staging directory");
    check(read_text(test_path("LumenFolio/playlist.json")) == original_playlist,
          "failed reset restores exact playlist bytes");
    const auto city_label = read_bytes(test_path("LumenFolio/weather.city"));
    check(city_label.size() == kWeatherCityBitmapBytes &&
              std::all_of(city_label.begin(), city_label.end(),
                          [](uint8_t byte) { return byte == 0x5a; }),
          "failed reset restores the city label bitmap");
    check(has_frame_anywhere("weather.bin") && has_frame_anywhere("LF-calendar.bin") &&
              has_frame_anywhere("LF-memo-123.bin") && has_frame_anywhere("LF-countdown-abc.bin") &&
              has_frame_anywhere("renamed-component.bin") &&
              has_exact_name(root_path, "unknown.bin") && has_exact_name(root_path, "notes.txt"),
          "failed reset leaves components and unknown files untouched");
    check(hostNvsGetStr("wifi", "ssid") == "user-net" &&
              hostNvsGetStr("wifi", "password") == "user-password",
          "failed reset restores Wi-Fi credentials");
    check(hostNvsGetU8("wifi", "standby") == 2, "failed reset restores standby mode");
    for (const char *key : {"peer_sec_0", "our_sec_0", "cccd_sec_0", "csfc_sec_0", "ead_sec_0", "p_dev_rec_0", "rpa_rec_0"}) {
        check(hostNvsHas("nimble_bond", key), std::string("failed reset restores BLE key: ") + key);
    }
    const auto irk = hostNvsGet("nimble_bond", "local_irk_0");
    check(irk && std::string(irk->begin(), irk->end()) == "irk-identity",
          "failed reset keeps local IRK");
    const auto jwt = hostNvsGet("qweather", "jwt");
    check(jwt && std::string(jwt->begin(), jwt->end()) == "secret-jwt", "failed reset restores weather JWT");
    check(persisted_display_name() == "照片.bin", "failed reset restores display reference");
    check(hostNvsGetU8("power", "shut_scr") == 2, "failed reset restores screen marker");
    check(hostNvsGetU8("power", "chg_drop_mv") == 183, "failed reset preserves battery calibration");
    const auto sta = hostNvsGet("nvs.net80211", "sta.ssid");
    check(sta && std::string(sta->begin(), sta->end()) == "driver", "failed reset restores STA driver copy");
}

void test_blank_widget_visibility()
{
    Fixture fixture;
    const char *name = "LF-memo-1234567890123.bin";
    auto source = component_photo_frame();
    std::vector<uint8_t> frame(kBlankComponentMaxBytes);
    size_t size = 0;
    check(build_blank_component(source.data(), source.size(), name, frame.data(), frame.size(), size),
          "generate empty memo");
    frame.resize(size);
    write_bytes(test_path(name), frame);
    write_playlist(R"({"enabled":true,"minutes":60,"photos":{}})");
    load_playlist(true);
    char path[160] = {};
    board_sd_frame_page page = {};
    check(playlist_browse_page("", 5, page) == ESP_OK && !page.count && !page.more, "empty gallery");
    check(playlist_frame_count() == 0 && playlist_frame_index(name) == -1 &&
          playlist_frame_at(0, path, sizeof(path)) == ESP_ERR_NOT_FOUND && !playlist_next(path, sizeof(path)),
          "no manual or timed switch to blank memo");
    frame.resize(kBlankEpdFrameBytes);
    frame.insert(frame.end(), source.begin() + photo_frame().size(), source.end());
    check(board_sd_save_frame(name, frame.data(), frame.size(), true) == ESP_OK, "overwrite blank template");
    check(!playlist_frame_visible(name), "unregistered memo hidden from carousel");
    check(playlist_can_display(name, true) && !playlist_can_display(name, false),
          "manual memo display does not require carousel registration");
    check(playlist_frame_manageable(name), "unregistered non-empty memo manageable in gallery");
    FrameState memo_state = {};
    check(playlist_frame_state(name, memo_state) && memo_state.exists && memo_state.has_user_content &&
              !memo_state.registered && !memo_state.enabled && !memo_state.carousel,
          "unregistered memo state reports saved but not registered");
    check(playlist_browse_page("", 5, page) == ESP_OK && page.count == 1 &&
              std::strcmp(page.names[0], name) == 0,
          "unregistered non-empty memo listed in gallery");
    std::vector<uint8_t> blank_cal(kBlankComponentMaxBytes);
    size_t blank_cal_size = 0;
    check(build_canonical_blank_component(WidgetKind::calendar, blank_cal.data(), blank_cal.size(),
                                          blank_cal_size) && blank_cal_size > 0,
          "generate blank calendar");
    blank_cal.resize(blank_cal_size);
    write_bytes(test_path("LumenFolio/LF-calendar.bin"), blank_cal);
    check(!playlist_frame_manageable("LF-calendar.bin"), "blank unregistered calendar stays hidden");
    check(playlist_register_widget(name) == ESP_OK && playlist_frame_count() == 1, "first save registers memo");
    load_playlist(true);
    check(playlist_frame_visible(name), "registered memo survives restart");
}

void test_weather_legacy_location_migration()
{
    Fixture fixture;
    write_playlist(
        R"({"enabled":true,"minutes":15,"photos":{"weather.bin":{"enabled":true,"minutes":15}},)"
        R"("weather":{"enabled":true,"minutes":30,"hours":12,"latitude":39.12,"longitude":117.16}})");
    load_playlist(true);
    cJSON *root = parse_playlist();
    const cJSON *weather = cJSON_GetObjectItemCaseSensitive(root, "weather");
    check(cJSON_IsObject(weather), "legacy weather config remains an object");
    check(cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(weather, "location_configured")),
          "legacy 117.16 default is not treated as a confirmed location");
    check(cJSON_GetObjectItemCaseSensitive(weather, "latitude") == nullptr &&
              cJSON_GetObjectItemCaseSensitive(weather, "longitude") == nullptr,
          "legacy 117.16 default coordinates are removed");
    check(cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(weather, "enabled")),
          "legacy default weather is disabled");
    const cJSON *photos = cJSON_GetObjectItemCaseSensitive(root, "photos");
    const cJSON *rule = photos ? cJSON_GetObjectItemCaseSensitive(photos, "weather.bin") : nullptr;
    check(rule && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(rule, "enabled")),
          "legacy default weather rule is disabled");
    cJSON_Delete(root);
}

/** @brief 使用小程序实际写入的 EPD1 + LFW4/LFW3 结构，在正常挂载后验证恢复与回滚。 */
void test_factory_reset_user_widgets()
{
    const std::string memo_name = "LF-memo-1798560000000.bin";
    const std::string countdown_name = "LF-countdown-1798560000001.bin";
    const std::string memo_json = R"({"kind":"memo","title":"todo","body":"private note"})";
    const std::string countdown_json = R"({"kind":"countdown","title":"event","body":"private date","target":23000})";
    std::vector<uint8_t> photo(kBlankEpdFrameBytes);
    check(build_blank_epd1(photo.data(), photo.size()) == photo.size(), "valid EPD1 photo");
    auto memo = photo;
    memo.insert(memo.end(), {'L', 'F', 'W', '4', static_cast<uint8_t>(memo_json.size()), 0, 0, 0});
    memo.insert(memo.end(), memo_json.begin(), memo_json.end());
    auto countdown = photo;
    countdown.resize(photo.size() + kAnnivPrefixBytes);
    std::memcpy(countdown.data() + photo.size(), "LFW3", 4);
    countdown.insert(countdown.end(), countdown_json.begin(), countdown_json.end());

    for (const std::string scenario : {"success", "wifi", "playlist", "interrupted"}) {
        Fixture fixture;
        hostSetSdSlotPresent(true);
        hostSetSdMountResult(ESP_OK);
        hostSetSdCardSerial(kCards.first.serial);
        board_sd_test_clear_card();
        check(board_sd_mount() == ESP_OK, "mount empty card without creating blank templates");
        check(directory_names(test_path("LumenFolio")).empty() &&
                  directory_names(test_path("image")).empty(),
              "empty card mount writes no blank template files");
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{}})");
        load_playlist();
        hostNvsPutStr("wifi", "ssid", "user-net");
        check(board_sd_save_frame("photo.bin", photo.data(), photo.size(), false) == ESP_OK, "save photo");
        check(board_sd_save_frame(memo_name.c_str(), memo.data(), memo.size(), true) == ESP_OK &&
                  playlist_register_widget(memo_name.c_str()) == ESP_OK, "save and register memo");
        check(board_sd_save_frame(countdown_name.c_str(), countdown.data(), countdown.size(), true) == ESP_OK &&
                  playlist_register_widget(countdown_name.c_str()) == ESP_OK, "save and register countdown");
        const auto original = read_text(test_path("LumenFolio/playlist.json"));
        auto damaged = memo;
        damaged.pop_back();
        write_bytes(test_path("image/LF-memo-1798560000002.bin"), damaged);
        write_bytes(test_path("image/LF-other.bin"), photo);
        if (scenario == "wifi") hostNvsFailCommitsInNamespace("wifi", 1);
        if (scenario == "playlist") hostArmFailure("sd.save_system_before_replace");
        if (scenario == "interrupted") hostArmPowerLoss({"factory.stage_after_move"});

        ResetApplyResult result = {};
        esp_err_t err = ESP_FAIL;
        try {
            err = reset_current_card(false, result);
            check(scenario != "interrupted", "power loss injected during user frame staging");
        } catch (const HostPowerLoss &loss) {
            check(scenario == "interrupted" && loss.point == "factory.stage_after_move", "expected power loss");
        }
        if (scenario == "wifi" || scenario == "playlist") {
            check(err != ESP_OK && result.rolled_back && !factory_reset_pending(), scenario + " rolls back");
            check(read_bytes(test_path("image/" + memo_name)) == memo &&
                      read_bytes(test_path("image/" + countdown_name)) == countdown &&
                      read_bytes(test_path("image/photo.bin")) == photo, "rollback restores exact originals");
            check(read_text(test_path("LumenFolio/playlist.json")) == original &&
                      hostNvsGetStr("wifi", "ssid") == "user-net", "rollback restores settings");
        } else {
            if (scenario == "success") {
                check(err == ESP_OK && result.counts.photos == 1 && result.counts.templates == 0,
                      "response counts photos without creating blank templates");
            }
            playlist_reset_restore_state();
            check(board_sd_unmount() == ESP_OK && factory_reset_resume_pending(false), "restart with pending reset");
            check(board_sd_mount() == ESP_OK && factory_reset_resume_sd(false), "complete on first restart");
            load_playlist();
            check(!factory_reset_pending() && !has_frame_anywhere("photo.bin"), "single reset removes photo");
            for (const auto &name : {memo_name, countdown_name}) {
                check(!has_frame_anywhere(name) && !playlist_widget_readable(name.c_str()) &&
                          board_sd_frame_index(name.c_str()) < 0, "instance absent from storage and widget API");
            }
            check(!has_frame_anywhere("LF-memo.bin") && !has_frame_anywhere("LF-countdown.bin") &&
                      !playlist_widget_readable("LF-memo.bin") && !playlist_widget_readable("LF-countdown.bin"),
                  "no blank templates created after reset");
        }
        check(read_bytes(test_path("image/LF-memo-1798560000002.bin")) == damaged &&
                  read_bytes(test_path("image/LF-other.bin")) == photo, "preserve unknown and broken payloads");
        check(!fs::exists(test_path("LumenFolio/factory-reset-photos")), "user staging removed");
    }
}

void test_factory_reset_full_and_card_binding()
{
    Fixture fixture;
    seed_reset_settings_and_files();
    load_playlist(true);
    ResetApplyResult result = {};
    check(apply_factory_reset("wrong-card", false, result) == ESP_ERR_INVALID_RESPONSE &&
          result.rolled_back && !factory_reset_pending(), "reject stale reset target before staging");
    check(reset_current_card(false, result) == ESP_OK, "factory reset apply succeeds");
    check(!result.rolled_back, "factory reset not rolled back");
    check(result.counts.photos == 2, "two ordinary photos staged");
    check(result.counts.components == 5, "components counted and staged");
    check(result.counts.templates == 0, "no blank templates rewritten during reset");
    check(result.counts.uncertain == 1, "unknown trailing frame retained");
    check(!has_frame_anywhere("photo one.bin") && !has_frame_anywhere("照片.bin"),
          "ordinary photos removed from card");
    check(!has_frame_anywhere("weather.bin") && !has_frame_anywhere("LF-calendar.bin") &&
              !has_frame_anywhere("LF-memo.bin") && !has_frame_anywhere("LF-countdown.bin"),
          "no blank templates kept or created");
    check(read_bytes(test_path("LF-memo-123.bin")) == photo_frame(),
          "unrecognized LF name without a widget payload remains untouched");
    check(!has_frame_anywhere("LF-countdown-abc.bin") && !has_frame_anywhere("renamed-component.bin"),
          "validated widget payloads removed even with non-canonical names");
    check(has_exact_name(root_path, "unknown.bin") && has_exact_name(root_path, "notes.txt") &&
              has_exact_name(root_path, "LumenFolio-rename-0.tmp"),
          "unknown files and similar temporary names preserved");
    check(!fs::exists(test_path("LumenFolio/weather.cache")), "weather cache cleared");
    check(!fs::exists(test_path("LumenFolio/weather.city")), "weather city label cleared");
    check(factory_reset_pending(), "marker remains until reboot resume");
    check(result.target_epoch == 1 && factory_reset_epoch() == 0, "epoch reserved until reboot cleanup");
    verify_reset_nvs(false);
    verify_reset_playlist_defaults();

    write_bytes(test_path("LumenFolio/factory-reset-photos/unknown.tmp"), std::vector<uint8_t>{'U', 'N', 'K'});
    board_sd_card_id near_card = kCards.first;
    near_card.revision ^= 1;
    board_sd_test_set_card_identity(near_card);
    check(!factory_reset_resume_sd(false), "same-serial card with different CID cannot resume reset");
    check(factory_reset_pending(), "near-CID card retains marker");
    check(has_exact_name(test_path("LumenFolio/factory-reset-photos"), "photo one.bin") &&
              has_exact_name(test_path("LumenFolio/factory-reset-photos"), "unknown.tmp"),
          "near-CID card staging untouched");
    check(has_exact_name(test_path("LumenFolio/factory-reset-components"), "weather.bin"),
          "near-CID card component backup untouched");
    board_sd_test_set_card_identity(kCards.second);
    check(!factory_reset_resume_sd(false), "mismatched card cannot resume reset");
    check(factory_reset_pending(), "mismatched card retains marker");
    check(has_exact_name(test_path("LumenFolio/factory-reset-photos"), "photo one.bin") &&
              has_exact_name(test_path("LumenFolio/factory-reset-photos"), "unknown.tmp"),
          "mismatched card staging untouched");
    check(has_exact_name(test_path("LumenFolio/factory-reset-components"), "weather.bin"),
          "mismatched card component backup untouched");

    board_sd_test_set_card_identity(kCards.first);
    check(factory_reset_resume_sd(false), "original card resumes reset");
    check(!factory_reset_pending(), "marker cleared after resume");
    check(factory_reset_epoch() == result.target_epoch, "publish reserved epoch once");
    check(!fs::exists(test_path("LumenFolio/factory-reset-photos")), "staging directory removed");
    check(!fs::exists(test_path("LumenFolio/factory-reset-components")), "component backup directory removed");
    check(has_exact_name(root_path, "unknown.tmp"), "staging unknown moved back to root");
    check(!has_frame_anywhere("weather.bin") && !has_frame_anywhere("LF-calendar.bin") &&
              !has_frame_anywhere("LF-memo.bin") && !has_frame_anywhere("LF-countdown.bin") &&
              !has_frame_anywhere("LF-countdown-abc.bin") &&
              read_bytes(test_path("LF-memo-123.bin")) == photo_frame(),
          "confirmed components removed and unrecognized files preserved after resume");

    {
        Fixture legacy_blank;
        std::vector<uint8_t> blank_memo(kBlankComponentMaxBytes);
        size_t blank_size = 0;
        check(build_canonical_blank_component(WidgetKind::memo, blank_memo.data(), blank_memo.size(),
                                              blank_size) && blank_size > 0,
              "build legacy blank memo");
        blank_memo.resize(blank_size);
        write_bytes(test_path("LumenFolio/LF-memo.bin"), blank_memo);
        hostSetSdSlotPresent(true);
        hostSetSdMountResult(ESP_OK);
        hostSetSdCardSerial(kCards.first.serial);
        board_sd_test_clear_card();
        check(board_sd_mount() == ESP_OK, "mount card with pre-existing blank template");
        check(read_bytes(test_path("LumenFolio/LF-memo.bin")) == blank_memo &&
                  !has_frame_anywhere("weather.bin") && !has_frame_anywhere("LF-calendar.bin") &&
                  !has_frame_anywhere("LF-countdown.bin"),
              "mount keeps pre-existing blank template untouched and creates no new ones");
    }

    Fixture preserve;
    seed_reset_settings_and_files();
    load_playlist(true);
    hostNvsPutU8("power", "shut_scr", 3);
    result = {};
    check(reset_current_card(true, result) == ESP_OK, "reset with low-power screen marker succeeds");
    verify_reset_nvs(true);
    check(factory_reset_resume_sd(true), "reset resume preserves low-power marker");
    check(hostNvsGetU8("power", "shut_scr") == 3, "low-power screen marker remains 3");

    Fixture empty_card;
    check(write_pending_marker(kCards.first) == ESP_OK, "empty-card test writes bound marker");
    board_sd_test_set_card_identity(kCards.second);
    check(!factory_reset_resume_sd(false), "empty replacement card cannot finish pending reset");
    check(factory_reset_pending(), "empty replacement card retains marker");
    const auto root_entries = directory_names(root_path);
    check(root_entries == std::vector<std::string>{"LumenFolio"} &&
              directory_names(test_path("LumenFolio")).empty(),
          "empty replacement card receives no files");
    board_sd_test_set_card_identity(kCards.first);
    check(board_sd_card_matches(kCards.first), "empty-card identity restored before resume");
    check(factory_reset_resume_sd(false), "original empty card finishes pending reset");
    check(!factory_reset_pending(), "original empty card clears marker");

    Fixture full_empty;
    result = {};
    check(reset_current_card(false, result) == ESP_OK, "empty card full reset succeeds");
    check(!result.rolled_back && result.counts.photos == 0, "empty card reset reports no photos");
    check(factory_reset_pending(), "empty card reset retains resume marker");
    verify_reset_playlist_defaults(false);
    check(factory_reset_resume_sd(false), "empty card reboot resume succeeds");
    check(!factory_reset_pending(), "empty card reboot clears marker");
    verify_reset_playlist_defaults(false);
}

void test_factory_reset_rollback_and_resume_interruptions()
{
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        const std::string original_playlist = read_text(test_path("LumenFolio/playlist.json"));
        hostArmFailure("factory.stage_move", 2);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL, "second photo staging failure returns error");
        check(result.rolled_back, "mid-stage failure rolls back cleanly");
        verify_factory_rollback_state(original_playlist);
    }
    for (const char *point_text : {"factory.cache_move", "sd.save_system_before_replace", "sd.save_system_after_replace"}) {
        const std::string point = point_text;
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        const std::string original_playlist = read_text(test_path("LumenFolio/playlist.json"));
        hostArmFailure(point);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL,
              "playlist write failure returns error " + point);
        check(result.rolled_back, "playlist write failure rolls back " + point);
        verify_factory_rollback_state(original_playlist);
    }
    for (const char *namespace_name : {"wifi", "nimble_bond", "power", "nvs.net80211"}) {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        const std::string original_playlist = read_text(test_path("LumenFolio/playlist.json"));
        hostNvsFailCommitsInNamespace(namespace_name, 1);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL,
              std::string("NVS erase commit failure returns error: ") + namespace_name);
        check(result.rolled_back,
              std::string("NVS erase commit failure rolls back: ") + namespace_name);
        verify_factory_rollback_state(original_playlist);
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        const std::string original_playlist = read_text(test_path("LumenFolio/playlist.json"));
        hostNvsFailCommitsInNamespace("lf_factory", 1);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL, "pending marker write failure returns error");
        check(result.rolled_back, "pending marker write failure cleans marker");
        verify_factory_rollback_state(original_playlist);
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostNvsFailCommitsInNamespace("lf_factory", 1);
        hostNvsFailEraseKey("lf_factory", "pending_v2", 1);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL,
              "unconfirmed marker write failure returns error");
        check(!result.rolled_back, "unconfirmed marker keeps reset pending");
        check(factory_reset_pending(), "unconfirmed marker remains bound to original card");
        check(has_exact_name(root_path, "photo one.bin") && has_exact_name(root_path, "照片.bin"),
              "unconfirmed marker failure leaves photos before reboot");
        check(factory_reset_resume_sd(false), "reboot finishes reset after unconfirmed marker");
        check(!factory_reset_pending(), "reboot clears unconfirmed marker");
        verify_reset_nvs(false);
        verify_reset_playlist_defaults();
    }
    for (const char *point_text :
         {"factory.resume_after_components", "factory.resume_after_sd", "factory.resume_after_playlist",
          "factory.resume_after_screen_marker", "factory.resume_after_epoch"}) {
        const std::string point = point_text;
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "reset succeeds before resume crash " + point);
        hostArmPowerLoss({point});
        bool crashed = false;
        try {
            (void)factory_reset_resume_sd(false);
        } catch (const HostPowerLoss &loss) {
            crashed = loss.point == point;
        }
        check(crashed, "resume power loss injected at " + point);
        check(factory_reset_pending(), "marker survives interrupted resume " + point);
        check(factory_reset_resume_sd(false), "retry completes interrupted resume " + point);
        check(!factory_reset_pending(), "marker clears after resumed reset " + point);
        check(factory_reset_epoch() == 1, "retry publishes the original epoch " + point);
        check(!has_frame_anywhere("photo one.bin") && !has_frame_anywhere("照片.bin"),
              "photos remain removed after interrupted resume " + point);
        check(!has_frame_anywhere("weather.bin") && !has_frame_anywhere("LF-calendar.bin") &&
                  !has_frame_anywhere("LF-memo.bin") && !has_frame_anywhere("LF-countdown.bin") &&
                  !has_frame_anywhere("LF-countdown-abc.bin") &&
                  has_exact_name(root_path, "LF-memo-123.bin") &&
                  has_exact_name(root_path, "unknown.bin"),
              "confirmed components removed and unknown files survive interrupted resume " + point);
        verify_reset_nvs(false);
        verify_reset_playlist_defaults();
        check(reset_current_card(false, result) == ESP_OK && result.target_epoch == 2 &&
                  factory_reset_resume_sd(false) && factory_reset_epoch() == 2, "second transaction advances once");
    }
}

void test_factory_reset_power_loss_resume()
{
    for (const char *point_text :
         {"factory.after_marker", "factory.stage_before_move", "factory.stage_after_move",
          "factory.component_stage_after_move", "factory.cache_after_move",
          "factory.after_stage", "factory.after_settings", "factory.after_playlist"}) {
        const std::string point = point_text;
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostArmPowerLoss({point});
        ResetApplyResult result = {};
        bool crashed = false;
        try {
            reset_current_card(false, result);
        } catch (const HostPowerLoss &loss) {
            crashed = loss.point == point;
        }
        check(crashed, "factory power loss injected at " + point);
        check(factory_reset_pending(), "pending marker survives " + point);
        check(factory_reset_resume_sd(false), "reboot resume completes " + point);
        check(!factory_reset_pending(), "marker cleared after resume " + point);
        check(!has_frame_anywhere("photo one.bin") && !has_frame_anywhere("照片.bin"),
              "user photos removed after resume " + point);
        check(!has_frame_anywhere("weather.bin") && !has_frame_anywhere("LF-calendar.bin") &&
                  !has_frame_anywhere("LF-memo.bin") && !has_frame_anywhere("LF-countdown.bin") &&
                  !has_frame_anywhere("LF-countdown-abc.bin") &&
                  has_exact_name(root_path, "LF-memo-123.bin") &&
                  has_exact_name(root_path, "unknown.bin") && has_exact_name(root_path, "notes.txt"),
              "confirmed components removed and unknown files preserved after resume " + point);
        verify_reset_nvs(false);
        verify_reset_playlist_defaults();
    }
}

void test_factory_reset_marker_fail_closed()
{
    {
        Fixture fixture;
        write_bytes(test_path("image/test.bin"), photo_frame());
        hostArmFailure("factory.scan_directory");
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL && !factory_reset_pending() &&
                  has_frame_anywhere("test.bin"), "unreadable directory aborts preflight");
    }
    {
        Fixture fixture;
        write_bytes(test_path("photo.bin"), photo_frame());
        hostNvsPutStr("wifi", "ssid", "legacy-net");
        hostNvsPutU8("lf_factory", "pending", 1);
        check(factory_reset_pending(), "legacy marker detected");
        check(factory_reset_resume_pending(false), "legacy early cleanup runs");
        check(!hostNvsHas("wifi", "ssid"), "legacy marker clears user settings");
        check(!factory_reset_resume_sd(false), "legacy unbound marker refuses SD reset");
        check(has_exact_name(root_path, "photo.bin"), "legacy marker leaves photo untouched");
        check(hostNvsGetU8("lf_factory", "pending") == 1, "legacy marker retained for explicit service");
    }
    {
        Fixture fixture;
        write_bytes(test_path("photo.bin"), photo_frame());
        hostNvsPutStr("wifi", "ssid", "corrupt-net");
        std::vector<uint8_t> corrupt(kResetMarkerBytes, 0x5a);
        hostNvsPutBlob("lf_factory", "pending_v2", corrupt.data(), corrupt.size());
        check(factory_reset_pending(), "corrupt marker detected");
        check(factory_reset_resume_pending(false), "corrupt marker reports pending");
        check(hostNvsGetStr("wifi", "ssid") == "corrupt-net", "corrupt marker does not rewrite NVS");
        check(!factory_reset_resume_sd(false), "corrupt marker refuses SD reset");
        check(has_exact_name(root_path, "photo.bin"), "corrupt marker leaves photo untouched");
        check(hostNvsHas("lf_factory", "pending_v2"), "corrupt marker retained");
    }
    {
        Fixture fixture;
        write_bytes(test_path("photo.bin"), photo_frame());
        hostNvsPutStr("wifi", "ssid", "type-mismatch");
        hostNvsPutU8("lf_factory", "pending_v2", 1);
        check(factory_reset_pending(), "type-mismatched marker detected");
        check(factory_reset_resume_pending(false), "type-mismatched marker reports pending");
        check(hostNvsGetStr("wifi", "ssid") == "type-mismatch", "type-mismatched marker leaves settings");
        check(!factory_reset_resume_sd(false), "type-mismatched marker refuses SD reset");
        check(has_exact_name(root_path, "photo.bin"), "type-mismatched marker leaves photo untouched");
        check(hostNvsGetU8("lf_factory", "pending_v2") == 1, "type-mismatched marker retained");
    }
    {
        Fixture fixture;
        write_bytes(test_path("photo.bin"), photo_frame());
        check(write_pending_marker(kCards.first) == ESP_OK, "unmounted test writes bound marker");
        board_sd_test_clear_card();
        check(!factory_reset_resume_sd(false), "unmounted card cannot finish pending reset");
        check(factory_reset_pending(), "unmounted card retains marker");
        check(has_exact_name(root_path, "photo.bin"), "unmounted card leaves photo untouched");
        board_sd_test_set_card_identity(kCards.first);
        check(board_sd_card_matches(kCards.first), "remounted card identity restored");
        check(factory_reset_resume_sd(false), "original card finishes reset after remount");
        check(!factory_reset_pending(), "remount completes marker cleanup");
        check(!has_exact_name(root_path, "photo.bin"), "remount removes ordinary photo");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        check(write_pending_marker(kCards.first) == ESP_OK, "existing-marker test seeds bound marker");
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_ERR_NOT_ALLOWED,
              "apply refuses to start while a marker is pending");
        check(factory_reset_pending(), "pending marker blocks a second reset");
        check(has_exact_name(root_path, "photo one.bin") && has_exact_name(root_path, "照片.bin"),
              "pending marker leaves photos untouched before resume");
        check(hostNvsGetStr("wifi", "ssid") == "user-net", "pending marker leaves Wi-Fi untouched before resume");
    }
}

void test_http_reset_response_and_ble_cleanup()
{
    Fixture fixture;
    seed_reset_settings_and_files();
    load_playlist(true);
    hostClearEvents();
    const std::string body = R"({"confirm":true})";
    httpd_req_t request = {};
    request.method = HTTP_POST;
    request.content_len = body.size();
    request.host_body = body.data();
    request.host_body_size = body.size();
    request.host_trusted_ble = 1;
    const std::string target = current_reset_target();
    request.host_frame_target = target.c_str();
    bool rebooted = false;
    try {
        handle_factory_reset(&request);
    } catch (const HostReboot &) {
        rebooted = true;
    }
    check(rebooted, "successful reset never returns before reboot");
    check(hostResponseStatus() == "200 OK", "factory reset returns 200 OK");
    check(hostResponseBody().find("\"ok\":true") != std::string::npos, "success body confirms reset");
    check(hostResponseBody().find("\"reboot_in_ms\":1500") != std::string::npos, "response carries reboot delay");
    check(hostResponseBody().find("\"photos_removed\":2") != std::string::npos,
          "response reports staged photo count");
    check(hostResponseBody().find("\"factory_reset_epoch\":1") != std::string::npos,
          "successful response returns the reserved epoch");
    check(hostFactoryResetCommitted(), "reset commit state set");
    check(hostBleSuspendCount() == 1 && hostWifiStopCount() == 1, "wireless stopped after response");
    int response_index = -1;
    int delay_index = -1;
    int ble_index = -1;
    int wifi_index = -1;
    int restart_index = -1;
    for (size_t index = 0; index < hostEvents().size(); ++index) {
        const auto &event = hostEvents()[index];
        if (event.name == "http_resp_sendstr") response_index = static_cast<int>(index);
        if (event.name == "vTaskDelay") delay_index = static_cast<int>(index);
        if (event.name == "ble_suspend") ble_index = static_cast<int>(index);
        if (event.name == "wifi_stop") wifi_index = static_cast<int>(index);
        if (event.name == "restart") restart_index = static_cast<int>(index);
    }
    check(response_index >= 0 && response_index < delay_index && delay_index < ble_index &&
              ble_index < wifi_index && wifi_index < restart_index,
          "response precedes delay, BLE suspend, Wi-Fi stop and restart");
    check(delay_index >= 0 && hostEvents()[delay_index].value == 1500, "reboot delay is 1500 ms");
    check(factory_reset_pending(), "reboot retains marker for next boot cleanup");
    hostNvsPutBlob("nimble_bond", "peer_sec_0", "late-write", 10);
    hostNvsPutStr("wifi", "ssid", "late-net");
    hostNvsPutStr("wifi", "password", "late-password");
    hostNvsPutU8("wifi", "standby", 2);
    hostNvsPutStr("qweather", "jwt", "late-jwt");
    hostNvsPutU8("power", "shut_scr", 2);
    set_display_reference(kCards.first.serial, "late.bin");
    hostNvsPutStr("nvs.net80211", "sta.ssid", "late-driver");
    board_sd_test_set_card_identity(kCards.first);
    check(factory_reset_resume_sd(false), "next boot removes late BLE bond writeback");
    check(!hostNvsHas("nimble_bond", "peer_sec_0"), "late BLE writeback cannot survive reboot resume");
    check(!hostNvsHas("wifi", "ssid") && !hostNvsHas("wifi", "password") &&
              !hostNvsHas("wifi", "standby"),
          "late Wi-Fi writeback cannot survive reboot resume");
    check(hostNvsGetStr("qweather", "jwt") == "late-jwt", "updated weather credential survives resume");
    check(!hostNvsHas("power", "frame_v1") && !hostNvsHas("power", "shut_scr"),
          "late display state cannot survive reboot resume");
    check(!hostNvsHas("nvs.net80211", "sta.ssid"),
          "late Wi-Fi driver writeback cannot survive reboot resume");
    const auto irk = hostNvsGet("nimble_bond", "local_irk_0");
    check(irk && std::string(irk->begin(), irk->end()) == "irk-identity", "late cleanup still keeps local IRK");
    check(hostNvsGetU8("power", "chg_drop_mv") == 183, "late cleanup still keeps battery calibration");

    Fixture untrusted;
    hostClearEvents();
    hostResetHttp();
    hostResetAppState();
    request = {};
    request.method = HTTP_POST;
    request.content_len = body.size();
    request.host_body = body.data();
    request.host_body_size = body.size();
    request.host_trusted_ble = 0;
    request.host_frame_target = target.c_str();
    check(handle_factory_reset(&request) == ESP_OK, "untrusted reset returns HTTP error");
    check(hostResponseStatus() == "403 Forbidden", "untrusted reset forbidden");
    check(!hostFactoryResetCommitted() && hostCancelCount() == 0, "forbidden reset has no side effects");

    Fixture missing_target;
    seed_reset_settings_and_files();
    load_playlist(true);
    hostClearEvents();
    request = {};
    request.method = HTTP_POST;
    request.content_len = body.size();
    request.host_body = body.data();
    request.host_body_size = body.size();
    request.host_trusted_ble = 1;
    check(handle_factory_reset(&request) == ESP_OK, "missing target returns HTTP error");
    check(hostResponseStatus() == "409 Conflict", "missing target rejected");
    check(!hostFactoryResetCommitted() && hostCancelCount() == 0,
          "missing target has no side effects");

    Fixture stale_target;
    seed_reset_settings_and_files();
    load_playlist(true);
    hostClearEvents();
    request = {};
    request.method = HTTP_POST;
    request.content_len = body.size();
    request.host_body = body.data();
    request.host_body_size = body.size();
    request.host_trusted_ble = 1;
    request.host_frame_target = "wrong-card";
    check(handle_factory_reset(&request) == ESP_OK, "stale target returns HTTP error");
    check(hostResponseStatus() == "409 Conflict", "stale target rejected");
    check(!hostFactoryResetCommitted() && !factory_reset_pending() &&
              has_exact_name(root_path, "photo one.bin"),
          "stale target leaves files and marker untouched");

    std::vector<std::string> invalid_bodies = {
        "",
        R"({"confirm":false})",
        R"({"confirm":1})",
        R"({"confirm":"true"})",
        R"({"confirm":true,"x":1})",
        R"({"confirm":true,"confirm":true})",
        R"({"confirm":true} )",
        R"( {"confirm":true})",
        "{\"confirm\":true}\n",
        R"({"confirm":true,"note":"\u0000"})",
        R"({"confirm":true,})",
        R"({"con\u0066irm":true})",
    };
    std::string raw_null = R"({"confirm":true})";
    raw_null[10] = '\0';
    invalid_bodies.push_back(raw_null);
    for (const auto &bad : invalid_bodies) {
        Fixture invalid;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostClearEvents();
        request = {};
        request.method = HTTP_POST;
        request.content_len = bad.size();
        request.host_body = bad.data();
        request.host_body_size = bad.size();
        request.host_trusted_ble = 1;
        request.host_frame_target = target.c_str();
        check(handle_factory_reset(&request) == ESP_OK, "malformed confirm returns HTTP error");
        check(hostResponseStatus() == "400 Bad Request", "malformed confirm rejected: " + bad);
        check(!hostFactoryResetCommitted() && hostCancelCount() == 0,
              "malformed confirm has no side effects: " + bad);
        check(has_exact_name(root_path, "photo one.bin") && !factory_reset_pending(),
              "malformed confirm leaves files and marker untouched: " + bad);
    }

    Fixture pending_response;
    seed_reset_settings_and_files();
    load_playlist(true);
    hostNvsFailCommitsInNamespace("lf_factory", 1);
    hostNvsFailEraseKey("lf_factory", "pending_v2", 1);
    hostClearEvents();
    hostResetHttp();
    request = {};
    request.method = HTTP_POST;
    request.content_len = body.size();
    request.host_body = body.data();
    request.host_body_size = body.size();
    request.host_trusted_ble = 1;
    request.host_frame_target = target.c_str();
    rebooted = false;
    try {
        handle_factory_reset(&request);
    } catch (const HostReboot &) {
        rebooted = true;
    }
    check(rebooted, "unconfirmed reset marker still reboots after response");
    check(hostResponseStatus() == "500 Internal Server Error", "unconfirmed marker returns reset_pending");
    check(hostResponseBody().find("\"code\":\"reset_pending\"") != std::string::npos,
          "unconfirmed marker response tells caller reset is pending");
    response_index = -1;
    delay_index = -1;
    ble_index = -1;
    restart_index = -1;
    for (size_t index = 0; index < hostEvents().size(); ++index) {
        const auto &event = hostEvents()[index];
        if (event.name == "http_resp_sendstr") response_index = static_cast<int>(index);
        if (event.name == "vTaskDelay") delay_index = static_cast<int>(index);
        if (event.name == "ble_suspend") ble_index = static_cast<int>(index);
        if (event.name == "restart") restart_index = static_cast<int>(index);
    }
    check(response_index >= 0 && response_index < delay_index && delay_index < ble_index &&
              ble_index < restart_index,
          "pending reset response precedes delay: BLE suspend and restart");
    board_sd_test_set_card_identity(kCards.first);
    check(factory_reset_resume_sd(false), "pending response reboot completes reset");
    check(!factory_reset_pending(), "pending response recovery clears marker");
    verify_reset_nvs(false);
    verify_reset_playlist_defaults();
}

void test_factory_reset_screen_marker_and_power_boundary()
{
    check(factory_reset_screen_allowed(true, false, false), "normal power allows factory screen");
    check(!factory_reset_screen_allowed(false, false, false),
          "protect or shutdown power defers factory screen");
    check(!factory_reset_screen_allowed(true, true, false),
          "preserved low-power screen has priority");
    check(!factory_reset_screen_allowed(true, false, true),
          "sleep transition defers factory screen");

    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "screen marker reset apply succeeds");
        check(!hostNvsHas("lf_factory", "screen_v1"),
              "screen marker waits until reboot resume completes");
        check(factory_reset_resume_pending(false), "early pending cleanup runs before SD");
        check(!hostNvsHas("lf_factory", "screen_v1"),
              "early pending cleanup does not create screen marker");
        check(factory_reset_resume_sd(false), "screen marker reboot resume succeeds");
        check(!factory_reset_pending(), "screen marker resume clears reset pending");
        check(factory_reset_screen_pending(), "screen marker exists after successful resume");
        const auto initial = hostNvsGet("lf_factory", "screen_v1");
        check(initial && initial->size() == 16, "screen marker stores versioned 16-byte payload");

        check(!factory_reset_claim_screen(false), "unsafe power does not claim screen marker");
        check(hostNvsGet("lf_factory", "screen_v1") == initial,
              "unsafe power leaves screen marker bytes unchanged");
        check(factory_reset_claim_screen(true), "safe power claims first screen attempt");
        const auto claimed = hostNvsGet("lf_factory", "screen_v1");
        check(claimed && initial && *claimed != *initial, "claim increments attempt counter");
        check(factory_reset_screen_pending(), "claimed marker remains until finish");
        check(factory_reset_finish_screen(false) == ESP_OK, "incomplete screen keeps marker");
        check(hostNvsGet("lf_factory", "screen_v1") == claimed,
              "incomplete screen preserves attempt count");
        check(factory_reset_finish_screen(true) == ESP_OK, "completed screen clears marker");
        check(!factory_reset_screen_pending() && !hostNvsHas("lf_factory", "screen_v1"),
              "completed screen marker removed");
        check(!factory_reset_claim_screen(true), "missing marker cannot be claimed");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "attempt-bound reset succeeds");
        check(factory_reset_resume_sd(false), "attempt-bound resume succeeds");
        for (int attempt = 1; attempt <= 3; ++attempt) {
            check(factory_reset_claim_screen(true),
                  "bounded screen attempt " + std::to_string(attempt));
            check(factory_reset_screen_pending(),
                  "bounded screen marker retained " + std::to_string(attempt));
        }
        check(!factory_reset_claim_screen(true), "fourth screen attempt is refused");
        check(!factory_reset_screen_pending() && !hostNvsHas("lf_factory", "screen_v1"),
              "exhausted screen marker is cleared");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostNvsPutBlob("lf_factory", "screen_v1", "bad-marker", 10);
        check(!factory_reset_screen_pending(), "malformed screen marker is not pending");
        check(!factory_reset_claim_screen(true), "malformed screen marker cannot be claimed");
        check(!hostNvsHas("lf_factory", "screen_v1"), "malformed screen marker is cleaned");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostNvsPutU8("lf_factory", "screen_v1", 1);
        check(!factory_reset_screen_pending(), "type-mismatched screen marker is not pending");
        check(!factory_reset_claim_screen(true), "type-mismatched screen marker cannot be claimed");
        check(!hostNvsHas("lf_factory", "screen_v1"), "type-mismatched screen marker is cleaned");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostArmFailure("factory.stage_move", 2);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_FAIL, "failed reset returns error");
        check(result.rolled_back, "failed reset rolls back");
        check(!hostNvsHas("lf_factory", "screen_v1"), "failed reset creates no screen marker");
        check(!factory_reset_resume_sd(false), "failed reset has nothing to resume");
        check(!hostNvsHas("lf_factory", "screen_v1"), "failed resume creates no screen marker");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "marker failure reset succeeds");
        hostNvsFailCommitsInNamespace("lf_factory", 1);
        check(!factory_reset_resume_sd(false), "screen marker write failure keeps reset pending");
        check(factory_reset_pending(), "reset pending survives screen marker write failure");
        check(factory_reset_resume_sd(false), "retry resume writes screen marker and completes");
        check(!factory_reset_pending() && factory_reset_screen_pending(),
              "retry leaves screen marker after pending clears");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "resume fault reset succeeds");
        hostArmPowerLoss({"factory.resume_after_screen_marker"});
        bool crashed = false;
        try {
            (void)factory_reset_resume_sd(false);
        } catch (const HostPowerLoss &loss) {
            crashed = loss.point == "factory.resume_after_screen_marker";
        }
        check(crashed, "power loss after screen marker is injected");
        check(factory_reset_pending(), "pending reset survives power loss after screen marker");
        check(factory_reset_screen_pending(), "screen marker survives power loss after marker write");
        check(factory_reset_resume_sd(false), "retry completes reset after screen marker power loss");
        check(!factory_reset_pending() && factory_reset_screen_pending(),
              "screen marker remains after recovery completes");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        hostNvsPutU8("power", "shut_scr", 3);
        ResetApplyResult result = {};
        check(reset_current_card(true, result) == ESP_OK, "low-power reset succeeds");
        check(factory_reset_resume_sd(true), "low-power resume succeeds");
        check(hostNvsGetU8("power", "shut_scr") == 3, "low-power screen state preserved");
        check(factory_reset_screen_pending(), "low-power reset records deferred screen");
        check(!factory_reset_claim_screen(false), "low-power boot does not claim deferred screen");
        check(factory_reset_screen_pending(), "low-power boot preserves deferred screen");
    }
    {
        Fixture fixture;
        seed_reset_settings_and_files();
        load_playlist(true);
        ResetApplyResult result = {};
        check(reset_current_card(false, result) == ESP_OK, "finish failure reset succeeds");
        check(factory_reset_resume_sd(false), "finish failure resume succeeds");
        check(factory_reset_claim_screen(true), "finish failure claim succeeds");
        hostNvsFailEraseKey("lf_factory", "screen_v1", 1);
        check(factory_reset_finish_screen(true) == ESP_FAIL,
              "screen marker clear failure is reported");
        check(factory_reset_screen_pending(), "screen marker retained after clear failure");
        check(factory_reset_finish_screen(true) == ESP_OK, "screen marker clear retry succeeds");
        check(!factory_reset_screen_pending(), "screen marker cleared after retry");
    }
}

void test_city_slots()
{
    Fixture fixture;
    std::vector<uint8_t> first(kWeatherCityBitmapBytes, 0x55);
    std::vector<uint8_t> second(kWeatherCityBitmapBytes, 0xaa);
    std::vector<uint8_t> buffer(kWeatherCityBitmapBytes);
    const auto old_crc = weather_city_bitmap_crc(first.data(), first.size());
    const auto new_crc = weather_city_bitmap_crc(second.data(), second.size());
    write_bytes(test_path("LumenFolio/weather.city"), first);
    check(board_sd_stage_city(old_crc, second.data()) == ESP_OK, "stage second city");
    check(board_sd_read_city(old_crc, buffer.data()) && buffer == first, "before config commit old city survives");
    check(board_sd_read_city(new_crc, buffer.data()) && buffer == second, "after commit new city selected");
    first[0] = 0;
    check(board_sd_stage_city(new_crc, first.data()) == ESP_OK, "alternate city slot");
    check(board_sd_read_city(new_crc, buffer.data()) && buffer == second, "second slot protected");
}

void test_large_playlist()
{
    Fixture fixture;
    for (int i = 0; i < 129; ++i) {
        write_bytes(test_path("photo" + std::to_string(i) + ".bin"), photo_frame());
    }
    write_playlist(R"({"enabled":true,"minutes":5,"order":["photo128.bin"],"photos":{}})");
    load_playlist();
    check(playlist_frame_count() == 129, "count includes the 129th frame");
    check(playlist_frame_index("photo128.bin") == 0, "custom order includes newest file");
    char path[256] = {};
    check(playlist_frame_at(128, path, sizeof(path)) == ESP_OK, "last index is accessible");
}

void test_manual_weather()
{
    Fixture fixture;
    write_bytes(test_path("weather.bin"), photo_frame());
    write_playlist(R"({"enabled":true,"minutes":30,"photos":{"weather.bin":{"enabled":false,"minutes":15}},"weather":{"enabled":false,"minutes":15,"hours":12,"latitude":31.23,"longitude":121.47,"location_configured":true}})");
    load_playlist();
    check(!playlist_can_display("weather.bin", true), "manual weather requires credentials");
    hostNvsPutBlob("qweather", "jwt", "test", 4);
    check(playlist_can_display("weather.bin", true), "manual weather ignores disabled carousel");
    check(!playlist_can_display("weather.bin", false), "manual weather leaves automatic display disabled");
    write_playlist(R"({"enabled":true,"minutes":30,"photos":{},"weather":{"enabled":false,"minutes":15,"hours":12,"location_configured":false}})");
    load_playlist();
    check(!playlist_can_display("weather.bin", true), "manual weather requires confirmed location");
}

void test_weather_interval()
{
    Fixture fixture;
    hostNvsPutBlob("qweather", "jwt", "test", 4);
    write_bytes(test_path("weather.bin"), photo_frame());
    write_playlist(R"({"enabled":false,"minutes":30,"photos":{"weather.bin":{"enabled":true,"minutes":15}},"weather":{"enabled":true,"minutes":15,"hours":12,"latitude":31.23,"longitude":121.47,"location_configured":true}})");
    load_playlist();
    for (int i = 0; i < 4; ++i) {
        playlist_shown("weather.bin", false);
        check(playlist_sleep_seconds() == 600, "weather uses normal maintenance wake");
        hostAdvanceSeconds(899);
        check(!playlist_due(), "weather must not retry before configured interval");
        hostAdvanceSeconds(2);
        check(playlist_due(), "weather must not back off after repeated failures");
    }
}

void test_display_coalescing()
{
    using lumenfolio::CompletedDisplay;
    using lumenfolio::DisplayRequest;
    const CompletedDisplay shown{"图A.bin", 42, 1000};
    const DisplayRequest repeated{display_cmd::pick_sd, "图a.BIN", 0, 998};
    const DisplayRequest upload{display_cmd::pick_sd, "图A.bin", 7, 997};
    const DisplayRequest other{display_cmd::pick_sd, "图B.bin", 0, 999};
    check(shown.covers(repeated, 42), "merge same image requested during refresh across transports");
    check(!shown.covers(other, 42), "different target remains queued");
    check(!shown.covers(repeated, 43), "gallery change forces reread");
    check(!shown.covers(upload, 42), "new upload keeps its own completion");
    check(repeated.preserves_upload(upload), "later pick keeps upload tracking");
    check(!other.preserves_upload(upload), "different target supersedes upload");
    check(!upload.preserves_upload(repeated), "upload supersedes earlier pick");
    auto retry = repeated;
    retry.submitted_us = 1001;
    check(!shown.covers(retry, 42), "idle same-image refresh remains available");
    check(!retry.preserves_upload(repeated), "last pick timestamp wins across completion");
    check(!CompletedDisplay{}.covers(repeated, 42), "failed first display cannot swallow retry");
    check(!shown.covers({display_cmd::refresh, {}, 0, 998}, 42), "explicit refresh is independent");
}

void test_daily_display_overlap()
{
    Fixture fixture;
    for (const char *name : {"a.bin", "b.bin", "c.bin"}) write_bytes(test_path(name), photo_frame());
    const int minute = static_cast<int>(((std::time(nullptr) + 28800) % 86400) / 60);
    write_playlist(R"({"enabled":true,"minutes":5,"order":["a.bin","b.bin","c.bin"],"photos":{"c.bin":{"enabled":false,"minutes":0,"daily_minute":)" +
                   std::to_string(minute) + R"(}}})");
    load_playlist();
    playlist_shown("a.bin", true);
    check(playlist_due(), "manual different image preserves due insertion");
    playlist_shown("c.bin", false);
    check(playlist_due(), "failed manual refresh preserves due insertion");
    playlist_shown("c.bin", true, false);
    check(playlist_due(), "stale content cannot consume insertion");
    playlist_shown("C.BIN", true);
    check(!playlist_due(), "successful same-image refresh consumes insertion once");

    load_playlist();
    playlist_resume("a.bin", 0);
    char name[BOARD_SD_FRAME_NAME_BYTES]{};
    check(playlist_next(name, sizeof(name)) && !strcmp(name, "c.bin"), "insert excluded image");
    playlist_shown(name, true);
    check(!playlist_due(), "inserted image gets its full interval");
    hostAdvanceSeconds(301);
    check(playlist_next(name, sizeof(name)) && !strcmp(name, "b.bin"), "resume original rotation cursor");
}

void test_failed_rotation()
{
    Fixture fixture;
    for (const char *name : {"a.bin", "bad.bin", "b.bin"}) write_bytes(test_path(name), photo_frame());
    write_playlist(R"({"enabled":true,"minutes":5,"order":["a.bin","bad.bin","b.bin"],"photos":{}})");
    load_playlist();
    playlist_resume("a.bin", 0);
    hostAdvanceSeconds(301);
    char name[BOARD_SD_FRAME_NAME_BYTES] = {};
    check(playlist_next(name, sizeof(name)) && !strcmp(name, "bad.bin"), "first rotation target");
    playlist_shown(name, false);
    playlist_current(name, sizeof(name));
    check(!strcmp(name, "a.bin"), "failed frame is not the visible frame");
    playlist_resume("a.bin", 0);
    hostAdvanceSeconds(61);
    check(!playlist_due(), "failure does not retry each minute");
    hostAdvanceSeconds(240);
    check(playlist_next(name, sizeof(name)) && !strcmp(name, "b.bin"), "skip failed target after sleep");
    playlist_shown(name, true);
}

void test_sd_hotplug_state_machine()
{
    {
        Fixture fixture;
        hostSetSdSlotPresent(true);
        hostSetSdMountResult(ESP_OK);
        hostSetSdCardSerial(kCards.first.serial);
        check(board_sd_mount() == ESP_OK, "mount before busy card swap");
        board_sd_hotplug_init(1000);
        check(board_sd_hotplug_wait_ms(1000) == 30000, "stable slot keeps an independent 30s fallback");
        hostSetSdSlotPresent(false);
        board_sd_hotplug_tick(1400, false);
        check(board_sd_hotplug_wait_ms(1400) == 80, "removal debounce deadline");
        board_sd_hotplug_tick(1500, false);
        hostSetSdCardSerial(kCards.second.serial);
        hostSetSdSlotPresent(true);
        board_sd_hotplug_tick(1600, false);
        board_sd_hotplug_tick(1900, false);
        check(board_sd_hotplug_tick(2000, true).event == board_sd_hotplug_event::removed,
              "confirmed removal survives insertion while busy");
        check(board_sd_hotplug_tick(2050, true).event == board_sd_hotplug_event::mounted &&
              board_sd_serial() == kCards.second.serial, "new card gets fresh mount");
        board_sd_unmount();
    }
    {
        Fixture fixture;
        hostSetSdSlotPresent(true);
        hostSetSdMountResult(ESP_OK);
        hostSetSdCardSerial(kCards.first.serial);
        check(board_sd_mount() == ESP_OK, "hotplug fixture mounts first card");
        check(board_sd_mounted(), "hotplug fixture card is mounted");

        board_sd_hotplug_init(1000);
        hostSetSdSlotPresent(false);
        board_sd_hotplug_result result = board_sd_hotplug_tick(1050, true);
        check(result.event == board_sd_hotplug_event::none && board_sd_mounted(),
              "short removal bounce is debounced");
        hostSetSdSlotPresent(true);
        result = board_sd_hotplug_tick(1070, true);
        result = board_sd_hotplug_tick(1300, true);
        check(result.event == board_sd_hotplug_event::none && board_sd_mounted(),
              "reinserted bounce leaves mounted card untouched");

        hostSetSdSlotPresent(false);
        result = board_sd_hotplug_tick(1400, false);
        result = board_sd_hotplug_tick(1500, false);
        check(result.event == board_sd_hotplug_event::none && board_sd_mounted(),
              "removal waits without storage transaction lock");
        result = board_sd_hotplug_tick(1510, true);
        check(result.event == board_sd_hotplug_event::removed, "deferred removal reports once lock is available");
        check(result.card.serial == kCards.first.serial, "removed event carries old card identity");
        check(!board_sd_mounted(), "confirmed removal unmounts file system");

        hostSetSdCardSerial(kCards.second.serial);
        hostSetSdMountResult(ESP_FAIL);
        hostSetSdSlotPresent(true);
        result = board_sd_hotplug_tick(1600, true);
        result = board_sd_hotplug_tick(1720, true);
        check(result.event == board_sd_hotplug_event::mount_failed && result.error == ESP_FAIL &&
                  !board_sd_mounted(),
              "insertion mount failure is reported without formatting");
        result = board_sd_hotplug_tick(1800, true);
        check(result.event == board_sd_hotplug_event::none, "mount retry waits for backoff deadline");
        result = board_sd_hotplug_tick(1970, true);
        check(result.event == board_sd_hotplug_event::mount_failed, "second mount attempt uses doubled backoff");
        result = board_sd_hotplug_tick(2469, true);
        check(result.event == board_sd_hotplug_event::none, "doubled backoff deadline is enforced");
        hostSetSdMountResult(ESP_OK);
        result = board_sd_hotplug_tick(2470, true);
        check(result.event == board_sd_hotplug_event::mounted && result.error == ESP_OK,
              "automatic remount succeeds without changing slot state");
        check(result.card.serial == kCards.second.serial, "remount reports replacement card identity");
        check(board_sd_mounted(), "replacement card is mounted");
        board_sd_card_id mounted = {};
        check(board_sd_card_identity(mounted) == ESP_OK && mounted.serial == kCards.second.serial,
              "mounted identity matches the replacement card");

        // 模拟 135 ms 快拔插：ISR 见到高电平后采样时 CD 已回低，仍须卸载旧卡并重走插入消抖换读新卡。
        hostSetSdCardSerial(kCards.first.serial);
        board_sd_hotplug_mark_removed(2600);
        result = board_sd_hotplug_tick(2600, true);
        check(result.event == board_sd_hotplug_event::removed && !board_sd_mounted(),
              "coalesced fast swap unmounts stale card");
        check(board_sd_hotplug_tick(2719, true).event == board_sd_hotplug_event::none,
              "coalesced fast swap waits insert debounce");
        result = board_sd_hotplug_tick(2720, true);
        check(result.event == board_sd_hotplug_event::mounted && result.card.serial == kCards.first.serial,
              "coalesced fast swap remounts and refreshes CID");

        // 模拟运行超过 24.86 天后 USB 交还重挂，无在途退避时不能把旧重试截止值判为未来时间。
        check(board_sd_unmount() == ESP_OK, "unmount succeeds before long-uptime wrap check");
        result = board_sd_hotplug_tick(2720U + 0x80000001U, true);
        check(result.event == board_sd_hotplug_event::mounted && board_sd_mounted(),
              "long-uptime wrap does not stall remount without scheduled backoff");

        int mount_events = 0;
        int unmount_events = 0;
        bool never_formats = true;
        for (const auto &event : hostEvents()) {
            if (event.name == "sd_mount") {
                ++mount_events;
                if (event.text != "keep") never_formats = false;
            } else if (event.name == "sd_unmount") {
                ++unmount_events;
            }
        }
        check(mount_events >= 3, "hotplug exercised failed retries and successful remount");
        check(unmount_events >= 1, "hotplug exercised unmount");
        check(never_formats, "hotplug mount always keeps format_if_mount_failed disabled");

        write_bytes(test_path("photo.bin"), photo_frame());
        write_playlist(R"({"enabled":false,"minutes":60,"order":["photo.bin"],"photos":{}})");
        load_playlist(true);
        playlist_resume("photo.bin", 12);
        char current[BOARD_SD_FRAME_NAME_BYTES] = {};
        playlist_current(current, sizeof(current));
        check(std::strcmp(current, "photo.bin") == 0, "playlist resume state established before remount");
        check(playlist_reload_after_remount(true) == ESP_OK, "same-card remount reloads playlist");
        playlist_current(current, sizeof(current));
        check(std::strcmp(current, "photo.bin") == 0, "same-card remount retains restore cursor");
        check(playlist_reload_after_remount(false) == ESP_OK, "different-card remount reloads playlist");
        playlist_current(current, sizeof(current));
        check(current[0] == '\0', "different-card remount clears old restore cursor");
    }
}

std::vector<uint8_t> make_valid_lth2(size_t payload_bytes, uint8_t fill)
{
    std::vector<uint8_t> lth2(kBoardSdThumbHeaderBytes + payload_bytes, fill);
    std::memcpy(lth2.data(), "LTH2", 4);
    const uint16_t width = static_cast<uint16_t>(EPD_FRAME_WIDTH / 2);
    const uint16_t height = static_cast<uint16_t>(EPD_FRAME_HEIGHT / 2);
    lth2[4] = static_cast<uint8_t>(width & 0xff);
    lth2[5] = static_cast<uint8_t>(width >> 8);
    lth2[6] = static_cast<uint8_t>(height & 0xff);
    lth2[7] = static_cast<uint8_t>(height >> 8);
    return lth2;
}

void write_u32_le_vec(uint8_t *dst, uint32_t value)
{
    dst[0] = static_cast<uint8_t>(value & 0xff);
    dst[1] = static_cast<uint8_t>((value >> 8) & 0xff);
    dst[2] = static_cast<uint8_t>((value >> 16) & 0xff);
    dst[3] = static_cast<uint8_t>((value >> 24) & 0xff);
}

bool set_file_mtime_unix(const fs::path &path, int64_t epoch_seconds)
{
    HANDLE handle = CreateFileW(path.c_str(), FILE_WRITE_ATTRIBUTES,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) return false;
    const uint64_t ticks = (static_cast<uint64_t>(epoch_seconds) + 11644473600ULL) * 10000000ULL;
    FILETIME ft = {};
    ft.dwLowDateTime = static_cast<DWORD>(ticks & 0xffffffffULL);
    ft.dwHighDateTime = static_cast<DWORD>(ticks >> 32);
    const BOOL ok = SetFileTime(handle, nullptr, nullptr, &ft);
    CloseHandle(handle);
    return ok != 0;
}

std::vector<uint8_t> photo_frame_pattern(size_t payload_bytes, uint8_t seed)
{
    auto frame = photo_frame(payload_bytes);
    for (size_t index = EPD_FRAME_ZLIB_HEADER_BYTES; index < frame.size(); ++index) {
        frame[index] = static_cast<uint8_t>(seed + index);
    }
    return frame;
}

void test_thumb_append_stamp_validation()
{
    const auto lth2_old = make_valid_lth2(64, 0x33);
    const auto lth2_new = make_valid_lth2(80, 0x77);
    uint8_t dummy_pixels[16] = {};
    uint8_t dummy_comp[16] = {};
    std::vector<uint8_t> read_buf(kBoardSdThumbMaxBytes);
    constexpr int64_t kFixedMtime = 1766640000LL;

    // A: 身份匹配时正常追加，重复追加保持幂等。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto main_frame = photo_frame_pattern(64, 0x10);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, main_frame);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp A sets initial mtime");

        board_sd_frame_stamp stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &stamp) == ESP_OK,
              "stamp A decode fills stamp");
        check(stamp.card.serial == kCards.first.serial, "stamp A captures card serial");
        check(stamp.frame_bytes == main_frame.size(), "stamp A captures frame_bytes");
        check(stamp.modified == kFixedMtime, "stamp A captures mtime");
        check(board_sd_append_thumb("photo.bin", lth2_old.data(), lth2_old.size(), &stamp) == ESP_OK,
              "stamp A append succeeds with matching stamp");

        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) == ESP_OK &&
                  got == lth2_old.size() &&
                  std::memcmp(read_buf.data(), lth2_old.data(), lth2_old.size()) == 0,
              "stamp A reads back appended LTH2");
        // 追加写入会推进 OS/FAT 文件的 st_mtime；复用旧 stamp 会被保守拒绝且不覆盖原缩略图。
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size(), &stamp) ==
                  ESP_ERR_INVALID_STATE,
              "stamp A rejects pre-append stamp after mtime changed by append");
        board_sd_frame_stamp fresh_stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &fresh_stamp) == ESP_OK,
              "stamp A refreshes stamp after append");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size(), &fresh_stamp) == ESP_OK,
              "stamp A second append with fresh stamp is idempotent");
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) == ESP_OK &&
                  got == lth2_old.size() &&
                  std::memcmp(read_buf.data(), lth2_old.data(), lth2_old.size()) == 0,
              "stamp A idempotent append keeps original LTH2");
    }

    // B: 删除并替换为同尺寸、同 mtime、不同内容的新文件。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto frame_a = photo_frame_pattern(64, 0x11);
        const auto frame_b = photo_frame_pattern(64, 0x99);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, frame_a);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp B sets mtime for frame A");

        board_sd_frame_stamp old_stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &old_stamp) == ESP_OK,
              "stamp B captures old stamp");
        check(board_sd_delete_frame("photo.bin") == ESP_OK, "stamp B deletes old photo");
        write_bytes(photo, frame_b);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp B sets identical mtime for frame B");

        check(board_sd_append_thumb("photo.bin", lth2_old.data(), lth2_old.size(), &old_stamp) ==
                  ESP_ERR_INVALID_STATE,
              "stamp B rejects stale stamp on same-size different-content replacement");
        check(read_bytes(photo) == frame_b, "stamp B leaves replacement file untouched");
        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) ==
                  ESP_ERR_NOT_FOUND,
              "stamp B replacement has no stale thumbnail");
    }

    // C: 删除并替换为不同大小的新文件。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto frame_a = photo_frame_pattern(32, 0x22);
        const auto frame_b = photo_frame_pattern(96, 0x22);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, frame_a);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp C sets mtime for frame A");

        board_sd_frame_stamp old_stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &old_stamp) == ESP_OK,
              "stamp C captures old stamp");
        check(board_sd_delete_frame("photo.bin") == ESP_OK, "stamp C deletes old photo");
        write_bytes(photo, frame_b);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp C sets mtime for frame B");

        check(board_sd_append_thumb("photo.bin", lth2_old.data(), lth2_old.size(), &old_stamp) ==
                  ESP_ERR_INVALID_STATE,
              "stamp C rejects stale stamp on different-size replacement");
        check(read_bytes(photo) == frame_b, "stamp C leaves replacement file untouched");
    }

    // D: 内容与大小不变但 st_mtime 改变。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto frame_a = photo_frame_pattern(48, 0x44);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, frame_a);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp D sets initial mtime");

        board_sd_frame_stamp old_stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &old_stamp) == ESP_OK,
              "stamp D captures old stamp");
        check(set_file_mtime_unix(photo, kFixedMtime + 10), "stamp D advances mtime");

        check(board_sd_append_thumb("photo.bin", lth2_old.data(), lth2_old.size(), &old_stamp) ==
                  ESP_ERR_INVALID_STATE,
              "stamp D rejects stale stamp when mtime changed");
        check(read_bytes(photo) == frame_a, "stamp D leaves file untouched");
    }

    // E: SD 卡 CID 变化后拒绝用旧卡 stamp 追加。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto frame_a = photo_frame_pattern(48, 0x55);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, frame_a);
        check(set_file_mtime_unix(photo, kFixedMtime), "stamp E sets initial mtime");

        board_sd_frame_stamp old_stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &old_stamp) == ESP_OK,
              "stamp E captures old stamp");
        board_sd_test_set_card_identity(kCards.second);

        check(board_sd_append_thumb("photo.bin", lth2_old.data(), lth2_old.size(), &old_stamp) ==
                  ESP_ERR_INVALID_STATE,
              "stamp E rejects stamp from a different SD card");
        check(read_bytes(photo) == frame_a, "stamp E leaves file untouched");
    }
}

void test_thumb_append_truncated_lth2_repair()
{
    const auto lth2_new = make_valid_lth2(96, 0x5a);
    std::vector<uint8_t> read_buf(kBoardSdThumbMaxBytes);
    uint8_t dummy_pixels[16] = {};
    uint8_t dummy_comp[16] = {};

    auto verify_repaired = [&](const fs::path &photo, const std::vector<uint8_t> &main_frame,
                               const char *label) {
        const auto after = read_bytes(photo);
        const size_t expected_total = main_frame.size() + lth2_new.size() + kBoardSdThumbFooterBytes;
        check(after.size() == expected_total, std::string(label) + " repaired size matches");
        check(after.size() >= main_frame.size() &&
                  std::memcmp(after.data(), main_frame.data(), main_frame.size()) == 0,
              std::string(label) + " main frame bytes preserved");
        size_t trailer_lth_bytes = 0;
        check(after.size() > main_frame.size() &&
                  board_sd_valid_thumb_trailer(after.data() + main_frame.size(),
                                               after.size() - main_frame.size(),
                                               &trailer_lth_bytes) &&
                  trailer_lth_bytes == lth2_new.size(),
              std::string(label) + " trailer validates");
        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) == ESP_OK &&
                  got == lth2_new.size() &&
                  std::memcmp(read_buf.data(), lth2_new.data(), lth2_new.size()) == 0,
              std::string(label) + " reads back new LTH2");
    };

    // A0: 1–3 字节残缺 "LTH2" 魔数前缀（"L" / "LT" / "LTH"）也可自愈重写。
    for (const std::string_view prefix : {"L", "LT", "LTH"}) {
        Fixture fixture;
        const auto main_frame = photo_frame_pattern(64, 0x15);
        auto damaged = main_frame;
        damaged.insert(damaged.end(), prefix.begin(), prefix.end());
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, damaged);

        size_t got = 0;
        const std::string label = "truncated-" + std::to_string(prefix.size()) + "B-" + std::string(prefix);
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) ==
                  ESP_ERR_NOT_FOUND,
              label + " is unreadable");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size()) == ESP_OK,
              label + " is truncated and rewritten");
        verify_repaired(photo, main_frame, label.c_str());
    }

    // A: 仅写入 4 字节 "LTH2" 魔数。
    {
        Fixture fixture;
        const auto main_frame = photo_frame_pattern(64, 0x21);
        auto damaged = main_frame;
        const char magic[] = "LTH2";
        damaged.insert(damaged.end(), magic, magic + 4);
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, damaged);

        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) ==
                  ESP_ERR_NOT_FOUND,
              "truncated 4-byte LTH2 is unreadable");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size()) == ESP_OK,
              "truncated 4-byte LTH2 is truncated and rewritten");
        verify_repaired(photo, main_frame, "truncated-4B");
    }

    // B: 完整 260 字节 LTH2 头 + 部分载荷，缺少 LTHF 尾标。
    {
        Fixture fixture;
        const auto main_frame = photo_frame_pattern(80, 0x32);
        auto damaged = main_frame;
        const auto partial = make_valid_lth2(40, 0xee);
        damaged.insert(damaged.end(), partial.begin(), partial.end());
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, damaged);

        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) ==
                  ESP_ERR_NOT_FOUND,
              "truncated partial LTH2 without LTHF is unreadable");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size()) == ESP_OK,
              "truncated partial LTH2 is repaired");
        verify_repaired(photo, main_frame, "truncated-partial");
    }

    // C: 含 LTHF 魔数但长度字段与实际尾部不匹配的残缺尾包。
    {
        Fixture fixture;
        const auto main_frame = photo_frame_pattern(72, 0x43);
        auto damaged = main_frame;
        const auto old_lth2 = make_valid_lth2(32, 0xaa);
        damaged.insert(damaged.end(), old_lth2.begin(), old_lth2.end());
        uint8_t bad_footer[kBoardSdThumbFooterBytes] = {};
        write_u32_le_vec(bad_footer, static_cast<uint32_t>(old_lth2.size() + 17));
        std::memcpy(bad_footer + 4, "LTHF", 4);
        damaged.insert(damaged.end(), bad_footer, bad_footer + sizeof(bad_footer));
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, damaged);

        size_t got = 0;
        check(board_sd_read_thumb("photo.bin", read_buf.data(), read_buf.size(), &got) ==
                  ESP_ERR_NOT_FOUND,
              "mismatched LTHF length trailer is unreadable");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size()) == ESP_OK,
              "mismatched LTHF length trailer is repaired");
        verify_repaired(photo, main_frame, "bad-footer-len");
    }

    // D: 残缺 LTH2 文件在匹配 stamp 下也允许自愈重写。
    {
        Fixture fixture;
        hostResetEpdFrameProbe();
        hostSetEpdFrameDecodeResult(ESP_OK);
        const auto main_frame = photo_frame_pattern(64, 0x54);
        auto damaged = main_frame;
        const auto partial = make_valid_lth2(16, 0xcc);
        damaged.insert(damaged.end(), partial.begin(), partial.end());
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, damaged);

        board_sd_frame_stamp stamp = {};
        check(board_sd_decode_frame("photo.bin", dummy_pixels, dummy_comp, &stamp) == ESP_OK,
              "damaged LTH2 file still decodes and captures stamp");
        check(board_sd_append_thumb("photo.bin", lth2_new.data(), lth2_new.size(), &stamp) == ESP_OK,
              "damaged LTH2 file repairs with matching stamp");
        verify_repaired(photo, main_frame, "damaged-with-stamp");
    }
}

void test_thumb_append_unknown_tail_protection()
{
    const auto lth2 = make_valid_lth2(48, 0x66);

    auto expect_rejected_intact = [&](const std::vector<uint8_t> &tail, const char *label) {
        Fixture fixture;
        auto file_bytes = photo_frame_pattern(64, 0x71);
        file_bytes.insert(file_bytes.end(), tail.begin(), tail.end());
        const fs::path photo = test_path("image/photo.bin");
        write_bytes(photo, file_bytes);

        check(board_sd_append_thumb("photo.bin", lth2.data(), lth2.size()) == ESP_ERR_NOT_ALLOWED,
              std::string(label) + " returns ESP_ERR_NOT_ALLOWED");
        check(read_bytes(photo) == file_bytes, std::string(label) + " leaves file byte-identical");
    };

    // A: 1–3 字节非 "LTH2" 前缀，不应误判为 LTH2 截断。
    expect_rejected_intact({'L', 'T', 'X'}, "unknown-3B-LTX");
    expect_rejected_intact({'A', 'B', 'C'}, "unknown-3B-ABC");
    expect_rejected_intact({'X'}, "unknown-1B-X");

    // B: 任意未知非 LTH2 附加数据。
    {
        const std::string text = "USERDATA_DO_NOT_TRUNCATE_123456";
        expect_rejected_intact(std::vector<uint8_t>(text.begin(), text.end()), "unknown-text-tail");
    }

    // C: 含 "LTH2" 魔数但宽高不符合 600x800 的非法头。
    {
        std::vector<uint8_t> bad_dim(32, 0x11);
        std::memcpy(bad_dim.data(), "LTH2", 4);
        bad_dim[4] = 1;
        bad_dim[6] = 1;
        expect_rejected_intact(bad_dim, "lth2-bad-dimensions");
    }

    // D: 有效 LTH2 头但尾部总长超过 kBoardSdThumbMaxBytes + kBoardSdThumbFooterBytes。
    {
        const auto oversized =
            make_valid_lth2(kBoardSdThumbMaxBytes - kBoardSdThumbHeaderBytes + kBoardSdThumbFooterBytes + 1,
                            0x22);
        expect_rejected_intact(oversized, "oversized-lth2-tail");
    }
}

void test_playlist_sleep_seconds_boundaries()
{
    // A: 轮播与定时均关闭时返回常规维护唤醒周期（600s）。
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{}})");
        load_playlist();
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "idle playlist sleeps for kTimerWakeSeconds");
    }

    // B: 最长 1440 分钟轮播与大跨度 RTC 快进（含 UINT32_MAX）不发生截断或溢出。
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        write_playlist(R"({"enabled":true,"minutes":1440,"photos":{}})");
        load_playlist();
        playlist_shown("a.bin", true);
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "1440m interval clamps sleep to kTimerWakeSeconds");
        hostAdvanceSeconds(85799);
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "601s remaining clamps sleep to 600s");
        hostAdvanceSeconds(1);
        check(playlist_sleep_seconds() == 600, "600s remaining sleeps 600s");
        hostAdvanceSeconds(1);
        check(playlist_sleep_seconds() == 599, "599s remaining sleeps 599s");
        hostAdvanceSeconds(598);
        check(playlist_sleep_seconds() == 1, "1s remaining sleeps 1s");
        hostAdvanceSeconds(1);
        check(playlist_sleep_seconds() == 1 && playlist_due(), "0s remaining wakes immediately");
        hostAdvanceSeconds(UINT32_MAX);
        check(playlist_sleep_seconds() == 1 && playlist_due(),
              "UINT32_MAX RTC jump returns 1s without wraparound");
    }

    // C: 每日插播时间窗口（+2 分钟 / +15 分钟 / 跨午夜约 +23 小时 / 同分钟）。
    auto beijing_minute_offset = [](int delta_minutes) -> int {
        const time_t now = std::time(nullptr);
        const int cur = static_cast<int>(((now + 28800) % 86400) / 60);
        return (cur + delta_minutes + 1440) % 1440;
    };
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        const int target = beijing_minute_offset(2);
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{"a.bin":{"enabled":false,"minutes":0,"daily_minute":)" +
                       std::to_string(target) + R"(}}})");
        load_playlist();
        const uint32_t sleep_s = playlist_sleep_seconds();
        check(sleep_s >= 55 && sleep_s <= 180,
              "daily schedule +2m returns accurate bounded wake time");
    }
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        const int target = beijing_minute_offset(15);
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{"a.bin":{"enabled":false,"minutes":0,"daily_minute":)" +
                       std::to_string(target) + R"(}}})");
        load_playlist();
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "daily schedule +15m clamps to kTimerWakeSeconds");
    }
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        const int target = beijing_minute_offset(-60);
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{"a.bin":{"enabled":false,"minutes":0,"daily_minute":)" +
                       std::to_string(target) + R"(}}})");
        load_playlist();
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "daily schedule wrapping to next day (+23h) clamps to kTimerWakeSeconds");
        hostAdvanceSeconds(3600);
        check(playlist_sleep_seconds() == lumenfolio::board_sleep::kTimerWakeSeconds,
              "daily schedule +23h remains clamped after RTC advance");
    }
    {
        Fixture fixture;
        write_bytes(test_path("image/a.bin"), photo_frame());
        const int target = beijing_minute_offset(0);
        write_playlist(R"({"enabled":false,"minutes":60,"photos":{"a.bin":{"enabled":false,"minutes":0,"daily_minute":)" +
                       std::to_string(target) + R"(}}})");
        load_playlist();
        check(playlist_sleep_seconds() == 1 && playlist_due(),
              "daily schedule in current minute wakes immediately");
    }
}

void test_save_weather_no_stale_backup_resurrection()
{
    // A: 目标 weather.bin 不存在且磁盘残留旧 weather.bak 时，校验失败不得复活旧备份。
    {
        Fixture fixture;
        const auto stale_backup = photo_frame_pattern(64, 0x33);
        const fs::path target = test_path("LumenFolio/weather.bin");
        const fs::path temp = test_path("LumenFolio/weather.tmp");
        const fs::path backup = test_path("LumenFolio/weather.bak");
        write_bytes(backup, stale_backup);
        check(!fs::exists(target), "weather target initially absent");

        const std::vector<uint8_t> invalid_bytes = {'B', 'A', 'D', '!'};
        check(board_sd_save_weather(invalid_bytes.data(), invalid_bytes.size()) ==
                  ESP_ERR_INVALID_CRC,
              "invalid weather payload fails validation");
        check(!fs::exists(target), "stale weather.bak is not resurrected on validation failure");
        check(!fs::exists(temp), "weather.tmp is cleaned up on validation failure");
        check(fs::exists(backup) && read_bytes(backup) == stale_backup,
              "existing stale weather.bak remains untouched on failure");

        const auto valid_frame = photo_frame_pattern(96, 0x77);
        check(board_sd_save_weather(valid_frame.data(), valid_frame.size()) == ESP_OK,
              "valid weather save succeeds");
        check(read_bytes(target) == valid_frame, "valid weather.bin is written");
        check(!fs::exists(temp) && !fs::exists(backup),
              "weather temp and backup cleaned up after success");
    }

    // B: board_sd_save_system 目标缺失且残留旧 .bak 时，替换前故障不得复活旧备份且须清理 .tmp。
    {
        Fixture fixture;
        const std::string stale_text = R"({"enabled":true,"minutes":5,"photos":{}})";
        const fs::path target = test_path("LumenFolio/playlist.json");
        const fs::path temp = test_path("LumenFolio/playlist.json.tmp");
        const fs::path backup = test_path("LumenFolio/playlist.json.bak");
        write_text(backup, stale_text);
        check(!fs::exists(target), "system target initially absent");

        hostArmFailure("sd.save_system_before_replace", 1);
        const std::string next_text = R"({"enabled":false,"minutes":60,"photos":{}})";
        check(board_sd_save_system("playlist.json", next_text.data(), next_text.size()) == ESP_FAIL,
              "system save fails at before_replace fault point");
        check(!fs::exists(target), "stale playlist.json.bak is not resurrected");
        check(!fs::exists(temp), "playlist.json.tmp is cleaned up on before_replace failure");
        check(fs::exists(backup) && read_text(backup) == stale_text,
              "stale playlist.json.bak remains untouched");
    }
}

}  // namespace

int main(int argc, char **argv)
{
    static_assert(std::string_view(BOARD_SD_MOUNT_POINT) != "/sdcard",
                  "host tests must override the real SD mount point");
    if (argc < 2 || argc > 3) {
        std::fprintf(stderr, "usage: test_storage_host <isolated-test-root> [test-name-filter]\n");
        return 2;
    }
    if (std::strlen(BOARD_SD_MOUNT_POINT) > 64) {
        std::fprintf(stderr, "host mount path is too long for product path buffers\n");
        return 4;
    }
    root_path = fs::path(argv[1]);
    std::error_code error;
    fs::create_directories(root_path, error);
    const fs::path declared = from_utf8(BOARD_SD_MOUNT_POINT);
    const std::string actual_key = lower_ascii(wide_to_utf8(fs::weakly_canonical(root_path).generic_wstring()));
    const std::string declared_key = lower_ascii(wide_to_utf8(fs::weakly_canonical(declared).generic_wstring()));
    if (actual_key != declared_key) {
        std::fprintf(stderr, "test root mismatch: argv=%s compiled=%s\n", actual_key.c_str(), declared_key.c_str());
        return 3;
    }

    const std::string_view filter = argc == 3 ? std::string_view(argv[2]) : std::string_view();
    const struct {
        const char *name;
        void (*run)();
    } tests[] = {
        {"marker_and_policy", test_marker_and_policy},
        {"embedded_frame_decode_buffer_order", test_embedded_frame_decode_buffer_order},
        {"rename_basic_and_protection", test_rename_basic_and_protection},
        {"rename_exact_request_and_content_identity", test_rename_exact_request_and_content_identity},
        {"rename_case_only_and_temp_collision", test_rename_case_only_and_temp_collision},
        {"rename_power_loss_commit_recovery", test_rename_power_loss_commit_recovery},
        {"rename_rollback_failures", test_rename_rollback_failures},
        {"rename_recovery_interruptions", test_rename_recovery_interruptions},
        {"rename_wrong_card_and_stale_display", test_rename_wrong_card_and_stale_display},
        {"blank_widget_visibility", test_blank_widget_visibility},
        {"weather_legacy_location_migration", test_weather_legacy_location_migration},
        {"factory_reset_user_widgets", test_factory_reset_user_widgets},
        {"factory_reset_full_and_card_binding", test_factory_reset_full_and_card_binding},
        {"factory_reset_rollback_and_resume_interruptions", test_factory_reset_rollback_and_resume_interruptions},
        {"factory_reset_power_loss_resume", test_factory_reset_power_loss_resume},
        {"factory_reset_marker_fail_closed", test_factory_reset_marker_fail_closed},
        {"http_reset_response_and_ble_cleanup", test_http_reset_response_and_ble_cleanup},
        {"factory_reset_screen_marker_and_power_boundary",
         test_factory_reset_screen_marker_and_power_boundary},
        {"city_slots", test_city_slots},
        {"large_playlist", test_large_playlist},
        {"manual_weather", test_manual_weather},
        {"weather_interval", test_weather_interval},
        {"display_coalescing", test_display_coalescing},
        {"daily_display_overlap", test_daily_display_overlap},
        {"failed_rotation", test_failed_rotation},
        {"sd_hotplug_state_machine", test_sd_hotplug_state_machine},
        {"thumb_append_stamp_validation", test_thumb_append_stamp_validation},
        {"thumb_append_truncated_lth2_repair", test_thumb_append_truncated_lth2_repair},
        {"thumb_append_unknown_tail_protection", test_thumb_append_unknown_tail_protection},
        {"playlist_sleep_seconds_boundaries", test_playlist_sleep_seconds_boundaries},
        {"save_weather_no_stale_backup_resurrection", test_save_weather_no_stale_backup_resurrection},
    };
    for (const auto &test : tests) {
        if (!filter.empty() && std::string_view(test.name).find(filter) == std::string_view::npos) continue;
        std::fprintf(stderr, "RUN %s\n", test.name);
        test.run();
    }

    if (failures != 0) {
        std::fprintf(stderr, "%d of %d checks failed\n", failures, checks);
        return 1;
    }
    std::printf("storage host fault-injection tests passed: %d checks\n", checks);
    return 0;
}
