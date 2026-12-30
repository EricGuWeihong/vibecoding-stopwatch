/* SPDX-License-Identifier: MIT */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace vibecoding {

using WatchKey = std::array<uint8_t, 32>;

// One label per use of the 32-byte pairing key. The pairing key itself never
// authenticates or encrypts anything: each use takes its own HKDF-SHA256
// output, so the same bytes are never both an HMAC key and an AES key. The
// labels are wire contract, mirrored in bridge/src/protocol/key-derivation.ts.
inline constexpr const char* kKeyLabelEnvelopeMac = "vibecoding/v2/envelope-mac";
inline constexpr const char* kKeyLabelBleHandshake = "vibecoding/v2/ble-handshake";
inline constexpr const char* kKeyLabelBleAdvertisedName = "vibecoding/v2/ble-adv-name";
inline constexpr const char* kKeyLabelMaintenanceAead = "vibecoding/v2/maintenance-aead";

// HKDF-SHA256 (RFC 5869), one 32-byte output block. A null salt is the RFC's
// default salt of 32 zero bytes.
bool hkdfSha256(const uint8_t* salt, std::size_t saltLength,
                const uint8_t* inputKey, std::size_t inputKeyLength,
                const uint8_t* info, std::size_t infoLength, WatchKey& output);

// HKDF-SHA256(inputKey = authKey, salt = none, info = label).
bool deriveWatchKey(const WatchKey& authKey, const char* label, WatchKey& output);

bool constantTimeEqual(const uint8_t* left, const uint8_t* right, std::size_t length);

}  // namespace vibecoding
