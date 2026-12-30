/* SPDX-License-Identifier: MIT */
#include "apps/app_vibe_coding/watch_bridge_transport_policy.h"

#include <cassert>
#include <cstring>

int main()
{
    using namespace vibecoding;

    AutomaticTransportPolicyInput input = {
        .preference = TransportPreference::Auto,
        .now_ms = 40'000, .unhealthy_since_ms = 10'001, .last_ble_failure_ms = 0,
        .unhealthy_observed = true, .ble_start_failed = false,
        .native_apps_ready = true, .mutation_in_flight = false,
    };

    // Wi-Fi must be failing for the full window before BLE is worth starting.
    assert(!shouldAutomaticallyRequestBle(input));
    input.unhealthy_since_ms = 10'000;
    assert(shouldAutomaticallyRequestBle(input));

    // Never switch mid-command, and never before the apps have finished starting.
    input.mutation_in_flight = true;
    assert(!shouldAutomaticallyRequestBle(input));
    input.mutation_in_flight = false;
    input.native_apps_ready = false;
    assert(!shouldAutomaticallyRequestBle(input));
    input.native_apps_ready = true;

    // A controller that failed to start is not retried immediately.
    input.ble_start_failed = true;
    input.last_ble_failure_ms = 20'000;
    assert(!shouldAutomaticallyRequestBle(input));
    input.now_ms = 320'001;
    assert(shouldAutomaticallyRequestBle(input));
    input.ble_start_failed = false;
    input.now_ms = 40'000;

    // A refused memory gate counts as a failed attempt, exactly like a failed
    // start; nothing else in the lifecycle starts the cooldown.
    assert(bleAttemptStartsCooldown(LocalTransportEvent::BleMemoryRejected));
    assert(bleAttemptStartsCooldown(LocalTransportEvent::BleStartFailed));
    assert(!bleAttemptStartsCooldown(LocalTransportEvent::BleMemoryAccepted));
    assert(!bleAttemptStartsCooldown(LocalTransportEvent::BleStarted));
    assert(!bleAttemptStartsCooldown(LocalTransportEvent::BleStopFailed));
    assert(!bleAttemptStartsCooldown(LocalTransportEvent::RequestBleFallback));
    assert(bleCooldownActive(true, 20'000, 20'000));
    assert(bleCooldownActive(true, 20'000 + kBleStartFailureCooldownMs - 1, 20'000));
    assert(!bleCooldownActive(true, 20'000 + kBleStartFailureCooldownMs, 20'000));
    assert(!bleCooldownActive(false, 20'000, 20'000));
    // millis() wraps; unsigned subtraction keeps the window correct across it.
    assert(bleCooldownActive(true, 1'000, 0xFFFF'FFFFu - 1'000));

    // After a refused gate under AUTO the Wi-Fi failure window alone does not
    // trigger another attempt until the cooldown has passed.
    input.ble_start_failed = true;
    input.last_ble_failure_ms = 35'000;
    assert(!shouldAutomaticallyRequestBle(input));
    input.now_ms = 35'000 + kBleStartFailureCooldownMs;
    assert(shouldAutomaticallyRequestBle(input));

    // BLE ONLY obeys the same cooldown: it used to return before the check and
    // rebuilt Wi-Fi only to tear it down again on every health observation.
    input.preference = TransportPreference::BleOnly;
    input.unhealthy_observed = false;
    input.now_ms = 36'000;
    assert(!shouldAutomaticallyRequestBle(input));
    input.now_ms = 35'000 + kBleStartFailureCooldownMs - 1;
    assert(!shouldAutomaticallyRequestBle(input));
    input.now_ms = 35'000 + kBleStartFailureCooldownMs;
    assert(shouldAutomaticallyRequestBle(input));
    input.preference = TransportPreference::Auto;
    input.unhealthy_observed = true;
    input.ble_start_failed = false;
    input.last_ble_failure_ms = 0;
    input.now_ms = 40'000;

    // Explicit choices ignore the Wi-Fi observation entirely.
    input.preference = TransportPreference::WifiOnly;
    assert(!shouldAutomaticallyRequestBle(input));
    input.preference = TransportPreference::BleOnly;
    input.unhealthy_observed = false;
    assert(shouldAutomaticallyRequestBle(input));
    // Even BleOnly waits for the apps and never interrupts a command.
    input.mutation_in_flight = true;
    assert(!shouldAutomaticallyRequestBle(input));
    input.mutation_in_flight = false;

    // Waiting on BLE with no peer yet is not a reason to go back to Wi-Fi. The
    // previous timer-driven restore produced an endless cycle on a network that
    // isolates clients, and every switch rejected voice uploads.
    assert(!shouldRestoreWifi(TransportPreference::Auto, false, false));
    assert(shouldRestoreWifi(TransportPreference::Auto, true, false));
    // Never abandon the link while a command is in flight.
    assert(!shouldRestoreWifi(TransportPreference::Auto, true, true));
    // BleOnly means Wi-Fi was ruled out; report the failure rather than override.
    assert(!shouldRestoreWifi(TransportPreference::BleOnly, true, false));
    // WifiOnly returns immediately, however BLE is doing.
    assert(shouldRestoreWifi(TransportPreference::WifiOnly, false, false));

    // Reconnect and disconnect edges wake retry backoff immediately. Stable idle
    // links keep sleeping, while newly queued user work always wakes the loop.
    assert(!shouldInterruptTransportWait(false, false, false));
    assert(!shouldInterruptTransportWait(false, true, true));
    assert(shouldInterruptTransportWait(true, false, false));
    assert(shouldInterruptTransportWait(false, false, true));
    assert(shouldInterruptTransportWait(false, true, false));

    assert(std::strcmp(transportPreferenceText(TransportPreference::Auto), "AUTO") == 0);
    assert(std::strcmp(transportPreferenceText(TransportPreference::WifiOnly), "WI-FI ONLY") == 0);
    assert(std::strcmp(transportPreferenceText(TransportPreference::BleOnly), "BLE ONLY") == 0);
    return 0;
}
