#pragma once

#include <cstddef>
#include <cstdint>

#include "esp_err.h"
#include "nvs.h"

namespace lumenfolio::nvs {

/** @brief NVS 句柄 RAII 守卫，离开作用域自动关闭，防止早退路径漏关。 */
class NvsHandle {
public:
    NvsHandle() = default;
    NvsHandle(const NvsHandle &) = delete;
    NvsHandle &operator=(const NvsHandle &) = delete;
    NvsHandle(NvsHandle &&other) noexcept : handle_(other.handle_), open_(other.open_)
    {
        other.handle_ = 0;
        other.open_ = false;
    }
    NvsHandle &operator=(NvsHandle &&other) noexcept
    {
        if (this != &other) {
            close();
            handle_ = other.handle_;
            open_ = other.open_;
            other.handle_ = 0;
            other.open_ = false;
        }
        return *this;
    }
    ~NvsHandle() { close(); }

    esp_err_t open(const char *ns, nvs_open_mode_t mode)
    {
        close();
        nvs_handle_t h = 0;
        const esp_err_t err = nvs_open(ns, mode, &h);
        if (err == ESP_OK) {
            handle_ = h;
            open_ = true;
        }
        return err;
    }

    void close()
    {
        if (open_) {
            nvs_close(handle_);
            handle_ = 0;
            open_ = false;
        }
    }

    bool valid() const { return open_; }
    explicit operator bool() const { return open_; }
    nvs_handle_t get() const { return handle_; }
    operator nvs_handle_t() const { return handle_; }

private:
    nvs_handle_t handle_ = 0;
    bool open_ = false;
};

inline int32_t read_i32(const char *ns, const char *key, int32_t fallback)
{
    NvsHandle handle;
    if (handle.open(ns, NVS_READONLY) != ESP_OK) return fallback;
    int32_t value = fallback;
    (void)nvs_get_i32(handle, key, &value);
    return value;
}

inline esp_err_t write_i32_if_changed(const char *ns, const char *key, int32_t value)
{
    NvsHandle handle;
    esp_err_t err = handle.open(ns, NVS_READWRITE);
    if (err != ESP_OK) return err;
    int32_t current = 0;
    if (nvs_get_i32(handle, key, &current) != ESP_OK || current != value) {
        err = nvs_set_i32(handle, key, value);
        if (err == ESP_OK) err = nvs_commit(handle);
    }
    return err;
}

inline esp_err_t write_u8(const char *ns, const char *key, uint8_t value)
{
    NvsHandle handle;
    esp_err_t err = handle.open(ns, NVS_READWRITE);
    if (err != ESP_OK) return err;
    err = nvs_set_u8(handle, key, value);
    if (err == ESP_OK) err = nvs_commit(handle);
    return err;
}

inline esp_err_t read_blob_exact(const char *ns, const char *key, void *out, size_t expected_size)
{
    NvsHandle handle;
    esp_err_t err = handle.open(ns, NVS_READONLY);
    if (err != ESP_OK) return err;
    size_t size = expected_size;
    err = nvs_get_blob(handle, key, out, &size);
    if (err == ESP_OK && size != expected_size) return ESP_ERR_INVALID_SIZE;
    return err;
}

inline esp_err_t write_blob(const char *ns, const char *key, const void *data, size_t size)
{
    NvsHandle handle;
    esp_err_t err = handle.open(ns, NVS_READWRITE);
    if (err != ESP_OK) return err;
    err = nvs_set_blob(handle, key, data, size);
    if (err == ESP_OK) err = nvs_commit(handle);
    return err;
}

}  // namespace lumenfolio::nvs
