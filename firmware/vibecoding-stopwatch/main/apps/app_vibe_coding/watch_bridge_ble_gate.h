/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstddef>
#include <cstdint>

namespace vibecoding {

// The largest contiguous internal block the controller needs at start().
//
// From the author's device (one watch, two-slot controller,
// CONFIG_BT_CTRL_BLE_MAX_ACT=2), where the BLE runtime ran daily for about a
// month with this value. An earlier capture on that device saw a largest free
// internal block of 31,744 bytes, against the 30,720 this gate requires with
// its safety margin - which is why the release check below exists. A refused
// gate or a failed start is handled: the watch stays on Wi-Fi and waits out
// kBleStartFailureCooldownMs.
//
// Release check: capture "BLE runtime gate: ready largest=X required=Y" from
// the candidate on a real watch; if X - Y is below 8 KiB, do not release.
// Re-derive this value from the "BLE start ok ... consumed=" log whenever the
// controller configuration changes. The Bridge firmware gate
// (bridge/src/firmware/ble-memory-budget.ts) carries the same three constants
// and a test fails if they drift apart.
inline constexpr std::size_t kBleControllerObservedContiguousBytes = 0x5800;  // 22,528
inline constexpr std::size_t kBleControllerContiguousSafetyBytes = 8 * 1024;
inline constexpr std::size_t kBleRuntimeMinimumFreeInternalBytes = 64 * 1024;

enum class BleRuntimeGateStatus : uint8_t {
    Ready,
    NativeAppsNotReady,
    WifiAlreadyStarted,
    InsufficientLargestInternalBlock,
    InsufficientFreeInternalMemory,
};

struct BleRuntimeMemorySnapshot {
    bool native_apps_ready = false;
    bool wifi_started = false;
    std::size_t largest_internal_block = 0;
    std::size_t free_internal_bytes = 0;
};

BleRuntimeGateStatus evaluateBleRuntimeGate(const BleRuntimeMemorySnapshot& snapshot);
const char* bleRuntimeGateStatusText(BleRuntimeGateStatus status);

}  // namespace vibecoding
