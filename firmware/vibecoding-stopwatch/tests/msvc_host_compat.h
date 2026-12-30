#pragma once

#ifdef _MSC_VER
#define __attribute__(value)
#ifndef __cplusplus
// The only C sources a host fixture compiles are mbedTLS's own, taken unmodified
// from the locked ESP-IDF tree for the crypto interoperability fixtures. They
// are not held to this project's /W4 /WX; the firmware sources (C++) still are.
#pragma warning(push, 0)
#endif
#endif

// Crypto fixtures build the real mbedTLS for the host with a minimal module
// list (tests/mbedtls_host). Fixtures that do not include mbedTLS never see it.
#define MBEDTLS_CONFIG_FILE "watch_host_mbedtls_config.h"
