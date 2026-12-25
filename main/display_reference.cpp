#include "display_reference.h"

#include <cstring>
#include <string.h>

#include "nvs.h"
#include "nvs_util.h"
#include "storage_name.h"

namespace lumenfolio::storage {

esp_err_t rename_power_frame_reference(const char *old_name, const char *new_name, bool &changed)
{
    changed = false;
    if (old_name == nullptr || new_name == nullptr ||
        strlen(old_name) >= BOARD_SD_FRAME_NAME_BYTES ||
        strlen(new_name) >= BOARD_SD_FRAME_NAME_BYTES) {
        return ESP_ERR_INVALID_ARG;
    }
    if (strcmp(old_name, new_name) == 0) return ESP_OK;

    lumenfolio::nvs::NvsHandle handle;
    esp_err_t err = handle.open("power", NVS_READWRITE);
    if (err == ESP_ERR_NVS_NOT_FOUND) return ESP_OK;
    if (err != ESP_OK) return err;

    FrameReference persisted = {};
    size_t size = sizeof(persisted);
    err = nvs_get_blob(handle, "frame_v1", &persisted, &size);
    if (err == ESP_ERR_NVS_NOT_FOUND || err == ESP_ERR_NVS_INVALID_LENGTH ||
        err == ESP_ERR_NVS_TYPE_MISMATCH) {
        return ESP_OK;
    }
    if (err != ESP_OK) return err;
    if (size != sizeof(persisted) || persisted.name[sizeof(persisted.name) - 1] != '\0' ||
        persisted.name[0] == '\0' || persisted.index > INT32_MAX ||
        strpbrk(persisted.name, "/\\:") != nullptr) {
        return ESP_OK;
    }
    if (persisted.card != board_sd_serial() || !same_name(persisted.name, old_name) ||
        strcmp(persisted.name, new_name) == 0) {
        return ESP_OK;
    }

    FrameReference next = persisted;
    memset(next.name, 0, sizeof(next.name));
    strlcpy(next.name, new_name, sizeof(next.name));
    err = nvs_set_blob(handle, "frame_v1", &next, sizeof(next));
    if (err == ESP_OK) err = nvs_commit(handle);
    if (err != ESP_OK) return err;
    changed = true;
    return ESP_OK;
}

esp_err_t clear_power_frame_reference(const char *name, bool &changed)
{
    changed = false;
    if (name == nullptr || strlen(name) >= BOARD_SD_FRAME_NAME_BYTES) {
        return ESP_ERR_INVALID_ARG;
    }

    lumenfolio::nvs::NvsHandle handle;
    esp_err_t err = handle.open("power", NVS_READWRITE);
    if (err == ESP_ERR_NVS_NOT_FOUND) return ESP_OK;
    if (err != ESP_OK) return err;

    FrameReference persisted = {};
    size_t size = sizeof(persisted);
    err = nvs_get_blob(handle, "frame_v1", &persisted, &size);
    if (err == ESP_ERR_NVS_NOT_FOUND || err == ESP_ERR_NVS_INVALID_LENGTH ||
        err == ESP_ERR_NVS_TYPE_MISMATCH) {
        return ESP_OK;
    }
    if (err != ESP_OK) return err;
    if (size != sizeof(persisted) || persisted.name[sizeof(persisted.name) - 1] != '\0' ||
        persisted.name[0] == '\0' || persisted.index > INT32_MAX ||
        strpbrk(persisted.name, "/\\:") != nullptr) {
        return ESP_OK;
    }
    if (persisted.card != board_sd_serial() || !same_name(persisted.name, name)) {
        return ESP_OK;
    }

    err = nvs_erase_key(handle, "frame_v1");
    if (err == ESP_ERR_NVS_NOT_FOUND) err = ESP_OK;
    if (err == ESP_OK) err = nvs_commit(handle);
    if (err != ESP_OK) return err;
    changed = true;
    return ESP_OK;
}

}  // namespace lumenfolio::storage
