/* SPDX-License-Identifier: MIT */
#include "watch_bridge_transport_policy.h"

namespace vibecoding {

const char* transportPreferenceText(TransportPreference preference)
{
    switch (preference) {
        case TransportPreference::WifiOnly: return "WI-FI ONLY";
        case TransportPreference::BleOnly: return "BLE ONLY";
        case TransportPreference::Auto:
        default:
            return "AUTO";
    }
}

bool shouldAutomaticallyRequestBle(const AutomaticTransportPolicyInput& input)
{
    if (input.preference == TransportPreference::WifiOnly) return false;
    // Starting the controller allocates from a heap the apps are still filling,
    // and switching mid-command would lose it.
    if (!input.native_apps_ready || input.mutation_in_flight) return false;
    // A controller that would not start (or a memory gate that refused it) will
    // not do better a second later. Checked before the BleOnly shortcut: without
    // it BLE ONLY tore Wi-Fi down and rebuilt it on every health observation.
    if (bleCooldownActive(input.ble_start_failed, input.now_ms, input.last_ble_failure_ms)) return false;
    // Chosen explicitly: no waiting for Wi-Fi to prove itself unusable first.
    if (input.preference == TransportPreference::BleOnly) return true;

    if (!input.unhealthy_observed) return false;
    return input.now_ms - input.unhealthy_since_ms >= kWifiFailureBeforeBleMs;
}

bool shouldRestoreWifi(TransportPreference preference, bool bleStartFailed, bool mutationInFlight)
{
    if (mutationInFlight) return false;
    if (preference == TransportPreference::WifiOnly) return true;
    // Under BleOnly the wearer has ruled Wi-Fi out; leaving the device with no
    // link at all is more honest than silently using the one they excluded, and
    // the failure is reported rather than hidden by a switch.
    if (preference == TransportPreference::BleOnly) return false;
    return bleStartFailed;
}

}  // namespace vibecoding
