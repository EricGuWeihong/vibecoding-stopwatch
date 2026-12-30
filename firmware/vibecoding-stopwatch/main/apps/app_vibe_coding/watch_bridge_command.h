/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"

#include <array>
#include <cstdint>
#include <string>

namespace vibecoding {

enum class DeviceCommandType : uint8_t {
    DesktopFocus,
    ApprovalOnce,
    ApprovalAll,
    Reject,
    Interrupt,
    /**
     * Follow-ups to a delivered dictation, addressed to the desktop field rather
     * than to a provider session. `DesktopInputSubmit` presses Return, which is
     * allowed only because the wearer pressed a key having seen the text arrive.
     * `DesktopInputClear` empties the whole field, not just the dictated part.
     */
    DesktopInputClear,
    DesktopInputSubmit,
    /** Answers to the snapshot's `question`, one option bitmask per item. */
    QuestionAnswer,
    /**
     * The wearer cleared a finished run ("COMPLETED"). Sent only to a Bridge that
     * lists `notice.read` in `bridgeCapabilities`; an older one would reject it.
     */
    NoticeRead,
};

/** Delivery result of the latest queued command of one kind. */
enum class CommandOutcome : uint8_t { Idle, Queued, Accepted, Rejected, Failed };

struct DeviceCommand {
    DeviceCommandType type = DeviceCommandType::DesktopFocus;
    ProviderId provider = ProviderId::Codex;
    uint32_t controller_lease_epoch = 0;
    std::string host_id;
    std::string session_id;
    std::string source;
    std::string source_id;
    std::string request_id;
    std::string turn_id;
    /**
     * DesktopInputClear/Submit only: the dictation whose delivered draft the
     * wearer was looking at. The Receiver fills it in when the command is
     * queued. The Bridge refuses a follow-up that names any other dictation, so
     * one that arrives late cannot clear or submit a newer draft.
     */
    std::string voice_session_id;
    /** QuestionAnswer only: bit i of answer_masks[n] = option i chosen for item n. */
    std::array<uint8_t, kMaxQuestionItems> answer_masks = {};
    uint8_t answer_count = 0;
    /** Watch-local submission number; the outcome is reported only for the latest one. Not sent. */
    uint32_t local_seq = 0;
};

}  // namespace vibecoding
