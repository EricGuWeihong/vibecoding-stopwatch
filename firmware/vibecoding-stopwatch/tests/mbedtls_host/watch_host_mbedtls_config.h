/*
 * Host-only mbedTLS configuration for the crypto interoperability fixtures.
 * SPDX-License-Identifier: MIT
 *
 * The firmware's key derivation, envelope MAC, BLE handshake and BLE record
 * layer call mbedTLS directly. These fixtures compile those same firmware
 * sources against the same mbedTLS sources the device links (the locked
 * ESP-IDF tree), with only the modules they use, and check them against
 * byte-exact vectors produced by the Bridge implementation. The device build
 * keeps using ESP-IDF's own configuration and hardware acceleration.
 */
#define MBEDTLS_AES_C
#define MBEDTLS_GCM_C
#define MBEDTLS_CIPHER_C
#define MBEDTLS_SHA224_C
#define MBEDTLS_SHA256_C
#define MBEDTLS_MD_C
#define MBEDTLS_BASE64_C
#define MBEDTLS_BIGNUM_C
#define MBEDTLS_ECP_C
#define MBEDTLS_ECDH_C
#define MBEDTLS_ECP_DP_CURVE25519_ENABLED
