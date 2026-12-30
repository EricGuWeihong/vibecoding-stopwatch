/* SPDX-License-Identifier: MIT */
#include "watch_bridge_ble_record.h"

#include <algorithm>
#include <cstring>
#include <mbedtls/gcm.h>

namespace vibecoding {
namespace {
constexpr uint8_t kMagic[] = {'V', 'C', 'B', '2'};
constexpr uint8_t kVersion = 2;
constexpr std::size_t kHeaderBytes = 24;
constexpr std::size_t kNonceOffset = 8;
constexpr std::size_t kNonceBytes = 12;
constexpr std::size_t kCounterOffset = 12;
constexpr std::size_t kTagBytes = 16;
constexpr std::size_t kMaximumPlaintextBytes = 64 * 1024;

bool keyValid(const WatchKey& key) {
    return std::any_of(key.begin(), key.end(), [](uint8_t byte) { return byte != 0; });
}
void put32(uint8_t* out, uint32_t value) {
    out[0] = static_cast<uint8_t>(value >> 24); out[1] = static_cast<uint8_t>(value >> 16);
    out[2] = static_cast<uint8_t>(value >> 8); out[3] = static_cast<uint8_t>(value);
}
uint32_t get32(const uint8_t* in) {
    return uint32_t(in[0]) << 24 | uint32_t(in[1]) << 16 | uint32_t(in[2]) << 8 | in[3];
}
}

BleRecordStatus encodeBleSecureRecord(const uint8_t* plaintext, std::size_t plaintextLength,
                                      const WatchKey& key, BleRecordDirection direction,
                                      uint64_t counter, std::vector<uint8_t>& output)
{
    output.clear();
    if (!plaintext || plaintextLength == 0 || plaintextLength > kMaximumPlaintextBytes ||
        !keyValid(key) || counter == 0 || (direction != BleRecordDirection::WatchToBridge &&
                                          direction != BleRecordDirection::BridgeToWatch)) {
        return BleRecordStatus::InvalidArgument;
    }
    output.assign(kHeaderBytes + plaintextLength + kTagBytes, 0);
    std::copy(std::begin(kMagic), std::end(kMagic), output.begin());
    output[4] = kVersion; output[5] = static_cast<uint8_t>(direction);
    put32(output.data() + kCounterOffset, static_cast<uint32_t>(counter >> 32));
    put32(output.data() + kCounterOffset + 4, static_cast<uint32_t>(counter));
    put32(output.data() + 20, static_cast<uint32_t>(plaintextLength));
    mbedtls_gcm_context gcm;
    mbedtls_gcm_init(&gcm);
    int result = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key.data(), 256);
    if (result == 0) {
        result = mbedtls_gcm_crypt_and_tag(&gcm, MBEDTLS_GCM_ENCRYPT, plaintextLength,
            output.data() + kNonceOffset, kNonceBytes, output.data(), kHeaderBytes, plaintext,
            output.data() + kHeaderBytes, kTagBytes, output.data() + kHeaderBytes + plaintextLength);
    }
    mbedtls_gcm_free(&gcm);
    if (result != 0) { output.clear(); return BleRecordStatus::AuthenticationFailed; }
    return BleRecordStatus::Ok;
}

BleRecordStatus decodeBleSecureRecord(const uint8_t* record, std::size_t recordLength,
                                      const WatchKey& key, BleRecordDirection expectedDirection,
                                      uint64_t lastCounter, uint64_t& counter,
                                      std::vector<uint8_t>& output)
{
    output.clear();
    counter = 0;
    if (!record || recordLength < kHeaderBytes + kTagBytes || !keyValid(key) ||
        std::memcmp(record, kMagic, sizeof(kMagic)) != 0 || record[4] != kVersion ||
        record[5] != static_cast<uint8_t>(expectedDirection) || record[6] != 0 || record[7] != 0 ||
        get32(record + kNonceOffset) != 0) {
        return BleRecordStatus::InvalidArgument;
    }
    const uint32_t plaintextLength = get32(record + 20);
    if (plaintextLength == 0 || plaintextLength > kMaximumPlaintextBytes ||
        recordLength != kHeaderBytes + plaintextLength + kTagBytes) return BleRecordStatus::TooLarge;
    const uint64_t received = (static_cast<uint64_t>(get32(record + kCounterOffset)) << 32) |
                              get32(record + kCounterOffset + 4);
    if (received <= lastCounter) return BleRecordStatus::ReplayRejected;
    output.assign(plaintextLength, 0);
    mbedtls_gcm_context gcm;
    mbedtls_gcm_init(&gcm);
    int result = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key.data(), 256);
    if (result == 0) {
        result = mbedtls_gcm_auth_decrypt(&gcm, plaintextLength, record + kNonceOffset, kNonceBytes,
            record, kHeaderBytes, record + kHeaderBytes + plaintextLength, kTagBytes,
            record + kHeaderBytes, output.data());
    }
    mbedtls_gcm_free(&gcm);
    if (result != 0) { output.clear(); return BleRecordStatus::AuthenticationFailed; }
    counter = received;
    return BleRecordStatus::Ok;
}

}  // namespace vibecoding
