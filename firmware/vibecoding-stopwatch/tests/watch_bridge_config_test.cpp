/*
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_config.h"

#include <cassert>
#include <cstdint>

int main()
{
    using namespace vibecoding;
    BridgeDeviceConfig config;
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Disabled);

    config.enabled = true;
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Missing);

    config.bridge_url = "https://bridge.local:9443/v1/watch/exchange";
    config.device_id = "stopwatch-02-00-00-00-00-01";
    config.session_id = "watch-02-00-00-00-00-01";
    config.auth_key.fill(0x5a);
    config.ca_pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Ready);
    BridgeHostProfile profile{"personal-mac", "EXAMPLE MAC", config};
    assert(validateBridgeHostProfile(profile));
    profile.host_id = "bad host";
    assert(!validateBridgeHostProfile(profile));
    profile.host_id = "personal-mac";
    profile.display_name = "BAD\nHOST";
    assert(!validateBridgeHostProfile(profile));

    config.bridge_url = "http://bridge.local/v1/watch/exchange";
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Invalid);
    config.bridge_url = "https://bridge.local:9443/v1/watch/exchange\r\nX: injected";
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Invalid);
    config.bridge_url = "https://bridge.local:9443/v1/watch/exchange";
    config.poll_interval_ms = 100;
    assert(validateBridgeDeviceConfig(config) == BridgeConfigStatus::Invalid);
    return 0;
}
