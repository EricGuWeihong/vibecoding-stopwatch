/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_config.h"

#include <esp_err.h>
#include <esp_log.h>
#include <nvs.h>
#include <climits>
#include <cstring>
#include <memory>
#include <utility>

namespace vibecoding {
namespace {

constexpr const char* kNamespace = "vibecode";
// Superseded storage formats. Nothing reads them any more; pairing erases
// them so their bytes return to the shared `nvs` partition. config_v1 held a
// single pre-profile pairing, profiles_v2 held a host profile array too large
// to ever commit on a 0x4000 partition.
constexpr const char* kLegacyConfigBlobKey = "config_v1";
constexpr const char* kLegacyProfilesBlobKey = "profiles_v2";
// profiles_v3 held all three profiles in one 5248-byte blob. It fit the single
// blob ceiling, but rewriting it held the new copy beside the old and needed
// 88% of the whole partition at once - so any re-pair could fail with
// ESP_ERR_NVS_NOT_ENOUGH_SPACE, and an interrupted compaction then left a
// record no build could read. Observed on hardware while adding a second
// computer: the pairing was refused and the existing profile was discarded.
constexpr const char* kLegacyProfilesV3BlobKey = "profiles_v3";
constexpr const char* kProfileIndexKey = "pindex_v4";
// One record per computer, so adding or updating one rewrites 1752 bytes
// instead of all three. NVS keys are limited to 15 characters.
constexpr const char* kProfilePrefix = "prof_v4_";
constexpr const char* kRoutePrefix = "route_";
constexpr const char* kActiveIndexKey = "active_idx";
constexpr const char* kTag = "VibeConfig";
constexpr uint32_t kProfilesMagic = 0x56424334;  // VBC4
constexpr uint16_t kProfilesVersion = 4;

struct StoredBridgeProfileV3 {
    char host_id[97];
    char display_name[65];
    uint8_t enabled;
    uint8_t reserved[3];
    uint32_t poll_interval_ms;
    char bridge_url[257];
    char device_id[97];
    char session_id[161];
    char ca_pem[kMaxCaPemBytes];
    uint8_t auth_key[32];
};

// The per-computer field layout is deliberately unchanged from v3; only how the
// records are keyed changed, so encoding and decoding stay as they were.
struct StoredBridgeProfileRecordV4 {
    uint32_t magic;
    uint16_t version;
    uint16_t size;
    StoredBridgeProfileV3 profile;
};

// Small enough to rewrite freely: it is touched on every pairing, while each
// profile record is touched only when that computer changes.
struct StoredBridgeProfileIndexV4 {
    uint32_t magic;
    uint16_t version;
    uint16_t size;
    uint8_t count;
    uint8_t active_index;
    uint8_t reserved[6];
};

struct StoredBridgeRouteV1 {
    uint32_t magic;
    uint16_t version;
    uint16_t size;
    char host_id[97];
    char bridge_url[257];
};

constexpr uint32_t kRouteMagic = 0x56425231;  // VBR1
constexpr uint16_t kRouteVersion = 1;

// The `nvs` partition is 0x4000 bytes (partitions.csv). ESP-IDF caps one blob
// at min(508000, 97.6% of the partition - 4000) bytes, so the usable ceiling is
// well under the partition size; asserting against the latter let a 14464-byte
// profile array through that no device could ever commit. Keep in sync with
// partitions.csv, and note the whole namespace shares the same partition, so
// fitting under this bound is necessary but not on its own sufficient.
constexpr std::size_t kNvsPartitionBytes = 0x4000;
constexpr std::size_t kMaxNvsBlobBytes = kNvsPartitionBytes * 976 / 1000 - 4000;

// What has to fit is not a record but a *rewrite*: NVS writes the new copy
// before releasing the old, so a save transiently occupies twice the record
// plus twice the index. Asserting only against the single-blob ceiling is what
// let a layout through that could never be rewritten on a full partition -
// necessary, but never sufficient. A quarter of the partition leaves the Wi-Fi
// credentials, the route overrides and the other namespaces room to coexist.
constexpr std::size_t kMaxRewriteBytes = kNvsPartitionBytes / 4;

static_assert(sizeof(StoredBridgeProfileRecordV4) <= kMaxNvsBlobBytes,
              "host profile record must fit the nvs partition blob budget");
static_assert(2 * (sizeof(StoredBridgeProfileRecordV4) + sizeof(StoredBridgeProfileIndexV4)) <=
                  kMaxRewriteBytes,
              "saving one host profile must fit the nvs rewrite budget");
static_assert(sizeof(StoredBridgeRouteV1) < 512, "route override must remain a small NVS record");

std::string routeKey(std::size_t index)
{
    return std::string(kRoutePrefix) + std::to_string(index);
}

std::string profileKey(std::size_t index)
{
    return std::string(kProfilePrefix) + std::to_string(index);
}

bool copyString(char* destination, std::size_t capacity, const std::string& source)
{
    if (source.size() >= capacity) {
        return false;
    }
    std::memcpy(destination, source.c_str(), source.size() + 1);
    return true;
}

bool storedProfileStringsTerminated(const StoredBridgeProfileV3& stored)
{
    return stored.host_id[sizeof(stored.host_id) - 1] == '\0' &&
           stored.display_name[sizeof(stored.display_name) - 1] == '\0' &&
           stored.bridge_url[sizeof(stored.bridge_url) - 1] == '\0' &&
           stored.device_id[sizeof(stored.device_id) - 1] == '\0' &&
           stored.session_id[sizeof(stored.session_id) - 1] == '\0' &&
           stored.ca_pem[sizeof(stored.ca_pem) - 1] == '\0';
}

BridgeHostProfile decodeStoredProfile(const StoredBridgeProfileV3& stored)
{
    BridgeHostProfile profile;
    profile.host_id = stored.host_id;
    profile.display_name = stored.display_name;
    profile.config.enabled = stored.enabled == 1;
    profile.config.poll_interval_ms = stored.poll_interval_ms;
    profile.config.bridge_url = stored.bridge_url;
    profile.config.device_id = stored.device_id;
    profile.config.session_id = stored.session_id;
    profile.config.ca_pem = stored.ca_pem;
    std::copy(std::begin(stored.auth_key), std::end(stored.auth_key), profile.config.auth_key.begin());
    return profile;
}

// A stored record that cannot be interpreted must not block pairing forever.
// The Watch has no UI to clear one, so a stale or corrupt profiles record would
// otherwise leave the device permanently unpairable -- observed on real
// hardware as a 1671-byte record that no build of StoredBridgeProfilesV3 can
// produce, left behind by a compaction that an earlier out-of-space write
// interrupted. Transient nvs failures stay fail-closed; only a record that is
// definitively unusable is discarded, and re-pairing is the recovery.
void discardUnusableProfilesRecord()
{
    nvs_handle_t handle = 0;
    if (nvs_open(kNamespace, NVS_READWRITE, &handle) != ESP_OK) return;
    bool cleared = true;
    // The index alone would be enough to make the set unreadable, but leaving
    // the records behind would keep their bytes out of circulation - which is
    // the shortage this whole layout exists to avoid.
    esp_err_t result = nvs_erase_key(handle, kProfileIndexKey);
    if (result != ESP_OK && result != ESP_ERR_NVS_NOT_FOUND) {
        ESP_LOGW(kTag, "unusable profile index not cleared: %s", esp_err_to_name(result));
        cleared = false;
    }
    for (std::size_t index = 0; index < kMaxBridgeHostProfiles; ++index) {
        result = nvs_erase_key(handle, profileKey(index).c_str());
        if (result != ESP_OK && result != ESP_ERR_NVS_NOT_FOUND) {
            ESP_LOGW(kTag, "unusable profile record %u not cleared: %s",
                     static_cast<unsigned>(index), esp_err_to_name(result));
            cleared = false;
        }
    }
    if (nvs_commit(handle) != ESP_OK) {
        ESP_LOGW(kTag, "unusable profile record clear not committed");
    } else if (cleared) {
        ESP_LOGW(kTag, "discarded unusable profile records; Watch must be paired again");
    }
    nvs_close(handle);
}

BridgeConfigStatus loadProfilesBlob(BridgeHostProfiles& output)
{
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READONLY, &handle);
    if (result == ESP_ERR_NVS_NOT_FOUND) return BridgeConfigStatus::Missing;
    if (result != ESP_OK) return BridgeConfigStatus::Invalid;
    StoredBridgeProfileIndexV4 header = {};
    std::size_t length = sizeof(header);
    result = nvs_get_blob(handle, kProfileIndexKey, &header, &length);
    if (result == ESP_ERR_NVS_NOT_FOUND) {
        nvs_close(handle);
        return BridgeConfigStatus::Missing;
    }
    if (result != ESP_OK) {
        // A read that failed outright may be transient, so keep it fail-closed
        // rather than discarding a record that could still be good.
        nvs_close(handle);
        return BridgeConfigStatus::Invalid;
    }
    const auto unusable = [&handle]() {
        nvs_close(handle);
        discardUnusableProfilesRecord();
        return BridgeConfigStatus::Missing;
    };
    if (length != sizeof(header) || header.magic != kProfilesMagic ||
        header.version != kProfilesVersion || header.size != sizeof(header) ||
        header.count == 0 || header.count > kMaxBridgeHostProfiles ||
        header.active_index >= header.count) {
        return unusable();
    }
    std::unique_ptr<StoredBridgeProfileRecordV4> stored(new (std::nothrow) StoredBridgeProfileRecordV4{});
    if (!stored) {
        nvs_close(handle);
        return BridgeConfigStatus::Invalid;
    }
    BridgeHostProfiles staging;
    staging.count = header.count;
    staging.active_index = header.active_index;
    for (std::size_t index = 0; index < staging.count; ++index) {
        std::size_t recordLength = sizeof(*stored);
        const esp_err_t recordResult =
            nvs_get_blob(handle, profileKey(index).c_str(), stored.get(), &recordLength);
        if (recordResult != ESP_OK && recordResult != ESP_ERR_NVS_NOT_FOUND) {
            // A transport/storage read failure does not prove the committed
            // record is corrupt. Keep the whole collection untouched so a
            // later read can recover it.
            nvs_close(handle);
            return BridgeConfigStatus::Invalid;
        }
        // An index that counts more records than exist is as unusable as a
        // corrupt one, and leaving it would keep the Watch permanently unpairable.
        if (recordResult == ESP_ERR_NVS_NOT_FOUND || recordLength != sizeof(*stored) ||
            stored->magic != kProfilesMagic || stored->version != kProfilesVersion ||
            stored->size != sizeof(*stored) ||
            !storedProfileStringsTerminated(stored->profile)) {
            return unusable();
        }
        staging.profiles[index] = decodeStoredProfile(stored->profile);
        if (!validateBridgeHostProfile(staging.profiles[index])) {
            return unusable();
        }
        for (std::size_t previous = 0; previous < index; ++previous) {
            if (staging.profiles[previous].host_id == staging.profiles[index].host_id) {
                return unusable();
            }
        }
        StoredBridgeRouteV1 route = {};
        std::size_t routeLength = sizeof(route);
        const std::string key = routeKey(index);
        const esp_err_t routeResult = nvs_get_blob(handle, key.c_str(), &route, &routeLength);
        if (routeResult == ESP_OK && routeLength == sizeof(route) && route.magic == kRouteMagic &&
            route.version == kRouteVersion && route.size == sizeof(route) &&
            route.host_id[sizeof(route.host_id) - 1] == '\0' &&
            route.bridge_url[sizeof(route.bridge_url) - 1] == '\0' &&
            staging.profiles[index].host_id == route.host_id) {
            BridgeDeviceConfig candidate = staging.profiles[index].config;
            candidate.bridge_url = route.bridge_url;
            if (validateBridgeDeviceConfig(candidate) == BridgeConfigStatus::Ready) {
                staging.profiles[index].config.bridge_url = route.bridge_url;
            } else {
                ESP_LOGW(kTag, "ignored invalid route override at index %u",
                         static_cast<unsigned>(index));
            }
        } else if (routeResult != ESP_OK && routeResult != ESP_ERR_NVS_NOT_FOUND) {
            ESP_LOGW(kTag, "route override read failed at index %u: %s",
                     static_cast<unsigned>(index), esp_err_to_name(routeResult));
        }
    }
    uint8_t activeIndex = 0;
    if (nvs_get_u8(handle, kActiveIndexKey, &activeIndex) == ESP_OK && activeIndex < staging.count) {
        staging.active_index = activeIndex;
    }
    nvs_close(handle);
    output = std::move(staging);
    return BridgeConfigStatus::Ready;
}

bool encodeStoredProfile(StoredBridgeProfileV3& stored, const BridgeHostProfile& profile)
{
    if (!validateBridgeHostProfile(profile) ||
        !copyString(stored.host_id, sizeof(stored.host_id), profile.host_id) ||
        !copyString(stored.display_name, sizeof(stored.display_name), profile.display_name) ||
        !copyString(stored.bridge_url, sizeof(stored.bridge_url), profile.config.bridge_url) ||
        !copyString(stored.device_id, sizeof(stored.device_id), profile.config.device_id) ||
        !copyString(stored.session_id, sizeof(stored.session_id), profile.config.session_id) ||
        !copyString(stored.ca_pem, sizeof(stored.ca_pem), profile.config.ca_pem)) {
        return false;
    }
    stored.enabled = profile.config.enabled ? 1 : 0;
    stored.poll_interval_ms = profile.config.poll_interval_ms;
    std::copy(profile.config.auth_key.begin(), profile.config.auth_key.end(), std::begin(stored.auth_key));
    return true;
}

void eraseLegacyRecords()
{
    nvs_handle_t handle = 0;
    if (nvs_open(kNamespace, NVS_READWRITE, &handle) != ESP_OK) return;
    for (const char* key : {kLegacyConfigBlobKey, kLegacyProfilesBlobKey, kLegacyProfilesV3BlobKey}) {
        const esp_err_t result = nvs_erase_key(handle, key);
        if (result != ESP_OK && result != ESP_ERR_NVS_NOT_FOUND) {
            ESP_LOGW(kTag, "legacy record %s not reclaimed: %s", key, esp_err_to_name(result));
        }
    }
    if (nvs_commit(handle) != ESP_OK) {
        ESP_LOGW(kTag, "legacy record reclaim not committed");
    }
    nvs_close(handle);
}

/**
 * Writes one profile and the index that admits it.
 *
 * Only the record that changed is rewritten. The previous format rewrote all
 * three on every pairing, which is what put a save at 88% of the partition and
 * made ESP_ERR_NVS_NOT_ENOUGH_SPACE reachable from an ordinary second computer.
 *
 * The record is written before the index: a record with no index entry is
 * simply unreferenced, whereas an index promising a record that is not there
 * yet is exactly the unusable state that costs the wearer every pairing.
 */
esp_err_t saveProfileAt(std::size_t index, const BridgeHostProfile& profile,
                        std::size_t count, std::size_t activeIndex)
{
    if (index >= kMaxBridgeHostProfiles || count == 0 || count > kMaxBridgeHostProfiles ||
        activeIndex >= count || index >= count) return ESP_ERR_INVALID_ARG;
    std::unique_ptr<StoredBridgeProfileRecordV4> stored(new (std::nothrow) StoredBridgeProfileRecordV4{});
    if (!stored) return ESP_ERR_NO_MEM;
    stored->magic = kProfilesMagic;
    stored->version = kProfilesVersion;
    stored->size = sizeof(*stored);
    if (!encodeStoredProfile(stored->profile, profile)) return ESP_ERR_INVALID_ARG;
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK) return result;
    result = nvs_set_blob(handle, profileKey(index).c_str(), stored.get(), sizeof(*stored));
    if (result == ESP_OK) {
        StoredBridgeProfileIndexV4 header = {};
        header.magic = kProfilesMagic;
        header.version = kProfilesVersion;
        header.size = sizeof(header);
        header.count = static_cast<uint8_t>(count);
        header.active_index = static_cast<uint8_t>(activeIndex);
        result = nvs_set_blob(handle, kProfileIndexKey, &header, sizeof(header));
    }
    if (result == ESP_OK) result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

}  // namespace

constexpr const char* kTransportKey = "transport";

esp_err_t saveTransportPreferenceByte(uint8_t preference)
{
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK) return result;
    result = nvs_set_u8(handle, kTransportKey, preference);
    if (result == ESP_OK) result = nvs_commit(handle);
    nvs_close(handle);
    return result;
}

uint8_t loadTransportPreferenceByte(uint8_t fallback)
{
    nvs_handle_t handle = 0;
    if (nvs_open(kNamespace, NVS_READONLY, &handle) != ESP_OK) return fallback;
    uint8_t stored = fallback;
    const esp_err_t result = nvs_get_u8(handle, kTransportKey, &stored);
    nvs_close(handle);
    return result == ESP_OK ? stored : fallback;
}

BridgeConfigStatus loadBridgeHostProfiles(BridgeHostProfiles& output)
{
    return loadProfilesBlob(output);
}

BridgeConfigStatus loadBridgeDeviceConfig(BridgeDeviceConfig& output)
{
    BridgeHostProfiles profiles;
    const BridgeConfigStatus profilesStatus = loadBridgeHostProfiles(profiles);
    if (profilesStatus == BridgeConfigStatus::Ready) {
        output = profiles.profiles[profiles.active_index].config;
        return BridgeConfigStatus::Ready;
    }
    return profilesStatus;
}

esp_err_t upsertBridgeHostProfile(const BridgeHostProfile& profile, bool activate,
                                  std::size_t* savedIndex)
{
    if (!validateBridgeHostProfile(profile)) return ESP_ERR_INVALID_ARG;
    BridgeHostProfiles profiles;
    const BridgeConfigStatus status = loadBridgeHostProfiles(profiles);
    if (status != BridgeConfigStatus::Ready && status != BridgeConfigStatus::Missing) {
        return ESP_ERR_INVALID_STATE;
    }
    if (status == BridgeConfigStatus::Missing) profiles = {};
    std::size_t index = profiles.count;
    for (std::size_t candidate = 0; candidate < profiles.count; ++candidate) {
        if (profiles.profiles[candidate].host_id == profile.host_id) {
            index = candidate;
            break;
        }
    }
    if (index == profiles.count) {
        if (profiles.count >= kMaxBridgeHostProfiles) return ESP_ERR_NO_MEM;
        ++profiles.count;
    }
    profiles.profiles[index] = profile;
    if (activate || profiles.count == 1) profiles.active_index = index;
    const esp_err_t result = saveProfileAt(index, profile, profiles.count, profiles.active_index);
    if (result != ESP_OK) return result;
    eraseLegacyRecords();
    if (savedIndex) *savedIndex = index;
    return result;
}

esp_err_t selectBridgeHostProfile(std::size_t index)
{
    BridgeHostProfiles profiles;
    if (loadBridgeHostProfiles(profiles) != BridgeConfigStatus::Ready || index >= profiles.count) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK) return result;
    result = nvs_set_u8(handle, kActiveIndexKey, static_cast<uint8_t>(index));
    if (result == ESP_OK) result = nvs_commit(handle);
    nvs_close(handle);
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "active profile update failed: %s", esp_err_to_name(result));
    }
    return result;
}

esp_err_t updateActiveBridgeUrl(const std::string& bridgeUrl)
{
    BridgeHostProfiles profiles;
    if (loadBridgeHostProfiles(profiles) != BridgeConfigStatus::Ready ||
        profiles.active_index >= profiles.count) {
        return ESP_ERR_INVALID_STATE;
    }
    BridgeDeviceConfig candidate = profiles.profiles[profiles.active_index].config;
    candidate.bridge_url = bridgeUrl;
    if (validateBridgeDeviceConfig(candidate) != BridgeConfigStatus::Ready) {
        return ESP_ERR_INVALID_ARG;
    }
    StoredBridgeRouteV1 route = {};
    route.magic = kRouteMagic;
    route.version = kRouteVersion;
    route.size = sizeof(route);
    const BridgeHostProfile& profile = profiles.profiles[profiles.active_index];
    if (!copyString(route.host_id, sizeof(route.host_id), profile.host_id) ||
        !copyString(route.bridge_url, sizeof(route.bridge_url), bridgeUrl)) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK) return result;
    const std::string key = routeKey(profiles.active_index);
    result = nvs_set_blob(handle, key.c_str(), &route, sizeof(route));
    if (result == ESP_OK) result = nvs_commit(handle);
    nvs_close(handle);
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "route update failed at index %u: %s",
                 static_cast<unsigned>(profiles.active_index), esp_err_to_name(result));
    }
    return result;
}

uint32_t beginBridgeLeaseEpoch()
{
    // The lease epoch is what makes request ids unique across reboots, and what
    // lets the Bridge refuse everything from an earlier boot. An increment that
    // did not reach Flash would be handed out again after the next reset, so
    // without a committed write there is no lease: 0 keeps the transport closed.
    // A failed read is treated the same way rather than as "start from 1".
    nvs_handle_t handle = 0;
    esp_err_t result = nvs_open(kNamespace, NVS_READWRITE, &handle);
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "lease epoch unavailable: %s", esp_err_to_name(result));
        return 0;
    }
    int32_t epoch = 0;
    result = nvs_get_i32(handle, "lease_epoch", &epoch);
    if (result == ESP_ERR_NVS_NOT_FOUND) {
        epoch = 0;
        result = ESP_OK;
    }
    if (result == ESP_OK) {
        if (epoch < 0 || epoch == INT32_MAX) {
            epoch = 0;
        }
        ++epoch;
        result = nvs_set_i32(handle, "lease_epoch", epoch);
    }
    if (result == ESP_OK) result = nvs_commit(handle);
    nvs_close(handle);
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "lease epoch not persisted: %s", esp_err_to_name(result));
        return 0;
    }
    return static_cast<uint32_t>(epoch);
}

}  // namespace vibecoding
