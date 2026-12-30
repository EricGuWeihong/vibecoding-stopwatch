/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class BleMemoryCheckpoint : uint8_t {
    HalReady,
    ReceiverStarted,
    NativeAppsReady,
};

// Read-only diagnostic: samples allocator state and emits one bounded log
// record. It never initializes, stops, or otherwise calls the BLE runtime.
void logBleMemoryCheckpoint(BleMemoryCheckpoint checkpoint, bool nativeAppsReady,
                            bool wifiStarted);

}  // namespace vibecoding
