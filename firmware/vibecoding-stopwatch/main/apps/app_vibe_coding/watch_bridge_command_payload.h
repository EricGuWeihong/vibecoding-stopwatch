/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_command.h"

#include <ArduinoJson.h>
#include <string>

namespace vibecoding {

/**
 * Builds the signed `command` payload for one device command. Kept apart from
 * the envelope (HMAC, transport) so the wire shape can be checked on the host.
 * Returns false, leaving `payload` unspecified, when the command is invalid.
 */
bool buildDeviceCommandPayload(const DeviceCommand& command, const std::string& commandId,
                               const std::string& timestamp, JsonDocument& payload);

}  // namespace vibecoding
