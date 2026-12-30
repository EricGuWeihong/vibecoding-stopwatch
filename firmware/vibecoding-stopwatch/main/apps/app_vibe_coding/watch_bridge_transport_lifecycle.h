/* SPDX-License-Identifier: MIT */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class LocalTransportState : uint8_t {
    WifiActive,
    QuiescingWifi,
    DeinitializingWifi,
    EvaluatingBleMemory,
    StartingBle,
    BleActive,
    QuiescingBle,
    StoppingBle,
    StartingWifi,
    Faulted,
};

enum class LocalTransportEvent : uint8_t {
    RequestBleFallback,
    OutboundDrained,
    WifiDriverDeinitialized,
    BleMemoryAccepted,
    BleMemoryRejected,
    BleStarted,
    BleStartFailed,
    RequestWifi,
    BleStopped,
    BleStopFailed,
    WifiStarted,
    WifiStartFailed,
};

enum class LocalTransportAction : uint8_t {
    None,
    RejectWhileMutationInFlight,
    QuiesceOutbound,
    StopAndDeinitializeWifi,
    SampleBleMemory,
    StartBle,
    StopBle,
    StartWifi,
    PublishBleAndAdvanceLease,
    PublishWifiAndAdvanceLease,
    EnterFault,
};

struct LocalTransportTransition {
    LocalTransportState state = LocalTransportState::WifiActive;
    LocalTransportAction action = LocalTransportAction::None;
    bool accepted = false;
};

// Pure lifecycle policy. Production adapters execute returned actions and feed
// back only verified completion events. A mutating command awaiting an ACK
// blocks switching so a transport change cannot duplicate an approval/input.
LocalTransportTransition advanceLocalTransport(LocalTransportState state,
                                                LocalTransportEvent event,
                                                bool mutationInFlight);

}  // namespace vibecoding
