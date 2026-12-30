/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <esp_err.h>

#include <cstdint>
#include <string>

class Settings {
public:
    Settings(const std::string&, bool) {}

    int32_t GetInt(const std::string&, int32_t default_value = 0)
    {
        return default_value;
    }

    void SetInt(const std::string&, int32_t) {}
};
