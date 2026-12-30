/* SPDX-License-Identifier: MIT */
#include "watch_bridge_ble_session.h"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <mbedtls/ecdh.h>
#include <mbedtls/ecp.h>
#include <mbedtls/md.h>

namespace vibecoding {
namespace {

constexpr uint8_t kMagic[] = {'V', 'C', 'H', '2'};
constexpr uint8_t kTypeWatchHello = 1;
constexpr uint8_t kTypeBridgeHello = 2;
constexpr uint8_t kTypeWatchFinished = 3;
constexpr std::size_t kNonceBytes = 16;
constexpr std::size_t kPublicKeyBytes = 32;
constexpr std::size_t kTagBytes = 32;
constexpr std::size_t kTranscriptBytes = 32;
constexpr char kLabelBridgeFinished[] = "vibecoding/v2/ble/bridge-finished";
constexpr char kLabelWatchFinished[] = "vibecoding/v2/ble/watch-finished";
constexpr char kLabelWatchToBridge[] = "vibecoding/v2/ble/watch-to-bridge";
constexpr char kLabelBridgeToWatch[] = "vibecoding/v2/ble/bridge-to-watch";

void writeHeader(uint8_t* output, uint8_t type)
{
    std::memset(output, 0, kBleHandshakeHeaderBytes);
    std::memcpy(output, kMagic, sizeof(kMagic));
    output[4] = type;
}

bool headerIs(const uint8_t* message, uint8_t type)
{
    return std::memcmp(message, kMagic, sizeof(kMagic)) == 0 && message[4] == type &&
           message[5] == 0 && message[6] == 0 && message[7] == 0;
}

int mbedtlsRandom(void* context, unsigned char* output, size_t length)
{
    (*static_cast<BleRandomFill*>(context))(output, length);
    return 0;
}

bool expand(const WatchKey& handshakeKey, const std::array<uint8_t, 32>& shared, const char* label,
            const std::array<uint8_t, kTranscriptBytes>& transcript, WatchKey& output)
{
    std::array<uint8_t, 48 + kTranscriptBytes> info = {};
    const std::size_t labelLength = std::strlen(label);
    if (labelLength > 48) return false;
    std::memcpy(info.data(), label, labelLength);
    std::memcpy(info.data() + labelLength, transcript.data(), transcript.size());
    return hkdfSha256(handshakeKey.data(), handshakeKey.size(), shared.data(), shared.size(),
                      info.data(), labelLength + transcript.size(), output);
}

}  // namespace

bool bleX25519(const std::array<uint8_t, 32>& secret, const uint8_t* peerPublicKey,
               BleRandomFill random, uint8_t* output)
{
    if (!random || !output) return false;
    std::array<uint8_t, 32> scalar = secret;
    scalar[0] &= 248;
    scalar[31] &= 127;
    scalar[31] |= 64;
    mbedtls_ecp_group group;
    mbedtls_mpi privateKey;
    mbedtls_mpi shared;
    mbedtls_ecp_point point;
    mbedtls_ecp_group_init(&group);
    mbedtls_mpi_init(&privateKey);
    mbedtls_mpi_init(&shared);
    mbedtls_ecp_point_init(&point);
    int result = mbedtls_ecp_group_load(&group, MBEDTLS_ECP_DP_CURVE25519);
    if (result == 0) result = mbedtls_mpi_read_binary_le(&privateKey, scalar.data(), scalar.size());
    if (result == 0 && peerPublicKey) {
        result = mbedtls_ecp_point_read_binary(&group, &point, peerPublicKey, kPublicKeyBytes);
        if (result == 0) {
            result = mbedtls_ecdh_compute_shared(&group, &shared, &point, &privateKey, mbedtlsRandom, &random);
        }
        if (result == 0) result = mbedtls_mpi_write_binary_le(&shared, output, kPublicKeyBytes);
        // mbedTLS already refuses the known low-order points. This does not
        // rely on that list: whatever the peer sent, an all-zero result is
        // never used as a secret.
        if (result == 0) {
            uint8_t accumulated = 0;
            for (std::size_t index = 0; index < kPublicKeyBytes; ++index) accumulated |= output[index];
            if (accumulated == 0) result = -1;
        }
        if (result != 0) std::memset(output, 0, kPublicKeyBytes);
    } else if (result == 0) {
        result = mbedtls_ecp_mul(&group, &point, &privateKey, &group.G, mbedtlsRandom, &random);
        std::size_t written = 0;
        if (result == 0) {
            result = mbedtls_ecp_point_write_binary(&group, &point, MBEDTLS_ECP_PF_UNCOMPRESSED,
                                                    &written, output, kPublicKeyBytes);
        }
        if (result == 0 && written != kPublicKeyBytes) result = -1;
    }
    mbedtls_ecp_point_free(&point);
    mbedtls_mpi_free(&shared);
    mbedtls_mpi_free(&privateKey);
    mbedtls_ecp_group_free(&group);
    scalar.fill(0);
    return result == 0;
}

BleWatchHandshake::~BleWatchHandshake()
{
    _handshake_key.fill(0);
    _secret.fill(0);
}

bool BleWatchHandshake::begin(const WatchKey& handshakeKey, BleRandomFill random, std::vector<uint8_t>& hello)
{
    hello.clear();
    _begun = false;
    if (!random) return false;
    _handshake_key = handshakeKey;
    _random = random;
    writeHeader(_hello.data(), kTypeWatchHello);
    random(_hello.data() + kBleHandshakeHeaderBytes, kNonceBytes);
    random(_secret.data(), _secret.size());
    if (!bleX25519(_secret, nullptr, random, _hello.data() + kBleHandshakeHeaderBytes + kNonceBytes)) return false;
    hello.assign(_hello.begin(), _hello.end());
    _begun = true;
    return true;
}

bool BleWatchHandshake::finish(const uint8_t* bridgeHello, std::size_t length,
                               std::vector<uint8_t>& finished, BleSessionKeys& keys)
{
    finished.clear();
    keys = {};
    if (!_begun || !bridgeHello || length != kBleBridgeHelloBytes || !headerIs(bridgeHello, kTypeBridgeHello)) {
        return false;
    }
    // One answer per hello: a second bridge-hello cannot be tried against the same secret.
    _begun = false;
    std::array<uint8_t, 32> shared = {};
    std::array<uint8_t, kTranscriptBytes> transcript = {};
    std::array<uint8_t, 2 * kBleWatchHelloBytes> transcriptInput = {};
    std::memcpy(transcriptInput.data(), _hello.data(), kBleWatchHelloBytes);
    std::memcpy(transcriptInput.data() + kBleWatchHelloBytes, bridgeHello, kBleWatchHelloBytes);
    const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    WatchKey bridgeTag = {};
    WatchKey watchTag = {};
    BleSessionKeys derived;
    const bool ok =
        bleX25519(_secret, bridgeHello + kBleHandshakeHeaderBytes + kNonceBytes, _random, shared.data()) &&
        sha256 && mbedtls_md(sha256, transcriptInput.data(), transcriptInput.size(), transcript.data()) == 0 &&
        expand(_handshake_key, shared, kLabelBridgeFinished, transcript, bridgeTag) &&
        constantTimeEqual(bridgeTag.data(), bridgeHello + kBleWatchHelloBytes, kTagBytes) &&
        expand(_handshake_key, shared, kLabelWatchFinished, transcript, watchTag) &&
        expand(_handshake_key, shared, kLabelWatchToBridge, transcript, derived.watch_to_bridge) &&
        expand(_handshake_key, shared, kLabelBridgeToWatch, transcript, derived.bridge_to_watch);
    shared.fill(0);
    _secret.fill(0);
    if (ok) {
        finished.assign(kBleWatchFinishedBytes, 0);
        writeHeader(finished.data(), kTypeWatchFinished);
        std::memcpy(finished.data() + kBleHandshakeHeaderBytes, watchTag.data(), kTagBytes);
        keys = derived;
    }
    derived.watch_to_bridge.fill(0);
    derived.bridge_to_watch.fill(0);
    return ok;
}

bool bleAdvertisedName(const WatchKey& authKey, std::array<char, 20>& output)
{
    WatchKey derived = {};
    if (!deriveWatchKey(authKey, kKeyLabelBleAdvertisedName, derived)) {
        std::snprintf(output.data(), output.size(), "%s", kBleUnpairedDeviceName);
        return false;
    }
    std::snprintf(output.data(), output.size(), "VibeCoding-%02X%02X%02X", derived[0], derived[1], derived[2]);
    derived.fill(0);
    return true;
}

}  // namespace vibecoding
