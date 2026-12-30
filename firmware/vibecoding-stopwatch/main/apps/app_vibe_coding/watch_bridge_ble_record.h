/* SPDX-License-Identifier: MIT */
#pragma once

#include "watch_bridge_kdf.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <vector>

namespace vibecoding {

// BLE record layer, version 2. Mirrors bridge/src/transport/ble-secure-record.ts.
//
// AES-256-GCM under a key that exists for one authenticated link and one
// direction (watch_bridge_ble_session.h). The GCM nonce is a per-direction
// counter that the receiver requires to increase, so a captured record opens at
// most once on its own link and never on another.
//
//   0  "VCB2"   4  version (2)   5  direction   6  reserved (0, 0)
//   8  nonce: four zero bytes, then the counter as uint64 big-endian
//   20 plaintext length, uint32 big-endian
//   24 ciphertext, then the 16-byte tag. The 24-byte header is the AAD.
enum class BleRecordDirection : uint8_t { WatchToBridge = 1, BridgeToWatch = 2 };
enum class BleRecordStatus : uint8_t { Ok, InvalidArgument, TooLarge, AuthenticationFailed, ReplayRejected };

// `counter` must be greater than every counter already used with `key`.
BleRecordStatus encodeBleSecureRecord(const uint8_t* plaintext, std::size_t plaintextLength,
                                      const WatchKey& key, BleRecordDirection direction,
                                      uint64_t counter, std::vector<uint8_t>& output);
// Accepts only a counter above `lastCounter` and reports it in `counter` for
// the caller to remember once the record has verified.
BleRecordStatus decodeBleSecureRecord(const uint8_t* record, std::size_t recordLength,
                                      const WatchKey& key, BleRecordDirection expectedDirection,
                                      uint64_t lastCounter, uint64_t& counter,
                                      std::vector<uint8_t>& output);

}  // namespace vibecoding
