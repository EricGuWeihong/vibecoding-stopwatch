/*
 * Host-side interoperability test for the BLE record layer (version 2).
 * SPDX-License-Identifier: MIT
 *
 * The vectors are the ones asserted by bridge/test/ble-secure-record.test.ts.
 */
#include "apps/app_vibe_coding/watch_bridge_ble_record.h"
#include <cassert>
#include <string>

namespace {

std::vector<uint8_t> fromHex(const std::string& hex)
{
    std::vector<uint8_t> bytes;
    for (std::size_t index = 0; index + 1 < hex.size(); index += 2) {
        bytes.push_back(static_cast<uint8_t>(std::stoul(hex.substr(index, 2), nullptr, 16)));
    }
    return bytes;
}

vibecoding::WatchKey keyFromHex(const std::string& hex)
{
    vibecoding::WatchKey key = {};
    const std::vector<uint8_t> bytes = fromHex(hex);
    assert(bytes.size() == key.size());
    for (std::size_t index = 0; index < key.size(); ++index) key[index] = bytes[index];
    return key;
}

}  // namespace

int main()
{
    using namespace vibecoding;
    // The two record keys of the handshake vector in watch_bridge_session_crypto_test.cpp.
    const WatchKey watchToBridge = keyFromHex("c2f384fc4928c808da64e02a6293b55a9d75598c184f503d77b02ce055dcf1ca");
    const WatchKey bridgeToWatch = keyFromHex("f96a64f2d848ff68909ba79be6395d4e8f15119cc77ef9c897c6c0455bda0480");
    const std::string plain = "authenticated snapshot";
    const auto* plainBytes = reinterpret_cast<const uint8_t*>(plain.data());

    // What the Watch sends must be byte-identical to what the Bridge would send.
    std::vector<uint8_t> record;
    assert(encodeBleSecureRecord(plainBytes, plain.size(), watchToBridge,
                                 BleRecordDirection::WatchToBridge, 1, record) == BleRecordStatus::Ok);
    assert(record == fromHex(
        "564342320201000000000000000000000000000100000016"
        "c18fb54ca021d088df64efddd70d1cab6d1934c4ac02"
        "cf46a58cb11bb6e89f97837daf7ae4f4"));

    // What the Bridge sends (counter 7, the other direction's key) must open here.
    const std::vector<uint8_t> fromBridge = fromHex(
        "564342320202000000000000000000000000000700000016"
        "beae0a3390868f2bbb5125a93b3859ca7927314a039b"
        "ec6d907b4a29a2bf69eff4bc58306566");
    std::vector<uint8_t> decoded;
    uint64_t counter = 0;
    assert(decodeBleSecureRecord(fromBridge.data(), fromBridge.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 6, counter, decoded) == BleRecordStatus::Ok);
    assert(counter == 7);
    assert(std::string(decoded.begin(), decoded.end()) == plain);

    // Accepted once: the same record again, or any counter at or below the last
    // accepted one, is a replay.
    assert(decodeBleSecureRecord(fromBridge.data(), fromBridge.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 7, counter, decoded) ==
           BleRecordStatus::ReplayRejected);
    assert(decoded.empty() && counter == 0);
    assert(decodeBleSecureRecord(fromBridge.data(), fromBridge.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 900, counter, decoded) ==
           BleRecordStatus::ReplayRejected);

    // Wrong direction, the other direction's key, and tampering.
    assert(decodeBleSecureRecord(fromBridge.data(), fromBridge.size(), bridgeToWatch,
                                 BleRecordDirection::WatchToBridge, 0, counter, decoded) ==
           BleRecordStatus::InvalidArgument);
    assert(decodeBleSecureRecord(fromBridge.data(), fromBridge.size(), watchToBridge,
                                 BleRecordDirection::BridgeToWatch, 0, counter, decoded) ==
           BleRecordStatus::AuthenticationFailed);
    std::vector<uint8_t> tampered = fromBridge;
    tampered[30] ^= 1;
    assert(decodeBleSecureRecord(tampered.data(), tampered.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 0, counter, decoded) ==
           BleRecordStatus::AuthenticationFailed);
    // The counter is authenticated: renumbering a record to look newer fails.
    std::vector<uint8_t> renumbered = fromBridge;
    renumbered[19] = 9;
    assert(decodeBleSecureRecord(renumbered.data(), renumbered.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 7, counter, decoded) ==
           BleRecordStatus::AuthenticationFailed);
    // A version 1 record (static key, random nonce) is not a record any more.
    std::vector<uint8_t> legacy = fromBridge;
    legacy[3] = '1';
    legacy[4] = 1;
    assert(decodeBleSecureRecord(legacy.data(), legacy.size(), bridgeToWatch,
                                 BleRecordDirection::BridgeToWatch, 0, counter, decoded) ==
           BleRecordStatus::InvalidArgument);

    // Counter zero and an all-zero key are never used to seal.
    assert(encodeBleSecureRecord(plainBytes, plain.size(), watchToBridge,
                                 BleRecordDirection::WatchToBridge, 0, record) == BleRecordStatus::InvalidArgument);
    assert(encodeBleSecureRecord(plainBytes, plain.size(), WatchKey{},
                                 BleRecordDirection::WatchToBridge, 1, record) == BleRecordStatus::InvalidArgument);

    // Round trip with a large counter.
    assert(encodeBleSecureRecord(plainBytes, plain.size(), watchToBridge, BleRecordDirection::WatchToBridge,
                                 0x0000000100000002ULL, record) == BleRecordStatus::Ok);
    assert(decodeBleSecureRecord(record.data(), record.size(), watchToBridge, BleRecordDirection::WatchToBridge,
                                 0x0000000100000001ULL, counter, decoded) == BleRecordStatus::Ok);
    assert(counter == 0x0000000100000002ULL);
    return 0;
}
