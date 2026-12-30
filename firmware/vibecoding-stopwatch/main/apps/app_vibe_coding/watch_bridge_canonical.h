/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <ArduinoJson.h>
#include <string>

namespace vibecoding {

bool canonicalizeBridgeJson(JsonVariantConst value, std::string& output, unsigned depth = 0);

}  // namespace vibecoding
