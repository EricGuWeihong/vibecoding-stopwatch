/* SPDX-License-Identifier: MIT */
#pragma once

#include "watch_bridge_kdf.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace vibecoding {

// BLE link handshake, version 2. Mirrors bridge/src/transport/ble-session.ts.
//
// A GATT connection proves nothing: the desktop helper finds this device by its
// advertised name and anyone in range can connect to it. Before any record is
// exchanged the two ends run three messages over the fragment layer:
//
//   Watch  -> Bridge  watch-hello     nonceW(16) | ephemeral X25519 public(32)
//   Bridge -> Watch   bridge-hello    nonceB(16) | ephemeral X25519 public(32) | bridge tag(32)
//   Watch  -> Bridge  watch-finished  watch tag(32)
//
//   K_hs   = HKDF(authKey, "vibecoding/v2/ble-handshake")
//   th     = SHA-256(watch-hello || bridge-hello without its tag)
//   dh     = X25519(own ephemeral secret, peer ephemeral public)
//   key(L) = HKDF-SHA256(ikm = dh, salt = K_hs, info = L || th)
//
// Both tags and both record keys are key(L) for four labels. Only the paired
// peer can compute them (K_hs), nothing from an earlier handshake fits a later
// one (th covers both nonces and both ephemeral keys), and a recorded link
// stays unreadable if the pairing key leaks later (dh).
inline constexpr std::size_t kBleHandshakeHeaderBytes = 8;
inline constexpr std::size_t kBleWatchHelloBytes = 56;
inline constexpr std::size_t kBleBridgeHelloBytes = 88;
inline constexpr std::size_t kBleWatchFinishedBytes = 40;
// Nothing larger is reassembled before the link is authenticated.
inline constexpr std::size_t kBleHandshakeMaximumBytes = 128;

struct BleSessionKeys {
    WatchKey watch_to_bridge = {};
    WatchKey bridge_to_watch = {};
};

// esp_fill_random on the device; deterministic in the host fixture.
using BleRandomFill = void (*)(uint8_t* output, std::size_t length);

// X25519 (RFC 7748). With a null peer it writes the public key for `secret`;
// otherwise the shared secret. It fails for a peer key of low order and for an
// all-zero result: either would make the "shared" secret a value anyone can
// compute, whatever this device's own secret is. Exposed for the host fixture,
// which feeds it those points directly.
bool bleX25519(const std::array<uint8_t, 32>& secret, const uint8_t* peerPublicKey,
               BleRandomFill random, uint8_t* output);

class BleWatchHandshake {
public:
    BleWatchHandshake() = default;
    ~BleWatchHandshake();
    BleWatchHandshake(const BleWatchHandshake&) = delete;
    BleWatchHandshake& operator=(const BleWatchHandshake&) = delete;

    // Draws a nonce and an ephemeral key and writes the watch-hello.
    bool begin(const WatchKey& handshakeKey, BleRandomFill random, std::vector<uint8_t>& hello);
    // Verifies the Bridge's tag. Only then are the watch-finished message and
    // the record keys produced; on failure both outputs are left empty/zero.
    bool finish(const uint8_t* bridgeHello, std::size_t length,
                std::vector<uint8_t>& finished, BleSessionKeys& keys);

private:
    WatchKey _handshake_key = {};
    std::array<uint8_t, 32> _secret = {};
    std::array<uint8_t, kBleWatchHelloBytes> _hello = {};
    BleRandomFill _random = nullptr;
    bool _begun = false;
};

// "VibeCoding-" plus three bytes of HKDF(authKey, "vibecoding/v2/ble-adv-name")
// in upper-case hex. It replaces a name built from the Wi-Fi MAC: this one says
// nothing about the hardware and changes when the device is paired again.
inline constexpr const char* kBleUnpairedDeviceName = "VibeCoding";
bool bleAdvertisedName(const WatchKey& authKey, std::array<char, 20>& output);

}  // namespace vibecoding
