/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"

#include <cstring>

namespace vibecoding {

/** What the wearer just settled on the Watch and the Bridge accepted. */
enum class SettledWait : uint8_t { Question, Approval };

/**
 * Takes a session out of "needs you" in the Watch's own copy of the snapshot,
 * the moment the Bridge accepted the answer or decision. The copy is replaced
 * by the next snapshot, which already shows it settled: the Bridge drops the
 * row from attention before it acknowledges. Without this the badge, the inbox
 * row and the task row stayed until that snapshot crossed BLE, seconds later.
 * Returns whether anything changed.
 */
inline bool clearSettledWait(WatchBridgeState& state, ProviderId provider, const char* sessionId, SettledWait what)
{
    if (!sessionId || !sessionId[0]) return false;
    bool changed = false;
    if (what == SettledWait::Question && state.question.present && state.question.provider == provider &&
        std::strcmp(state.question.session_id.data(), sessionId) == 0) {
        state.question.present = false;
        changed = true;
    }
    if (what == SettledWait::Approval && state.approval.present && state.approval.provider == provider &&
        std::strcmp(state.approval.session_id.data(), sessionId) == 0) {
        state.approval.present = false;
        changed = true;
    }
    const std::size_t tasks = state.task_count < state.tasks.size() ? state.task_count : state.tasks.size();
    for (std::size_t i = 0; i < tasks; ++i) {
        TaskRow& task = state.tasks[i];
        if (task.provider != provider || task.status != TaskStatus::Attention ||
            std::strcmp(task.session_id.data(), sessionId) != 0) continue;
        const bool matches = what == SettledWait::Question
            ? task.attention_kind == AttentionKind::Question
            // An older Bridge sends an approval wait with no kind.
            : task.attention_kind == AttentionKind::Approval || task.attention_kind == AttentionKind::None;
        if (!matches) continue;
        task.status = TaskStatus::Running;
        task.attention_kind = AttentionKind::None;
        changed = true;
    }
    if (changed) {
        ProviderSummary& summary = state.providers[static_cast<std::size_t>(provider) < state.providers.size()
                                                       ? static_cast<std::size_t>(provider) : 0];
        if (summary.attention_count > 0) --summary.attention_count;
    }
    return changed;
}

}  // namespace vibecoding
