/* SPDX-License-Identifier: MIT */
#include "watch_bridge_transport_lifecycle.h"

namespace vibecoding {
namespace {

LocalTransportTransition next(LocalTransportState state, LocalTransportAction action)
{
    return {.state = state, .action = action, .accepted = true};
}

}  // namespace

LocalTransportTransition advanceLocalTransport(LocalTransportState state,
                                                LocalTransportEvent event,
                                                bool mutationInFlight)
{
    if (mutationInFlight && (event == LocalTransportEvent::RequestBleFallback ||
                             event == LocalTransportEvent::RequestWifi)) {
        return {.state = state, .action = LocalTransportAction::RejectWhileMutationInFlight,
                .accepted = false};
    }
    switch (state) {
        case LocalTransportState::WifiActive:
            if (event == LocalTransportEvent::RequestBleFallback) {
                return next(LocalTransportState::QuiescingWifi, LocalTransportAction::QuiesceOutbound);
            }
            break;
        case LocalTransportState::QuiescingWifi:
            if (event == LocalTransportEvent::OutboundDrained) {
                return next(LocalTransportState::DeinitializingWifi,
                            LocalTransportAction::StopAndDeinitializeWifi);
            }
            break;
        case LocalTransportState::DeinitializingWifi:
            if (event == LocalTransportEvent::WifiDriverDeinitialized) {
                return next(LocalTransportState::EvaluatingBleMemory,
                            LocalTransportAction::SampleBleMemory);
            }
            break;
        case LocalTransportState::EvaluatingBleMemory:
            if (event == LocalTransportEvent::BleMemoryAccepted) {
                return next(LocalTransportState::StartingBle, LocalTransportAction::StartBle);
            }
            if (event == LocalTransportEvent::BleMemoryRejected) {
                return next(LocalTransportState::StartingWifi, LocalTransportAction::StartWifi);
            }
            break;
        case LocalTransportState::StartingBle:
            if (event == LocalTransportEvent::BleStarted) {
                return next(LocalTransportState::BleActive,
                            LocalTransportAction::PublishBleAndAdvanceLease);
            }
            if (event == LocalTransportEvent::BleStartFailed) {
                return next(LocalTransportState::StartingWifi, LocalTransportAction::StartWifi);
            }
            break;
        case LocalTransportState::BleActive:
            if (event == LocalTransportEvent::RequestWifi) {
                return next(LocalTransportState::QuiescingBle, LocalTransportAction::QuiesceOutbound);
            }
            break;
        case LocalTransportState::QuiescingBle:
            if (event == LocalTransportEvent::OutboundDrained) {
                return next(LocalTransportState::StoppingBle, LocalTransportAction::StopBle);
            }
            break;
        case LocalTransportState::StoppingBle:
            if (event == LocalTransportEvent::BleStopped) {
                return next(LocalTransportState::StartingWifi, LocalTransportAction::StartWifi);
            }
            if (event == LocalTransportEvent::BleStopFailed) {
                return next(LocalTransportState::Faulted, LocalTransportAction::EnterFault);
            }
            break;
        case LocalTransportState::StartingWifi:
            if (event == LocalTransportEvent::WifiStarted) {
                return next(LocalTransportState::WifiActive,
                            LocalTransportAction::PublishWifiAndAdvanceLease);
            }
            if (event == LocalTransportEvent::WifiStartFailed) {
                return next(LocalTransportState::Faulted, LocalTransportAction::EnterFault);
            }
            break;
        case LocalTransportState::Faulted:
            break;
    }
    return {.state = state, .action = LocalTransportAction::None, .accepted = false};
}

}  // namespace vibecoding
