/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstdint>

namespace vibecoding {

/**
 * How the wearer wants the link chosen. Persisted, because a machine that cannot
 * route between its own clients does not become routable overnight, and having
 * to re-pick after every reboot would be its own defect.
 */
enum class TransportPreference : uint8_t {
    Auto = 0,   ///< Wi-Fi, falling back to BLE once Wi-Fi cannot reach the Bridge.
    WifiOnly,   ///< Never switch. For diagnosing whether BLE is the problem.
    BleOnly,    ///< Go straight to BLE and stay there.
};

const char* transportPreferenceText(TransportPreference preference);

/**
 * How long Wi-Fi must be failing to reach the Bridge before BLE is worth trying.
 *
 * This is time spent with the radio associated and exchanges still failing - the
 * signature of a network that isolates its clients - not merely time spent
 * connecting.
 */
inline constexpr uint32_t kWifiFailureBeforeBleMs = 30'000;

/**
 * After BLE fails to *start*, how long before Wi-Fi failure may trigger it again.
 *
 * A failed start means the controller could not be brought up at all - typically
 * the runtime memory gate - so retrying immediately would just fail again.
 */
inline constexpr uint32_t kBleStartFailureCooldownMs = 5 * 60'000;

struct AutomaticTransportPolicyInput {
    TransportPreference preference = TransportPreference::Auto;
    uint32_t now_ms = 0;
    uint32_t unhealthy_since_ms = 0;
    uint32_t last_ble_failure_ms = 0;
    bool unhealthy_observed = false;
    bool ble_start_failed = false;
    bool native_apps_ready = false;
    bool mutation_in_flight = false;
};

bool shouldAutomaticallyRequestBle(const AutomaticTransportPolicyInput& input);

/**
 * Whether to abandon BLE and go back to Wi-Fi.
 *
 * Deliberately *not* driven by a timer. The previous policy returned to Wi-Fi
 * after sixty seconds without a peer, which on a network that isolates clients
 * meant an endless Wi-Fi/BLE cycle: every switch cleared the transport-ready
 * flag and rejected voice uploads, so the wearer lost the feature to a retry
 * loop that could never succeed. BLE advertising with nobody connected yet is a
 * normal waiting state, not a failure.
 *
 * Only an unusable controller sends the device back, and only under Auto -
 * BleOnly means the wearer has decided Wi-Fi is not an option.
 */
bool shouldRestoreWifi(TransportPreference preference, bool bleStartFailed, bool mutationInFlight);

/**
 * A retry sleep must end as soon as useful work arrives or the physical link
 * changes state. A BLE helper can reconnect in a few seconds while the receiver
 * is sleeping through a 60-second exponential backoff; observing that edge lets
 * the Watch refresh immediately instead of looking permanently offline.
 */
inline bool shouldInterruptTransportWait(bool mutationInFlight,
                                         bool connectedAtStart,
                                         bool connectedNow)
{
    return mutationInFlight || connectedAtStart != connectedNow;
}

}  // namespace vibecoding
