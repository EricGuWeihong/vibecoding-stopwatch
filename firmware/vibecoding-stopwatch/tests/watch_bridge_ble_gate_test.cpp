/* SPDX-License-Identifier: MIT */
#include "apps/app_vibe_coding/watch_bridge_ble_gate.h"

#include <cassert>
#include <string_view>

int main()
{
    using namespace vibecoding;
    BleRuntimeMemorySnapshot snapshot;
    assert(evaluateBleRuntimeGate(snapshot) == BleRuntimeGateStatus::NativeAppsNotReady);
    assert(std::string_view(bleRuntimeGateStatusText(BleRuntimeGateStatus::NativeAppsNotReady)) ==
           "native_apps_not_ready");
    snapshot.native_apps_ready = true;
    snapshot.wifi_started = true;
    assert(evaluateBleRuntimeGate(snapshot) == BleRuntimeGateStatus::WifiAlreadyStarted);
    snapshot.wifi_started = false;
    snapshot.largest_internal_block =
        kBleControllerObservedContiguousBytes + kBleControllerContiguousSafetyBytes - 1;
    snapshot.free_internal_bytes = kBleRuntimeMinimumFreeInternalBytes;
    assert(evaluateBleRuntimeGate(snapshot) == BleRuntimeGateStatus::InsufficientLargestInternalBlock);
    snapshot.largest_internal_block += 1;
    snapshot.free_internal_bytes -= 1;
    assert(evaluateBleRuntimeGate(snapshot) == BleRuntimeGateStatus::InsufficientFreeInternalMemory);
    snapshot.free_internal_bytes += 1;
    assert(evaluateBleRuntimeGate(snapshot) == BleRuntimeGateStatus::Ready);
    assert(std::string_view(bleRuntimeGateStatusText(BleRuntimeGateStatus::Ready)) == "ready");
    return 0;
}
