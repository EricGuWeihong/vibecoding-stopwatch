/* SPDX-License-Identifier: MIT */
#include "apps/app_vibe_coding/watch_bridge_transport_lifecycle.h"

#include <cassert>

int main()
{
    using namespace vibecoding;
    auto state = LocalTransportState::WifiActive;
    auto transition = advanceLocalTransport(state, LocalTransportEvent::RequestBleFallback, true);
    assert(!transition.accepted);
    assert(transition.state == LocalTransportState::WifiActive);
    assert(transition.action == LocalTransportAction::RejectWhileMutationInFlight);

    transition = advanceLocalTransport(state, LocalTransportEvent::RequestBleFallback, false);
    assert(transition.accepted && transition.state == LocalTransportState::QuiescingWifi);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::OutboundDrained, false);
    assert(transition.state == LocalTransportState::DeinitializingWifi);
    assert(transition.action == LocalTransportAction::StopAndDeinitializeWifi);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::WifiDriverDeinitialized, false);
    assert(transition.state == LocalTransportState::EvaluatingBleMemory);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::BleMemoryAccepted, false);
    assert(transition.state == LocalTransportState::StartingBle);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::BleStarted, false);
    assert(transition.state == LocalTransportState::BleActive);
    assert(transition.action == LocalTransportAction::PublishBleAndAdvanceLease);

    transition = advanceLocalTransport(transition.state, LocalTransportEvent::RequestWifi, false);
    assert(transition.state == LocalTransportState::QuiescingBle);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::OutboundDrained, false);
    assert(transition.state == LocalTransportState::StoppingBle);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::BleStopped, false);
    assert(transition.state == LocalTransportState::StartingWifi);
    transition = advanceLocalTransport(transition.state, LocalTransportEvent::WifiStarted, false);
    assert(transition.state == LocalTransportState::WifiActive);
    assert(transition.action == LocalTransportAction::PublishWifiAndAdvanceLease);

    transition = advanceLocalTransport(LocalTransportState::EvaluatingBleMemory,
                                       LocalTransportEvent::BleMemoryRejected, false);
    assert(transition.state == LocalTransportState::StartingWifi);
    transition = advanceLocalTransport(LocalTransportState::StartingBle,
                                       LocalTransportEvent::BleStartFailed, false);
    assert(transition.state == LocalTransportState::StartingWifi);
    transition = advanceLocalTransport(LocalTransportState::StartingWifi,
                                       LocalTransportEvent::WifiStartFailed, false);
    assert(transition.state == LocalTransportState::Faulted);
    transition = advanceLocalTransport(LocalTransportState::StoppingBle,
                                       LocalTransportEvent::BleStopFailed, false);
    assert(transition.state == LocalTransportState::Faulted);

    transition = advanceLocalTransport(LocalTransportState::WifiActive,
                                       LocalTransportEvent::BleStarted, false);
    assert(!transition.accepted && transition.state == LocalTransportState::WifiActive);
    return 0;
}
