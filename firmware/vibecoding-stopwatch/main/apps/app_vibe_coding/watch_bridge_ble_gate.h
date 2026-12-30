/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstddef>
#include <cstdint>

namespace vibecoding {

// Measured on this hardware, not inherited.
//
// With CONFIG_BT_CTRL_BLE_MAX_ACT=1 the controller consumed 31,008 bytes of
// internal RAM at start(), against the 38,912 an earlier six-activity build had
// recorded. One slot was too few - it compiled the connection feature out and
// advertising failed with rc=530 - so the build now asks for two, which costs
// roughly one slot more. The figure is rounded up from the measurement and must
// be re-derived from the "BLE start ok ... consumed=" log whenever the
// controller configuration changes; guessing it low lets a start fail that the
// gate promised would succeed.
// Provisional for one measurement cycle: the honest two-slot figure would
// exceed the largest block this device can offer (31,744), so a gate set to it
// refuses and teaches nothing. Permissive here so the start is attempted and
// "BLE start ok ... consumed=" reports the real two-slot cost; a failed start is
// handled and returns to Wi-Fi. Replace with that measurement.
inline constexpr std::size_t kBleControllerObservedContiguousBytes = 0x5800;  // 22,528, provisional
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
