/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_canonical.h"

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>

namespace vibecoding {
namespace {

constexpr unsigned kMaxDepth = 12;
constexpr std::size_t kMaxObjectKeys = 32;

void appendJsonString(const char* text, std::string& output)
{
    static constexpr char hex[] = "0123456789abcdef";
    output.push_back('"');
    for (const unsigned char* cursor = reinterpret_cast<const unsigned char*>(text); *cursor; ++cursor) {
        const unsigned char byte = *cursor;
        switch (byte) {
            case '"': output += "\\\""; break;
            case '\\': output += "\\\\"; break;
            case '\b': output += "\\b"; break;
            case '\f': output += "\\f"; break;
            case '\n': output += "\\n"; break;
            case '\r': output += "\\r"; break;
            case '\t': output += "\\t"; break;
            default:
                if (byte < 0x20) {
                    output += "\\u00";
                    output.push_back(hex[(byte >> 4) & 0x0F]);
                    output.push_back(hex[byte & 0x0F]);
                } else {
                    output.push_back(static_cast<char>(byte));
                }
                break;
        }
    }
    output.push_back('"');
}

}  // namespace

bool canonicalizeBridgeJson(JsonVariantConst value, std::string& output, unsigned depth)
{
    if (depth > kMaxDepth) {
        return false;
    }
    if (value.isNull()) {
        output += "null";
        return true;
    }
    if (value.is<bool>()) {
        output += value.as<bool>() ? "true" : "false";
        return true;
    }
    if (value.is<const char*>()) {
        appendJsonString(value.as<const char*>(), output);
        return true;
    }
    if (value.is<JsonArrayConst>()) {
        output.push_back('[');
        bool first = true;
        for (JsonVariantConst child : value.as<JsonArrayConst>()) {
            if (!first) {
                output.push_back(',');
            }
            first = false;
            if (!canonicalizeBridgeJson(child, output, depth + 1)) {
                return false;
            }
        }
        output.push_back(']');
        return true;
    }
    if (value.is<JsonObjectConst>()) {
        const JsonObjectConst object = value.as<JsonObjectConst>();
        if (object.size() > kMaxObjectKeys) {
            return false;
        }
        std::array<const char*, kMaxObjectKeys> keys = {};
        std::size_t keyCount = 0;
        for (JsonPairConst entry : object) {
            keys[keyCount++] = entry.key().c_str();
        }
        std::sort(keys.begin(), keys.begin() + keyCount,
                  [](const char* left, const char* right) { return std::strcmp(left, right) < 0; });
        output.push_back('{');
        for (std::size_t index = 0; index < keyCount; ++index) {
            if (index != 0) {
                output.push_back(',');
            }
            appendJsonString(keys[index], output);
            output.push_back(':');
            if (!canonicalizeBridgeJson(object[keys[index]], output, depth + 1)) {
                return false;
            }
        }
        output.push_back('}');
        return true;
    }
    if (value.is<JsonInteger>() || value.is<JsonFloat>()) {
        std::array<char, 48> number = {};
        const std::size_t written = serializeJson(value, number.data(), number.size());
        if (written == 0 || written >= number.size()) {
            return false;
        }
        output.append(number.data(), written);
        return true;
    }
    return false;
}

}  // namespace vibecoding
