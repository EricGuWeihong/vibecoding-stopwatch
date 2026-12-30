/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <esp_err.h>

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

using nvs_handle_t = uint32_t;

enum nvs_open_mode_t : uint8_t {
    NVS_READONLY = 0,
    NVS_READWRITE = 1,
};

namespace nvs_fixture {

struct Handle {
    std::string name_space;
    nvs_open_mode_t mode;
    std::map<std::string, std::vector<uint8_t>> pending_blobs;
    std::set<std::string> pending_erases;
};

enum class Operation : uint8_t {
    GetBlob,
    SetBlob,
    EraseKey,
    Commit,
};

struct Fault {
    Operation operation;
    std::string key;
    esp_err_t error;
    std::size_t remaining;
};

struct Store {
    std::map<std::pair<std::string, std::string>, std::vector<uint8_t>> blobs;
    std::map<nvs_handle_t, Handle> handles;
    std::vector<Fault> faults;
    nvs_handle_t next_handle = 1;
};

inline Store& store()
{
    static Store instance;
    return instance;
}

inline const Handle* findHandle(nvs_handle_t handle)
{
    const auto found = store().handles.find(handle);
    return found == store().handles.end() ? nullptr : &found->second;
}

inline Handle* findMutableHandle(nvs_handle_t handle)
{
    const auto found = store().handles.find(handle);
    return found == store().handles.end() ? nullptr : &found->second;
}

inline std::pair<std::string, std::string> keyFor(nvs_handle_t handle, const char* key)
{
    return {findHandle(handle)->name_space, key};
}

inline bool canWrite(nvs_handle_t handle)
{
    const Handle* const entry = findHandle(handle);
    return entry != nullptr && entry->mode == NVS_READWRITE;
}

inline void reset()
{
    store() = Store{};
}

inline void reload()
{
    store().handles.clear();
    store().next_handle = 1;
}

inline void failNext(Operation operation, const std::string& key, esp_err_t error,
                     std::size_t count = 1)
{
    store().faults.push_back(Fault{operation, key, error, count});
}

inline esp_err_t consumeFault(Operation operation, const char* key)
{
    const std::string requested = key == nullptr ? "" : key;
    for (auto iterator = store().faults.begin(); iterator != store().faults.end(); ++iterator) {
        if (iterator->operation != operation || (!iterator->key.empty() && iterator->key != requested)) {
            continue;
        }
        const esp_err_t error = iterator->error;
        if (--iterator->remaining == 0) store().faults.erase(iterator);
        return error;
    }
    return ESP_OK;
}

}  // namespace nvs_fixture

inline esp_err_t nvs_open(const char* name_space, nvs_open_mode_t mode, nvs_handle_t* out_handle)
{
    if (name_space == nullptr || out_handle == nullptr) return ESP_ERR_INVALID_ARG;
    nvs_fixture::Store& store = nvs_fixture::store();
    const nvs_handle_t handle = store.next_handle++;
    store.handles.emplace(handle, nvs_fixture::Handle{name_space, mode, {}, {}});
    *out_handle = handle;
    return ESP_OK;
}

inline void nvs_close(nvs_handle_t handle)
{
    nvs_fixture::store().handles.erase(handle);
}

inline esp_err_t nvs_get_blob(nvs_handle_t handle, const char* key, void* out_value,
                              std::size_t* length)
{
    if (nvs_fixture::findHandle(handle) == nullptr || key == nullptr || length == nullptr) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_err_t injected = nvs_fixture::consumeFault(nvs_fixture::Operation::GetBlob, key);
    if (injected != ESP_OK) return injected;
    const nvs_fixture::Handle* const open_handle = nvs_fixture::findHandle(handle);
    const auto pending = open_handle->pending_blobs.find(key);
    if (pending != open_handle->pending_blobs.end()) {
        const std::vector<uint8_t>& value = pending->second;
        if (out_value == nullptr) {
            *length = value.size();
            return ESP_OK;
        }
        if (*length < value.size()) {
            *length = value.size();
            return ESP_ERR_NVS_INVALID_LENGTH;
        }
        std::memcpy(out_value, value.data(), value.size());
        *length = value.size();
        return ESP_OK;
    }
    if (open_handle->pending_erases.count(key) != 0) return ESP_ERR_NVS_NOT_FOUND;
    const auto found = nvs_fixture::store().blobs.find(nvs_fixture::keyFor(handle, key));
    if (found == nvs_fixture::store().blobs.end()) return ESP_ERR_NVS_NOT_FOUND;
    const std::vector<uint8_t>& value = found->second;
    if (out_value == nullptr) {
        *length = value.size();
        return ESP_OK;
    }
    if (*length < value.size()) {
        *length = value.size();
        return ESP_ERR_NVS_INVALID_LENGTH;
    }
    std::memcpy(out_value, value.data(), value.size());
    *length = value.size();
    return ESP_OK;
}

inline esp_err_t nvs_set_blob(nvs_handle_t handle, const char* key, const void* value,
                              std::size_t length)
{
    if (!nvs_fixture::canWrite(handle) || key == nullptr || (value == nullptr && length != 0)) {
        return ESP_ERR_INVALID_ARG;
    }
    const esp_err_t injected = nvs_fixture::consumeFault(nvs_fixture::Operation::SetBlob, key);
    if (injected != ESP_OK) return injected;
    const auto* const first = static_cast<const uint8_t*>(value);
    nvs_fixture::Handle* const open_handle = nvs_fixture::findMutableHandle(handle);
    open_handle->pending_erases.erase(key);
    open_handle->pending_blobs[key] =
        length == 0 ? std::vector<uint8_t>{} : std::vector<uint8_t>(first, first + length);
    return ESP_OK;
}

inline esp_err_t nvs_get_u8(nvs_handle_t handle, const char* key, uint8_t* out_value)
{
    if (out_value == nullptr) return ESP_ERR_INVALID_ARG;
    std::size_t length = sizeof(*out_value);
    return nvs_get_blob(handle, key, out_value, &length);
}

inline esp_err_t nvs_set_u8(nvs_handle_t handle, const char* key, uint8_t value)
{
    return nvs_set_blob(handle, key, &value, sizeof(value));
}

inline esp_err_t nvs_get_i32(nvs_handle_t handle, const char* key, int32_t* out_value)
{
    if (out_value == nullptr) return ESP_ERR_INVALID_ARG;
    std::size_t length = sizeof(*out_value);
    return nvs_get_blob(handle, key, out_value, &length);
}

inline esp_err_t nvs_set_i32(nvs_handle_t handle, const char* key, int32_t value)
{
    return nvs_set_blob(handle, key, &value, sizeof(value));
}

inline esp_err_t nvs_erase_key(nvs_handle_t handle, const char* key)
{
    if (!nvs_fixture::canWrite(handle) || key == nullptr) return ESP_ERR_INVALID_ARG;
    const esp_err_t injected = nvs_fixture::consumeFault(nvs_fixture::Operation::EraseKey, key);
    if (injected != ESP_OK) return injected;
    nvs_fixture::Handle* const open_handle = nvs_fixture::findMutableHandle(handle);
    const auto found = nvs_fixture::store().blobs.find(nvs_fixture::keyFor(handle, key));
    if (found == nvs_fixture::store().blobs.end() && open_handle->pending_blobs.count(key) == 0) {
        return ESP_ERR_NVS_NOT_FOUND;
    }
    open_handle->pending_blobs.erase(key);
    open_handle->pending_erases.insert(key);
    return ESP_OK;
}

inline esp_err_t nvs_commit(nvs_handle_t handle)
{
    if (!nvs_fixture::canWrite(handle)) return ESP_ERR_INVALID_STATE;
    const esp_err_t injected = nvs_fixture::consumeFault(nvs_fixture::Operation::Commit, "");
    if (injected != ESP_OK) return injected;
    nvs_fixture::Handle* const open_handle = nvs_fixture::findMutableHandle(handle);
    for (const std::string& key : open_handle->pending_erases) {
        nvs_fixture::store().blobs.erase({open_handle->name_space, key});
    }
    for (const auto& [key, value] : open_handle->pending_blobs) {
        nvs_fixture::store().blobs[{open_handle->name_space, key}] = value;
    }
    open_handle->pending_erases.clear();
    open_handle->pending_blobs.clear();
    return ESP_OK;
}
