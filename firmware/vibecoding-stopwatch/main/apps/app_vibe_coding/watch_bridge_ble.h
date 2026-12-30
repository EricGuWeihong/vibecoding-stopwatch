/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <vector>
#include "watch_bridge_fragment.h"
#include "watch_bridge_ble_record.h"
#include "watch_bridge_ble_session.h"

#if CONFIG_BT_NIMBLE_ENABLED
#include <host/ble_gap.h>
#include <host/ble_gatt.h>
#endif

namespace vibecoding {

enum class BleStopState : uint8_t { Idle, InProgress, Complete, Failed };

class WatchBridgeBleTransport {
public:
    static WatchBridgeBleTransport& instance();

    // Derives the link-handshake key and the advertised name from the active
    // pairing key. Call before start() and whenever the active host profile
    // changes; a change while running re-advertises under the new name and
    // drops the current link, which belonged to the previous pairing.
    void configure(const std::array<uint8_t, 32>& authKey);
    bool start();
    // nimble_port_stop() waits indefinitely inside ESP-IDF. Execute it only in
    // a dedicated task so a wedged controller can never block the Receiver/UI.
    bool requestStop();
    // Drop a nominally connected but non-responsive GATT link so the desktop
    // Helper performs fresh discovery instead of reusing a dead connection.
    bool requestReconnect();
    BleStopState stopState() const;
    bool connected() const;
    // True once the connected peer has proved it holds the pairing key.
    bool linkAuthenticated() const;
    // A connection that has not authenticated within the deadline is dropped,
    // so a stranger cannot hold the single connection slot. Polled by the
    // Receiver task, which is the only caller of exchange().
    void enforceAuthenticationDeadline();
    // A logical request originates on the Watch and is notified to the Bridge.
    // The Bridge writes the matching logical response back to the Watch.
    bool sendRequest(const uint8_t* bytes, std::size_t length);
    bool takeResponse(std::vector<uint8_t>& output);
    /** True once per doorbell the Bridge rang since the last call or clear. */
    bool takeDoorbell() { return _doorbell.exchange(false); }
    /** A snapshot request is about to go out: earlier doorbells are answered by it. */
    void clearDoorbell() { _doorbell.store(false); }
    // Runs the link handshake first if this connection has not authenticated
    // yet. No request leaves the device, and no response is accepted, outside
    // a record sealed under the keys that handshake produced.
    bool exchange(const uint8_t* request, std::size_t requestLength,
                  std::vector<uint8_t>& response, uint32_t timeoutMs);

#if CONFIG_BT_NIMBLE_ENABLED
    // NimBLE requires C-compatible function pointers for the GATT table.
    static int requestAccess(uint16_t connectionHandle, uint16_t attributeHandle,
                             ble_gatt_access_ctxt* context, void* arg);
    static int responseAccess(uint16_t connectionHandle, uint16_t attributeHandle,
                              ble_gatt_access_ctxt* context, void* arg);
#endif

private:
    WatchBridgeBleTransport() = default;
    WatchBridgeBleTransport(const WatchBridgeBleTransport&) = delete;
    WatchBridgeBleTransport& operator=(const WatchBridgeBleTransport&) = delete;

    static void hostTask(void* context);
    static void stopTask(void* context);
    static void onSync();
    static void onReset(int reason);
#if CONFIG_BT_NIMBLE_ENABLED
    static int gapEvent(ble_gap_event* event, void* arg);
#endif
    static void advertise();
    bool authenticateLink(uint32_t generation);
    bool sendMessage(const std::vector<uint8_t>& message, uint32_t startTicks, uint32_t timeoutMs);
    bool awaitMessage(std::vector<uint8_t>& message, uint32_t startTicks, uint32_t timeoutMs);
    void beginUnauthenticatedLink();

    std::atomic<bool> _started{false};
    std::atomic<bool> _connected{false};
    std::atomic<bool> _subscribed{false};
    std::atomic<bool> _host_stopped{true};
    std::atomic<bool> _notify_pending{false};
    std::atomic<int> _notify_status{0};
    std::atomic<BleStopState> _stop_state{BleStopState::Idle};
    uint16_t _connection_handle = 0xffff;
    uint16_t _request_handle = 0;
    uint16_t _att_mtu = 23;
    std::mutex _response_mutex;
    std::vector<uint8_t> _response;
    bool _response_ready = false;
    BleFragmentReassembler _response_reassembler;
    std::mutex _identity_mutex;
    WatchKey _handshake_key = {};
    bool _identity_configured = false;
    std::array<char, 20> _device_name = {'V', 'i', 'b', 'e', 'C', 'o', 'd', 'i', 'n', 'g', '\0'};
    // Bumped on every connect and disconnect. The record keys belong to the
    // generation they were agreed in and are dead as soon as it changes.
    std::atomic<uint32_t> _link_generation{1};
    std::atomic<uint32_t> _session_generation{0};
    std::atomic<uint32_t> _connected_at_ticks{0};
    // Owned by the Receiver task, the only caller of exchange().
    BleSessionKeys _session_keys;
    uint64_t _send_counter = 0;
    uint64_t _receive_counter = 0;
    // Count of accepted response fragments, so an exchange can tell a slow
    // transfer that is still moving from a response that never comes.
    std::atomic<uint32_t> _response_progress{0};
    std::atomic<bool> _doorbell{false};
};

}  // namespace vibecoding
