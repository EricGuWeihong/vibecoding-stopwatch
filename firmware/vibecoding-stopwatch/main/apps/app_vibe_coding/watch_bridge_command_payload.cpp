/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_command_payload.h"

namespace vibecoding {
namespace {

bool validText(const std::string& value, std::size_t maxLength)
{
    return !value.empty() && value.size() <= maxLength &&
           value.find_first_of("\r\n") == std::string::npos && value.find('\0') == std::string::npos;
}

}  // namespace

bool buildDeviceCommandPayload(const DeviceCommand& command, const std::string& commandId,
                               const std::string& timestamp, JsonDocument& payload)
{
    if (command.controller_lease_epoch == 0 || !validText(timestamp, 40) ||
        !validText(command.host_id, 96) || !validText(command.session_id, 256)) {
        return false;
    }
    const char* provider = providerIdName(command.provider);
    if (provider == nullptr) return false;

    payload.clear();
    payload["protocolVersion"] = "0.1.0-m0";
    payload["commandId"] = commandId;
    payload["createdAt"] = timestamp;
    JsonObject target = payload["target"].to<JsonObject>();
    target["hostId"] = command.host_id;
    target["provider"] = provider;
    target["sessionId"] = command.session_id;
    target["leaseEpoch"] = command.controller_lease_epoch;

    switch (command.type) {
        case DeviceCommandType::DesktopFocus:
            if ((command.source != "task" && command.source != "notification") ||
                !validText(command.source_id, 160)) {
                return false;
            }
            payload["action"] = "desktop.session.focus";
            payload["source"] = command.source;
            payload["sourceId"] = command.source_id;
            return true;
        case DeviceCommandType::ApprovalOnce:
        case DeviceCommandType::ApprovalAll:
        case DeviceCommandType::Reject:
            if (!validText(command.request_id, 160)) return false;
            payload["action"] = "approval.respond";
            payload["requestId"] = command.request_id;
            payload["decision"] = command.type == DeviceCommandType::ApprovalOnce ? "approve_once"
                                  : command.type == DeviceCommandType::ApprovalAll ? "approve_for_session"
                                                                                  : "reject";
            return true;
        case DeviceCommandType::Interrupt:
            if (!validText(command.turn_id, 160)) return false;
            payload["action"] = "turn.interrupt";
            payload["turnId"] = command.turn_id;
            return true;
        case DeviceCommandType::DesktopInputClear:
        case DeviceCommandType::DesktopInputSubmit:
            payload["action"] = command.type == DeviceCommandType::DesktopInputClear ? "desktop.input.clear"
                                                                                     : "desktop.input.submit";
            if (!command.voice_session_id.empty()) {
                if (!validText(command.voice_session_id, 64)) return false;
                payload["voiceSessionId"] = command.voice_session_id;
            }
            return true;
        case DeviceCommandType::QuestionAnswer: {
            if (!validText(command.request_id, 160) || command.answer_count == 0 ||
                command.answer_count > kMaxQuestionItems) {
                return false;
            }
            payload["action"] = "question.answer";
            payload["requestId"] = command.request_id;
            JsonArray answers = payload["answers"].to<JsonArray>();
            for (uint8_t item = 0; item < command.answer_count; ++item) {
                const uint8_t mask = command.answer_masks[item];
                // Every item needs a choice, and only options that can exist.
                if (mask == 0 || mask >= (1U << kMaxQuestionOptions)) return false;
                JsonArray chosen = answers.add<JsonArray>();
                for (uint8_t option = 0; option < kMaxQuestionOptions; ++option) {
                    if ((mask & (1U << option)) != 0) chosen.add(option);
                }
            }
            return true;
        }
        case DeviceCommandType::NoticeRead:
            payload["action"] = "notice.read";
            payload["kind"] = "completed";
            return true;
    }
    return false;
}

}  // namespace vibecoding
