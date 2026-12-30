/*
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_canonical.h"

#include <ArduinoJson.h>
#include <cassert>
#include <cstdio>
#include <string>

int main()
{
    JsonDocument document;
    const char* source = R"JSON({"z":null,"providers":{"claude":3,"codex":2},"ratio":0.42,"tasks":["one",true],"escaped":"a\nb\"c","a":1})JSON";
    assert(deserializeJson(document, source) == DeserializationError::Ok);
    std::string canonical;
    const bool ok = vibecoding::canonicalizeBridgeJson(document.as<JsonVariantConst>(), canonical);
    if (!ok) {
        std::fprintf(stderr, "canonicalization stopped after: %s\n", canonical.c_str());
    }
    assert(ok);
    const std::string expected = R"JSON({"a":1,"escaped":"a\nb\"c","providers":{"claude":3,"codex":2},"ratio":0.42,"tasks":["one",true],"z":null})JSON";
    assert(canonical == expected);
    return 0;
}
