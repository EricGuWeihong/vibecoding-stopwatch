/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <atomic>
#include <array>
#include <cstdint>
#include <mutex>
#include <protocomm.h>
#include <string>

namespace vibecoding {

enum class PairingState : uint8_t {
    Idle,
    Starting,
    WaitingForHost,
    Secured,
    Saving,
    Complete,
    TimedOut,
    Cancelled,
    Failed,
};

struct PairingStatus {
    PairingState state = PairingState::Idle;
    std::string username;
    std::string short_code;
    std::string detail;
    uint32_t seconds_remaining = 0;
    bool maintenance = false;
};

class WatchBridgePairingService {
public:
    bool start();
    bool startWifiMaintenance();
    void cancel();
    PairingStatus status() const;
    bool active() const;

private:
    static void taskEntry(void* context);
    static int addEndpoint(const char*, protocomm_req_handler_t, void*);
    static int removeEndpoint(const char*);
    static int configEndpoint(uint32_t sessionId, const uint8_t* input, ssize_t inputLength,
                              uint8_t** output, ssize_t* outputLength, void* context);
    static int maintenanceWifiEndpoint(uint32_t sessionId, const uint8_t* input,
                                       ssize_t inputLength, uint8_t** output,
                                       ssize_t* outputLength, void* context);
    void run();
    void setState(PairingState state, const char* detail);
    bool generateCredentials();

    mutable std::mutex _mutex;
    std::atomic<PairingState> _state = PairingState::Idle;
    std::atomic<bool> _cancel_requested = false;
    bool _maintenance = false;
    std::array<uint8_t, 16> _maintenance_challenge = {};
    std::string _username;
    std::string _short_code;
    std::string _detail;
    uint64_t _deadline_us = 0;
};

WatchBridgePairingService& GetWatchBridgePairingService();
const char* pairingStateText(PairingState state);

}  // namespace vibecoding
