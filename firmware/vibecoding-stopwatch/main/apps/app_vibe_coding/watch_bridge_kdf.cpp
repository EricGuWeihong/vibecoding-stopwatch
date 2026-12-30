/* SPDX-License-Identifier: MIT */
#include "watch_bridge_kdf.h"

#include <algorithm>
#include <cstring>
#include <mbedtls/md.h>

namespace vibecoding {

bool hkdfSha256(const uint8_t* salt, std::size_t saltLength,
                const uint8_t* inputKey, std::size_t inputKeyLength,
                const uint8_t* info, std::size_t infoLength, WatchKey& output)
{
    const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!sha256 || !inputKey || inputKeyLength == 0 || (!info && infoLength != 0)) return false;
    const WatchKey zeroSalt = {};
    if (!salt || saltLength == 0) {
        salt = zeroSalt.data();
        saltLength = zeroSalt.size();
    }
    // Extract.
    WatchKey pseudoRandomKey = {};
    if (mbedtls_md_hmac(sha256, salt, saltLength, inputKey, inputKeyLength, pseudoRandomKey.data()) != 0) {
        return false;
    }
    // Expand, first block only: T(1) = HMAC(PRK, info || 0x01).
    mbedtls_md_context_t context;
    mbedtls_md_init(&context);
    const uint8_t blockIndex = 1;
    int result = mbedtls_md_setup(&context, sha256, 1);
    if (result == 0) result = mbedtls_md_hmac_starts(&context, pseudoRandomKey.data(), pseudoRandomKey.size());
    if (result == 0 && infoLength != 0) result = mbedtls_md_hmac_update(&context, info, infoLength);
    if (result == 0) result = mbedtls_md_hmac_update(&context, &blockIndex, 1);
    if (result == 0) result = mbedtls_md_hmac_finish(&context, output.data());
    mbedtls_md_free(&context);
    pseudoRandomKey.fill(0);
    if (result != 0) output.fill(0);
    return result == 0;
}

bool deriveWatchKey(const WatchKey& authKey, const char* label, WatchKey& output)
{
    if (!label || std::none_of(authKey.begin(), authKey.end(), [](uint8_t byte) { return byte != 0; })) {
        output.fill(0);
        return false;
    }
    return hkdfSha256(nullptr, 0, authKey.data(), authKey.size(),
                      reinterpret_cast<const uint8_t*>(label), std::strlen(label), output);
}

bool constantTimeEqual(const uint8_t* left, const uint8_t* right, std::size_t length)
{
    if (!left || !right) return false;
    uint8_t difference = 0;
    for (std::size_t index = 0; index < length; ++index) difference |= left[index] ^ right[index];
    return difference == 0;
}

}  // namespace vibecoding
