/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_config.h"

#include <algorithm>

namespace vibecoding {
namespace {

bool safeText(const std::string& value, std::size_t maxLength)
{
    return !value.empty() && value.size() <= maxLength &&
           std::none_of(value.begin(), value.end(), [](char character) {
               const unsigned char byte = static_cast<unsigned char>(character);
               return byte == 0 || byte == '\r' || byte == '\n' || byte < 0x20;
           });
}

bool allZero(const std::array<uint8_t, 32>& key)
{
    return std::all_of(key.begin(), key.end(), [](uint8_t byte) { return byte == 0; });
}

bool safeHostId(const std::string& value)
{
    if (value.empty() || value.size() > 96) return false;
    return std::all_of(value.begin(), value.end(), [](char character) {
        const unsigned char byte = static_cast<unsigned char>(character);
        return (byte >= 'a' && byte <= 'z') || (byte >= 'A' && byte <= 'Z') ||
               (byte >= '0' && byte <= '9') || byte == '.' || byte == '_' || byte == '-';
    });
}

}  // namespace

BridgeConfigStatus validateBridgeDeviceConfig(const BridgeDeviceConfig& config)
{
    if (!config.enabled) {
        return BridgeConfigStatus::Disabled;
    }
    if (config.bridge_url.empty() || config.device_id.empty() || config.session_id.empty() ||
        config.ca_pem.empty() || allZero(config.auth_key)) {
        return BridgeConfigStatus::Missing;
    }
    if (config.bridge_url.rfind("https://", 0) != 0 || !safeText(config.bridge_url, 256) ||
        config.bridge_url.find("/v1/watch/exchange") == std::string::npos ||
        !safeText(config.device_id, 96) || !safeText(config.session_id, 160) ||
        config.ca_pem.size() >= kMaxCaPemBytes ||
        config.ca_pem.find("-----BEGIN CERTIFICATE-----") == std::string::npos ||
        config.ca_pem.find("-----END CERTIFICATE-----") == std::string::npos ||
        config.poll_interval_ms < 2000 || config.poll_interval_ms > 60000) {
        return BridgeConfigStatus::Invalid;
    }
    return BridgeConfigStatus::Ready;
}

bool validateBridgeHostProfile(const BridgeHostProfile& profile)
{
    return safeHostId(profile.host_id) && safeText(profile.display_name, 64) &&
           validateBridgeDeviceConfig(profile.config) == BridgeConfigStatus::Ready;
}

}  // namespace vibecoding
