/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <esp_err.h>
#include <string>

namespace vibecoding {

enum class BridgeConfigStatus : uint8_t {
    Disabled,
    Missing,
    Invalid,
    Ready,
};

struct BridgeDeviceConfig {
    bool enabled = false;
    std::string bridge_url;
    std::string device_id;
    std::string session_id;
    std::array<uint8_t, 32> auth_key = {};
    std::string ca_pem;
    uint32_t poll_interval_ms = 5000;
};

constexpr std::size_t kMaxBridgeHostProfiles = 3;

// The Bridge CA is one self-signed P-256 certificate, ~670 bytes as PEM. The
// host profile array is stored as a single fixed-size NVS blob, so this bound
// is multiplied by kMaxBridgeHostProfiles and is what keeps that blob inside
// the `nvs` partition's blob budget. It is a capacity, so the longest storable
// PEM is kMaxCaPemBytes - 1 bytes plus the terminator.
constexpr std::size_t kMaxCaPemBytes = 1024;

struct BridgeHostProfile {
    std::string host_id;
    std::string display_name;
    BridgeDeviceConfig config;
};

struct BridgeHostProfiles {
    std::array<BridgeHostProfile, kMaxBridgeHostProfiles> profiles = {};
    std::size_t count = 0;
    std::size_t active_index = 0;
};

BridgeConfigStatus validateBridgeDeviceConfig(const BridgeDeviceConfig& config);
bool validateBridgeHostProfile(const BridgeHostProfile& profile);
BridgeConfigStatus loadBridgeHostProfiles(BridgeHostProfiles& output);
BridgeConfigStatus loadBridgeDeviceConfig(BridgeDeviceConfig& output);
esp_err_t upsertBridgeHostProfile(const BridgeHostProfile& profile, bool activate,
                                  std::size_t* savedIndex = nullptr);
esp_err_t selectBridgeHostProfile(std::size_t index);
esp_err_t updateActiveBridgeUrl(const std::string& bridgeUrl);
uint32_t beginBridgeLeaseEpoch();

// The transport choice is stored as a plain byte so this layer stays free of
// the transport policy types. Losing it on reboot silently returned the wearer
// to AUTO, which on a working Wi-Fi meant BLE never started again.
esp_err_t saveTransportPreferenceByte(uint8_t preference);
uint8_t loadTransportPreferenceByte(uint8_t fallback);

}  // namespace vibecoding
