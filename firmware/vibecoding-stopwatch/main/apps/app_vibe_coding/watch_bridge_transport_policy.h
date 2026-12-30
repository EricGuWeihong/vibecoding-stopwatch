/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstdint>

#include "watch_bridge_transport_lifecycle.h"

namespace vibecoding {

/**
 * How the wearer wants the link chosen. Persisted, because a machine that cannot
 * route between its own clients does not become routable overnight, and having
 * to re-pick after every reboot would be its own defect.
 *
 * The factory default is WifiOnly (see WatchBridgeReceiver): Auto moves to BLE
 * after Wi-Fi has failed for kWifiFailureBeforeBleMs and then stays on BLE until
 * the wearer changes the setting or the watch restarts, which is the right trade
 * only for someone who has set up the desktop BLE helper.
 */
enum class TransportPreference : uint8_t {
    Auto = 0,   ///< Wi-Fi, falling back to BLE once Wi-Fi cannot reach the Bridge; no automatic return.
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
 * After BLE could not be brought up, how long before it may be attempted again.
 *
 * Both a refused runtime memory gate and a failed controller start count: either
 * way the controller is not running, and retrying immediately would only tear
 * Wi-Fi down and bring it back up again. The cooldown applies under BleOnly too;
 * only a deliberate change of the setting clears it early.
 */
inline constexpr uint32_t kBleStartFailureCooldownMs = 5 * 60'000;

/** Whether a lifecycle event means the BLE attempt failed and the cooldown starts. */
inline bool bleAttemptStartsCooldown(LocalTransportEvent event)
{
    return event == LocalTransportEvent::BleMemoryRejected ||
           event == LocalTransportEvent::BleStartFailed;
}

/** Whether a failed BLE attempt still blocks the next one at now_ms. */
inline bool bleCooldownActive(bool bleStartFailed, uint32_t nowMs, uint32_t lastFailureMs)
{
    return bleStartFailed && nowMs - lastFailureMs < kBleStartFailureCooldownMs;
}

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
