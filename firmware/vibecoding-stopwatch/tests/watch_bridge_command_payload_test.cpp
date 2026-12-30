/*
 * Host-side contract test for the signed command payloads.
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_canonical.h"
#include "apps/app_vibe_coding/watch_bridge_command_payload.h"

#include <ArduinoJson.h>
#include <cassert>
#include <cstdio>
#include <string>

using namespace vibecoding;

namespace {

DeviceCommand baseCommand(DeviceCommandType type)
{
    DeviceCommand command;
    command.type = type;
    command.provider = ProviderId::Dsh;
    command.controller_lease_epoch = 7;
    command.host_id = "pc";
    command.session_id = "session-9";
    return command;
}

bool canonical(const DeviceCommand& command, std::string& output)
{
    JsonDocument payload;
    if (!buildDeviceCommandPayload(command, "command-3-12", "2026-12-10T04:00:00.000Z", payload)) return false;
    // Round trip through the wire form, as the envelope signs and the Bridge reads it.
    std::string wire;
    serializeJson(payload, wire);
    JsonDocument reparsed;
    assert(deserializeJson(reparsed, wire) == DeserializationError::Ok);
    std::string first;
    std::string second;
    assert(canonicalizeBridgeJson(payload.as<JsonVariantConst>(), first));
    assert(canonicalizeBridgeJson(reparsed.as<JsonVariantConst>(), second));
    assert(first == second);
    output = first;
    return true;
}

void expect(const DeviceCommand& command, const char* expected)
{
    std::string actual;
    assert(canonical(command, actual));
    if (actual != expected) {
        std::fprintf(stderr, "expected %s\n  actual %s\n", expected, actual.c_str());
    }
    assert(actual == expected);
}

}  // namespace

int main()
{
    {
        DeviceCommand command = baseCommand(DeviceCommandType::QuestionAnswer);
        command.request_id = "q-req-1";
        command.answer_count = 2;
        command.answer_masks = {0x1, 0x6, 0, 0};
        expect(command,
               R"JSON({"action":"question.answer","answers":[[0],[1,2]],"commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","protocolVersion":"0.1.0-m0","requestId":"q-req-1","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"}})JSON");
        command.answer_count = 4;
        command.answer_masks = {0xF, 0x8, 0x2, 0x1};
        expect(command,
               R"JSON({"action":"question.answer","answers":[[0,1,2,3],[3],[1],[0]],"commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","protocolVersion":"0.1.0-m0","requestId":"q-req-1","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"}})JSON");
    }
    {
        // Every item needs a choice; out-of-range options, counts and missing ids are refused.
        std::string ignored;
        DeviceCommand command = baseCommand(DeviceCommandType::QuestionAnswer);
        command.request_id = "q-req-1";
        command.answer_count = 2;
        command.answer_masks = {0x1, 0x0, 0, 0};
        assert(!canonical(command, ignored));
        command.answer_masks = {0x1, 0x10, 0, 0};
        assert(!canonical(command, ignored));
        command.answer_masks = {0x1, 0x1, 0, 0};
        command.answer_count = 0;
        assert(!canonical(command, ignored));
        command.answer_count = 5;
        assert(!canonical(command, ignored));
        command.answer_count = 2;
        command.request_id.clear();
        assert(!canonical(command, ignored));
        command.request_id = "a\nb";
        assert(!canonical(command, ignored));
        command.request_id = "q";
        command.controller_lease_epoch = 0;
        assert(!canonical(command, ignored));
    }
    {
        // Existing actions keep their exact wire shape.
        DeviceCommand approve = baseCommand(DeviceCommandType::ApprovalOnce);
        approve.request_id = "approval-1";
        expect(approve,
               R"JSON({"action":"approval.respond","commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","decision":"approve_once","protocolVersion":"0.1.0-m0","requestId":"approval-1","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"}})JSON");
        DeviceCommand focus = baseCommand(DeviceCommandType::DesktopFocus);
        focus.source = "task";
        focus.source_id = "dsh:session-9";
        expect(focus,
               R"JSON({"action":"desktop.session.focus","commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","protocolVersion":"0.1.0-m0","source":"task","sourceId":"dsh:session-9","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"}})JSON");
        focus.source = "reminder";
        std::string ignored;
        assert(!canonical(focus, ignored));
        DeviceCommand interrupt = baseCommand(DeviceCommandType::Interrupt);
        interrupt.turn_id = "turn-1";
        expect(interrupt,
               R"JSON({"action":"turn.interrupt","commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","protocolVersion":"0.1.0-m0","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"},"turnId":"turn-1"})JSON");
    }
    {
        // Clearing a finished run: the Bridge's notice.read, with the same envelope target.
        DeviceCommand read = baseCommand(DeviceCommandType::NoticeRead);
        read.local_seq = 5;  // Watch-local only, never sent.
        expect(read,
               R"JSON({"action":"notice.read","commandId":"command-3-12","createdAt":"2026-12-10T04:00:00.000Z","kind":"completed","protocolVersion":"0.1.0-m0","target":{"hostId":"pc","leaseEpoch":7,"provider":"dsh","sessionId":"session-9"}})JSON");
        read.controller_lease_epoch = 0;
        std::string ignored;
        assert(!canonical(read, ignored));
    }
    return 0;
}
