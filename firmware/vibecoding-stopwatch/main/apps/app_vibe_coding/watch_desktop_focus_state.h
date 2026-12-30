/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class DesktopFocusOutcome : std::uint8_t {
    Idle,
    Queued,
    Focused,
    /** The session's application came forward; the conversation did not change. */
    AppFocused,
    Unsupported,
    Failed,
};

struct DesktopFocusPresentation {
    bool selected;
    const char* detail;
};

constexpr DesktopFocusPresentation desktopFocusPresentation(DesktopFocusOutcome outcome)
{
    switch (outcome) {
        case DesktopFocusOutcome::Queued:
            return {true, "TARGET SELECTED • SWITCHING DESKTOP"};
        case DesktopFocusOutcome::Focused:
            return {true, "TARGET SELECTED • DESKTOP FOCUSED"};
        case DesktopFocusOutcome::AppFocused:
            // Deliberately not "FOCUSED": no published entry point addresses a
            // single local Claude Code session, so only its application moved.
            return {true, "TARGET SELECTED • APP FRONT, CHAT UNCHANGED"};
        case DesktopFocusOutcome::Unsupported:
            return {true, "TARGET SELECTED • DESKTOP SWITCH UNSUPPORTED"};
        case DesktopFocusOutcome::Failed:
            return {true, "TARGET SELECTED • DESKTOP SWITCH FAILED"};
        case DesktopFocusOutcome::Idle:
        default:
            return {false, ""};
    }
}

// Opening a task is a navigation action, not a two-step selection workflow.
// Once the authenticated desktop focus command is queued, the Watch can return
// to Home immediately; Voice will re-confirm the exact task before delivery.
constexpr bool exitTaskListAfterOpen(bool focusQueued)
{
    return focusQueued;
}

}  // namespace vibecoding
