/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstddef>

namespace vibecoding {

/**
 * Buffer capacity required by mbedTLS to base64-encode `byteCount` bytes.
 *
 * `mbedtls_base64_encode` writes a NUL terminator and rejects any buffer that
 * has no room for it: its guard is `dlen < n + 1`, where `n` is the encoded
 * length. Sizing a buffer to exactly `n` therefore fails every single call with
 * MBEDTLS_ERR_BASE64_BUFFER_TOO_SMALL rather than truncating, which is why this
 * arithmetic lives in one tested place instead of at each call site.
 */
constexpr std::size_t base64EncodedLength(std::size_t byteCount)
{
    return byteCount == 0 ? 0 : (byteCount + 2) / 3 * 4;
}

constexpr std::size_t base64EncodedCapacity(std::size_t byteCount)
{
    return base64EncodedLength(byteCount) + 1;
}

}  // namespace vibecoding
