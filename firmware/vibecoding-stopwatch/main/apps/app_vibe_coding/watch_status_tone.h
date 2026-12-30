/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_attention_policy.h"
#include "watch_bridge_state.h"

#include <cstdint>

namespace vibecoding {

/**
 * What a row's colour says, independent of which tool it came from. The
 * notification inbox and the task list colour by this alone; the source is a
 * grey text label. Surfaces that are about a provider (usage arcs, the
 * provider tabs) keep the provider colour.
 */
enum class StatusTone : uint8_t {
    /** Red: failed, blocked, disconnected - look now. */
    Error,
    /** Orange: an approval, a question or an input waits on the wearer. */
    Action,
    /** Green: finished or approved - nothing to do. */
    Completed,
    /** Blue: running, or history that needs nothing (rejected, interrupted). */
    Info,
};

inline constexpr uint32_t kStatusRed = 0xFF5353;
inline constexpr uint32_t kStatusOrange = 0xFF9F1C;
inline constexpr uint32_t kStatusGreen = 0x25DF72;
inline constexpr uint32_t kStatusBlue = 0x4D9BFF;
/** The source label ("DSH", "CODEX") beside a status. */
inline constexpr uint32_t kStatusSourceGrey = 0x9295A3;

inline constexpr uint32_t statusColor(StatusTone tone)
{
    return tone == StatusTone::Error       ? kStatusRed
           : tone == StatusTone::Action    ? kStatusOrange
           : tone == StatusTone::Completed ? kStatusGreen
                                           : kStatusBlue;
}

inline StatusTone toneForAlert(AlertKind kind)
{
    switch (kind) {
        case AlertKind::Error: return StatusTone::Error;
        case AlertKind::Completed: return StatusTone::Completed;
        case AlertKind::Approval:
        case AlertKind::Question:
        case AlertKind::Input:
        case AlertKind::Generic:
        default: return StatusTone::Action;
    }
}

/** A task list dot: running blue, done green, a wait by its kind (no kind: orange). */
inline StatusTone toneForTask(TaskStatus status, AttentionKind kind)
{
    switch (status) {
        case TaskStatus::Attention: return toneForAlert(alertKindForTask(kind));
        case TaskStatus::Done: return StatusTone::Completed;
        case TaskStatus::Running:
        default: return StatusTone::Info;
    }
}

/** A handled-approval history row: approved green, rejected or interrupted blue. */
inline StatusTone toneForHistory(NotificationAction action)
{
    return action == NotificationAction::Approved || action == NotificationAction::ApprovedAll
               ? StatusTone::Completed
               : StatusTone::Info;
}

/** The status word on an inbox row, a banner and the loading page. */
inline const char* alertStatusText(AlertKind kind)
{
    switch (kind) {
        case AlertKind::Approval: return "APPROVAL";
        case AlertKind::Question: return "QUESTION";
        case AlertKind::Input: return "INPUT";
        case AlertKind::Completed: return "COMPLETED";
        case AlertKind::Error: return "ERROR";
        case AlertKind::Generic:
        default: return "NEEDS YOU";
    }
}

}  // namespace vibecoding
