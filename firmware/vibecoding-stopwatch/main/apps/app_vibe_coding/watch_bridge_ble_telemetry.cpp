/* SPDX-License-Identifier: MIT */
#include "watch_bridge_ble_telemetry.h"

#include "watch_bridge_ble_gate.h"

#include <esp_heap_caps.h>
#include <esp_log.h>

namespace vibecoding {
namespace {

constexpr const char* kTag = "VibeBleMem";

const char* checkpointText(BleMemoryCheckpoint checkpoint)
{
    switch (checkpoint) {
        case BleMemoryCheckpoint::HalReady: return "hal_ready";
        case BleMemoryCheckpoint::ReceiverStarted: return "receiver_started";
        case BleMemoryCheckpoint::NativeAppsReady: return "native_apps_ready";
        default: return "invalid";
    }
}

}  // namespace

void logBleMemoryCheckpoint(BleMemoryCheckpoint checkpoint, bool nativeAppsReady,
                            bool wifiStarted)
{
    const BleRuntimeMemorySnapshot snapshot = {
        .native_apps_ready = nativeAppsReady,
        .wifi_started = wifiStarted,
        .largest_internal_block = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        .free_internal_bytes = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
    };
    ESP_LOGI(kTag,
             "BLE_MEMORY checkpoint=%s native_apps=%u wifi_started=%u largest_internal=%u free_internal=%u gate=%s",
             checkpointText(checkpoint), snapshot.native_apps_ready ? 1U : 0U,
             snapshot.wifi_started ? 1U : 0U,
             static_cast<unsigned int>(snapshot.largest_internal_block),
             static_cast<unsigned int>(snapshot.free_internal_bytes),
             bleRuntimeGateStatusText(evaluateBleRuntimeGate(snapshot)));
}

}  // namespace vibecoding
