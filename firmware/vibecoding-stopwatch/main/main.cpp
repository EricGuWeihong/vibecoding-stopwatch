/*
 * SPDX-FileCopyrightText: 2026 M5Stack Technology CO LTD
 *
 * SPDX-License-Identifier: MIT
 */
#include <smooth_ui_toolkit.hpp>
#include <uitk/short_namespace.hpp>
#include <mooncake_log.h>
#include <mooncake.h>
#include <apps/apps.h>
#include <hal/hal.h>
#include <lv_demos.h>
#include <apps/common/audio/audio.h>
#include <apps/app_vibe_coding/watch_bridge_ble.h>
#include <apps/app_vibe_coding/watch_bridge_ble_telemetry.h>
#include <apps/app_vibe_coding/watch_bridge_receiver.h>

using namespace mooncake;
using namespace smooth_ui_toolkit;

extern "C" void app_main(void)
{
    // Setup logger
    mclog::set_level(mclog::level_info);
    mclog::set_time_format(mclog::time_format_unix_milliseconds);

    // HAL init
    GetHAL().init();
    vibecoding::logBleMemoryCheckpoint(vibecoding::BleMemoryCheckpoint::HalReady, false, false);
    auto& bridgeReceiver = vibecoding::GetWatchBridgeReceiver();
    bridgeReceiver.start();
    vibecoding::logBleMemoryCheckpoint(vibecoding::BleMemoryCheckpoint::ReceiverStarted, false,
                                      bridgeReceiver.wifiStarted());

    // Setup ui hal
    ui_hal::on_delay([](uint32_t ms) { GetHAL().delay(ms); });
    ui_hal::on_get_tick([]() { return GetHAL().millis(); });

    // Install apps
    GetMooncake().installApp(std::make_unique<AppLauncher>());
    GetMooncake().installApp(std::make_unique<AppAlarmClock>());
    GetMooncake().installApp(std::make_unique<AppWatchFace>());
    GetMooncake().installApp(std::make_unique<AppStopWatch>());
    GetMooncake().installApp(std::make_unique<AppBadge>());
    GetMooncake().installApp(std::make_unique<AppImu>());
    GetMooncake().installApp(std::make_unique<AppFft>());
    GetMooncake().installApp(std::make_unique<AppLuckyWheel>());
    GetMooncake().installApp(std::make_unique<AppSetup>());
    GetMooncake().installApp(std::make_unique<AppVibeCoding>());
    // GetMooncake().installApp(std::make_unique<AppTemplate>());

    // Let Mooncake create the native launcher and all application-owned state.
    GetMooncake().update();
    bridgeReceiver.setNativeAppsReady();
    vibecoding::logBleMemoryCheckpoint(vibecoding::BleMemoryCheckpoint::NativeAppsReady, true,
                                      bridgeReceiver.wifiStarted());
    // The receiver starts BLE only on request (BLE ONLY, or AUTO after Wi-Fi
    // fails), after Wi-Fi is torn down and only if the runtime memory gate
    // passes; a refusal leaves the watch on Wi-Fi. Never trade launcher
    // stability for transport.

    // Main loop
    while (1) {
        GetHAL().feedTheDog();
        GetMooncake().update();
    }
}
