#include "http_util.h"

#include <cstdio>
#include <cstring>

namespace {

int hex_value(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

bool decode_form_value(const char *source, size_t length, char *out, size_t out_size)
{
    if (out == nullptr || out_size == 0) return false;
    size_t used = 0;
    for (size_t i = 0; i < length;) {
        unsigned char c = static_cast<unsigned char>(source[i++]);
        if (c == '+') {
            c = ' ';
        } else if (c == '%') {
            if (i + 1 >= length) return false;
            const int high = hex_value(source[i]);
            const int low = hex_value(source[i + 1]);
            if (high < 0 || low < 0) return false;
            c = static_cast<unsigned char>((high << 4) | low);
            i += 2;
        }
        if (used + 1 >= out_size) return false;
        out[used++] = static_cast<char>(c);
    }
    out[used] = '\0';
    return true;
}

}  // namespace

esp_err_t http_send_text(httpd_req_t *request, const char *status, const char *message)
{
    httpd_resp_set_status(request, status);
    httpd_resp_set_type(request, "text/plain; charset=utf-8");
    return httpd_resp_sendstr(request, message);
}

esp_err_t http_send_json(httpd_req_t *request, const char *status, const char *json,
                         bool no_store, bool close_conn)
{
    if (status != nullptr) httpd_resp_set_status(request, status);
    httpd_resp_set_type(request, "application/json");
    if (no_store) httpd_resp_set_hdr(request, "Cache-Control", "no-store");
    if (close_conn) httpd_resp_set_hdr(request, "Connection", "close");
    return httpd_resp_sendstr(request, json);
}

esp_err_t http_recv_body(httpd_req_t *request, char *out, size_t cap, size_t *out_len)
{
    if (request == nullptr || out == nullptr || cap == 0) return ESP_ERR_INVALID_ARG;
    if (request->content_len >= cap) return ESP_ERR_INVALID_SIZE;
    size_t received = 0;
    while (received < request->content_len) {
        const int result = httpd_req_recv(request, out + received, request->content_len - received);
        if (result == HTTPD_SOCK_ERR_TIMEOUT) return ESP_ERR_TIMEOUT;
        if (result <= 0) return ESP_FAIL;
        received += static_cast<size_t>(result);
    }
    out[received] = '\0';
    if (out_len != nullptr) *out_len = received;
    return ESP_OK;
}

void http_escape_json(char *out, size_t size, const char *value)
{
    if (out == nullptr || size == 0) return;
    size_t used = 0;
    for (const auto *cursor = reinterpret_cast<const unsigned char *>(value);
         cursor != nullptr && *cursor != '\0'; ++cursor) {
        if (*cursor == '"' || *cursor == '\\') {
            if (used + 2 >= size) break;
            out[used++] = '\\';
            out[used++] = static_cast<char>(*cursor);
        } else if (*cursor < 0x20) {
            const int written = snprintf(out + used, size - used, "\\u%04x", *cursor);
            if (written < 0 || used + static_cast<size_t>(written) >= size) break;
            used += static_cast<size_t>(written);
        } else {
            if (used + 1 >= size) break;
            out[used++] = static_cast<char>(*cursor);
        }
    }
    out[used] = '\0';
}

bool http_form_value(const char *body, const char *key, char *out, size_t out_size)
{
    if (body == nullptr || key == nullptr || out == nullptr || out_size == 0) return false;
    const size_t key_length = strlen(key);
    const char *cursor = body;
    while (*cursor != '\0') {
        const char *amp = strchr(cursor, '&');
        const size_t pair_length = amp == nullptr ? strlen(cursor) : static_cast<size_t>(amp - cursor);
        const char *equal = static_cast<const char *>(memchr(cursor, '=', pair_length));
        if (equal != nullptr && static_cast<size_t>(equal - cursor) == key_length &&
            memcmp(cursor, key, key_length) == 0) {
            return decode_form_value(equal + 1, pair_length - key_length - 1, out, out_size);
        }
        if (amp == nullptr) break;
        cursor = amp + 1;
    }
    return false;
}
