/*
 * Host-side contract test for the mbedTLS base64 buffer sizing rule.
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_base64.h"

#include <cassert>
#include <cstddef>

namespace {

// Reproduces the exact acceptance rule from mbedtls/library/base64.c:
//   n = slen / 3 + (slen % 3 != 0); n *= 4;
//   if (dlen < n + 1) return MBEDTLS_ERR_BASE64_BUFFER_TOO_SMALL;
bool mbedtlsWouldAccept(std::size_t sourceLength, std::size_t destinationCapacity)
{
    if (sourceLength == 0) return true;
    const std::size_t n = (sourceLength / 3 + (sourceLength % 3 != 0)) * 4;
    return destinationCapacity >= n + 1;
}

}  // namespace

int main()
{
    using namespace vibecoding;

    // The 8 KiB voice chunk is the size that actually shipped broken: its
    // encoded length is exactly 10924, so a 10924-byte buffer is rejected.
    constexpr std::size_t voiceChunkBytes = 8 * 1024;
    static_assert(base64EncodedLength(voiceChunkBytes) == 10924);
    static_assert(base64EncodedCapacity(voiceChunkBytes) == 10925);
    assert(!mbedtlsWouldAccept(voiceChunkBytes, base64EncodedLength(voiceChunkBytes)));
    assert(mbedtlsWouldAccept(voiceChunkBytes, base64EncodedCapacity(voiceChunkBytes)));

    // Every length, including the remainder classes and the empty input.
    for (std::size_t length = 0; length <= 4096; ++length) {
        assert(mbedtlsWouldAccept(length, base64EncodedCapacity(length)));
        if (length > 0) {
            assert(!mbedtlsWouldAccept(length, base64EncodedLength(length)));
        }
    }
    for (std::size_t length = 8000; length <= 8200; ++length) {
        assert(mbedtlsWouldAccept(length, base64EncodedCapacity(length)));
    }

    // The fixed buffers at the other two call sites must satisfy the same rule.
    static_assert(base64EncodedCapacity(32) <= 48, "HMAC tag buffer in watch_bridge_envelope.cpp");
    static_assert(base64EncodedCapacity(32) <= 64, "base64Url buffer in watch_bridge_pairing.cpp");
    return 0;
}
