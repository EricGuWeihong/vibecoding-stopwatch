/* SPDX-License-Identifier: MIT */
#include "watch_bridge_ble_gate.h"

namespace vibecoding {

BleRuntimeGateStatus evaluateBleRuntimeGate(const BleRuntimeMemorySnapshot& snapshot)
{
    if (!snapshot.native_apps_ready) return BleRuntimeGateStatus::NativeAppsNotReady;
    if (snapshot.wifi_started) return BleRuntimeGateStatus::WifiAlreadyStarted;
    if (snapshot.largest_internal_block <
        kBleControllerObservedContiguousBytes + kBleControllerContiguousSafetyBytes) {
        return BleRuntimeGateStatus::InsufficientLargestInternalBlock;
    }
    if (snapshot.free_internal_bytes < kBleRuntimeMinimumFreeInternalBytes) {
        return BleRuntimeGateStatus::InsufficientFreeInternalMemory;
    }
    return BleRuntimeGateStatus::Ready;
}

const char* bleRuntimeGateStatusText(BleRuntimeGateStatus status)
{
    switch (status) {
        case BleRuntimeGateStatus::Ready: return "ready";
        case BleRuntimeGateStatus::NativeAppsNotReady: return "native_apps_not_ready";
        case BleRuntimeGateStatus::WifiAlreadyStarted: return "wifi_already_started";
        case BleRuntimeGateStatus::InsufficientLargestInternalBlock: return "largest_block_insufficient";
        case BleRuntimeGateStatus::InsufficientFreeInternalMemory: return "free_internal_insufficient";
        default: return "invalid";
    }
}

}  // namespace vibecoding
