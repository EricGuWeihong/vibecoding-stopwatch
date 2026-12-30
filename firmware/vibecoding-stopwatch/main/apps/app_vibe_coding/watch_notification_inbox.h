/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_attention_policy.h"
#include "watch_bridge_command.h"
#include "watch_iso_time.h"
#include "watch_status_tone.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstdio>

namespace vibecoding {

/** One session waiting on the wearer, as the inbox lists it. Points into the snapshot. */
struct PendingItem {
    uint64_t key = 0;
    AlertKind kind = AlertKind::Generic;
    ProviderId provider = ProviderId::Codex;
    const char* host = "";
    const char* session = "";
    const char* title = "";
    /** The session's task row id; empty when the snapshot has none. */
    const char* task_id = "";
    /** Approval or question request id; empty for task-only waits. */
    const char* request_id = "";
    /** Seconds the session's row had been unchanged when the snapshot was made; -1 unknown. */
    int32_t age_s = -1;
};

inline constexpr std::size_t kMaxPending = kMaxTasks + 2;

struct PendingList {
    std::array<PendingItem, kMaxPending> items = {};
    std::size_t count = 0;
};

/**
 * Every session `state` has waiting, one entry per session, in the reminder
 * latch's order: the approval, the question, then `attention` task rows as
 * the snapshot orders them (newest first). A prompt takes the conversation
 * title and age of its session's task row when there is one.
 */
inline void collectPending(const WatchBridgeState& state, PendingList& list)
{
    list.count = 0;
    if (!state.has_verified_snapshot) return;
    int64_t generated = 0;
    const bool haveGenerated = parseIsoSeconds(state.generated_at.data(), generated);
    const auto ageOf = [&](const TaskRow& task) -> int32_t {
        if (!haveGenerated || task.updated_s == 0) return -1;
        const int64_t age = generated - static_cast<int64_t>(task.updated_s);
        if (age < 0) return 0;  // A desktop clock a little ahead is "now", not unknown.
        return age > 0x7FFFFFFF ? 0x7FFFFFFF : static_cast<int32_t>(age);
    };
    const auto find = [&list](uint64_t key) -> PendingItem* {
        for (std::size_t i = 0; i < list.count; ++i) {
            if (list.items[i].key == key) return &list.items[i];
        }
        return nullptr;
    };
    const auto add = [&](ProviderId provider, const char* host, const char* session, AlertKind kind,
                         const char* title, const char* requestId) -> PendingItem* {
        if (!session || !session[0]) return nullptr;
        const uint64_t key = attentionSessionKey(provider, session);
        if (PendingItem* existing = find(key)) return existing;
        if (list.count >= list.items.size()) return nullptr;
        PendingItem& item = list.items[list.count++];
        item = {};
        item.key = key;
        item.kind = kind;
        item.provider = provider;
        item.host = host;
        item.session = session;
        item.title = title;
        item.request_id = requestId ? requestId : "";
        return &item;
    };
    if (state.approval.present) {
        add(state.approval.provider, state.approval.host_id.data(), state.approval.session_id.data(),
            AlertKind::Approval, state.approval.title.data(), state.approval.request_id.data());
    }
    if (state.question.present) {
        add(state.question.provider, state.question.host_id.data(), state.question.session_id.data(),
            AlertKind::Question, state.question.title.data(), state.question.request_id.data());
    }
    const std::size_t tasks = state.task_count < state.tasks.size() ? state.task_count : state.tasks.size();
    for (std::size_t i = 0; i < tasks; ++i) {
        const TaskRow& task = state.tasks[i];
        PendingItem* existing = find(attentionSessionKey(task.provider, task.session_id.data()));
        if (existing) {
            if (!existing->task_id[0]) {
                existing->task_id = task.id.data();
                if (task.title[0]) existing->title = task.title.data();
                existing->age_s = ageOf(task);
            }
            continue;
        }
        if (task.status != TaskStatus::Attention) continue;
        PendingItem* item = add(task.provider, task.host_id.data(), task.session_id.data(),
                                alertKindForTask(task.attention_kind), task.title.data(), nullptr);
        if (item) {
            item->task_id = task.id.data();
            item->age_s = ageOf(task);
        }
    }
}

/**
 * Inbox rows the wearer has already acted on: an input or error whose
 * conversation was brought forward on the computer, or a finished run tapped
 * as seen. Keyed by session and
 * kept only while the session stays latched as waiting, so the next time it
 * enters the state it is unread again. Decisions are never "read" - they stay
 * unread until answered.
 */
class PendingReadSet {
public:
    void markRead(uint64_t key)
    {
        if (key == 0 || isRead(key)) return;
        for (uint64_t& slot : _keys) {
            if (slot == 0) {
                slot = key;
                return;
            }
        }
        _keys[_next] = key;
        _next = (_next + 1) % _keys.size();
    }

    bool isRead(uint64_t key) const
    {
        if (key == 0) return false;
        for (uint64_t slot : _keys) {
            if (slot == key) return true;
        }
        return false;
    }

    /** Drops every session `latched(key)` no longer holds as waiting. */
    template <typename Latched>
    void prune(const Latched& latched)
    {
        for (uint64_t& slot : _keys) {
            if (slot != 0 && !latched(slot)) slot = 0;
        }
    }

    /** Undoes markRead(): the Bridge refused to clear it, so it is unread again. */
    void unmark(uint64_t key)
    {
        if (key == 0) return;
        for (uint64_t& slot : _keys) {
            if (slot == key) slot = 0;
        }
    }

    void clear() { _keys = {}; _next = 0; }

private:
    std::array<uint64_t, kMaxPending> _keys = {};
    std::size_t _next = 0;
};

inline bool pendingUnread(const PendingItem& item, const PendingReadSet& read)
{
    return alertTakesScreen(item.kind) || !read.isRead(item.key);
}

/** The Home badge: decisions plus inputs, errors and finished runs not yet looked at. */
inline std::size_t unreadCount(const PendingList& list, const PendingReadSet& read)
{
    std::size_t count = 0;
    for (std::size_t i = 0; i < list.count; ++i) {
        if (pendingUnread(list.items[i], read)) ++count;
    }
    return count;
}

/**
 * The Home badge's colour: the most urgent unread row decides. Red for an
 * error, orange for anything waiting on the wearer, green when only finished
 * runs are unread. Meaningless when nothing is unread.
 */
inline StatusTone unreadTone(const PendingList& list, const PendingReadSet& read)
{
    bool action = false;
    bool completed = false;
    for (std::size_t i = 0; i < list.count; ++i) {
        const PendingItem& item = list.items[i];
        if (!pendingUnread(item, read)) continue;
        const StatusTone tone = toneForAlert(item.kind);
        if (tone == StatusTone::Error) return StatusTone::Error;
        if (tone == StatusTone::Completed) completed = true;
        else action = true;
    }
    return action || !completed ? StatusTone::Action : StatusTone::Completed;
}

/**
 * Inbox sections, top to bottom: what needs the wearer (approval, question,
 * input, error, a bare wait), finished runs not yet looked at, then the
 * handled-approval history.
 */
enum class InboxSection : uint8_t { Action, Completed, Earlier };

/**
 * The pending rows as the inbox shows them: the Action section, then the
 * unread finished runs. A finished run once read is gone from the inbox - it
 * needed nothing, so there is nothing left to show.
 */
struct InboxLayout {
    std::array<uint8_t, kMaxPending> order = {};
    std::size_t action = 0;
    std::size_t completed = 0;
    std::size_t pending() const { return action + completed; }
};

inline void layoutInbox(const PendingList& list, const PendingReadSet& read, InboxLayout& layout)
{
    layout = {};
    for (std::size_t i = 0; i < list.count && i < kMaxPending; ++i) {
        if (list.items[i].kind != AlertKind::Completed) layout.order[layout.action++] = static_cast<uint8_t>(i);
    }
    for (std::size_t i = 0; i < list.count && i < kMaxPending; ++i) {
        const PendingItem& item = list.items[i];
        if (item.kind == AlertKind::Completed && !read.isRead(item.key)) {
            layout.order[layout.action + layout.completed++] = static_cast<uint8_t>(i);
        }
    }
}

/**
 * A tap on a finished run only marks it seen: it leaves the inbox and the
 * badge, and the computer is not asked to switch conversations. Every other
 * pending row opens on the Watch or brings its conversation forward.
 */
inline bool tapOnlyMarksSeen(AlertKind kind)
{
    return kind == AlertKind::Completed;
}

/**
 * The finished run whose clearing was sent to the Bridge as `notice.read`.
 * The row leaves the inbox the moment it is tapped; if the Bridge refuses the
 * command, or it never arrives, the row comes back (`settle` returns its key).
 * Only the latest one is followed; an earlier one simply stays cleared.
 */
class NoticeReadTracker {
public:
    void begin(uint64_t key, uint32_t localSeq)
    {
        _key = key;
        _seq = localSeq;
    }

    uint32_t seq() const { return _seq; }

    /** Feed the receiver's outcome for seq(); returns the key to restore, or 0. */
    uint64_t settle(CommandOutcome outcome)
    {
        if (_seq == 0 || outcome == CommandOutcome::Queued) return 0;
        const uint64_t restore =
            outcome == CommandOutcome::Rejected || outcome == CommandOutcome::Failed ? _key : 0;
        _key = 0;
        _seq = 0;
        return restore;
    }

private:
    uint64_t _key = 0;
    uint32_t _seq = 0;
};

/** The Action heading's count colour: red when an error is among them. */
inline StatusTone actionSectionTone(const PendingList& list, const InboxLayout& layout)
{
    for (std::size_t i = 0; i < layout.action; ++i) {
        if (list.items[layout.order[i]].kind == AlertKind::Error) return StatusTone::Error;
    }
    return StatusTone::Action;
}

/** Inbox pages: the pending sections first, then the history, three rows a page. */
inline constexpr std::size_t kInboxRowsPerPage = 3;

struct InboxRow {
    InboxSection section = InboxSection::Action;
    /** Action or Completed: a row of the pending list. */
    bool pending = false;
    /** Index into the pending list or the notification history. */
    std::size_t index = 0;
    /** The section's heading ("ACTION" / "COMPLETED" / "EARLIER") goes above this row. */
    bool heading = false;
};

inline std::size_t inboxPageCount(std::size_t pending, std::size_t history)
{
    const std::size_t total = pending + history;
    return total == 0 ? 1 : (total + kInboxRowsPerPage - 1) / kInboxRowsPerPage;
}

/**
 * The rows of `page`; returns how many. A page out of range (the lists
 * shrank) is reset to the first. Every page starts with its section's heading,
 * and each section gets its own where it follows another; an empty section
 * has none.
 */
inline std::size_t inboxPage(uint8_t& page, const InboxLayout& layout, std::size_t history,
                             std::array<InboxRow, kInboxRowsPerPage>& rows)
{
    const std::size_t pending = layout.pending();
    if (page >= inboxPageCount(pending, history)) page = 0;
    const std::size_t first = static_cast<std::size_t>(page) * kInboxRowsPerPage;
    std::size_t count = 0;
    for (std::size_t at = first; at < pending + history && count < kInboxRowsPerPage; ++at) {
        InboxRow& row = rows[count];
        row.pending = at < pending;
        row.section = at < layout.action ? InboxSection::Action
                      : row.pending      ? InboxSection::Completed
                                         : InboxSection::Earlier;
        row.index = row.pending ? layout.order[at] : at - pending;
        row.heading = count == 0 || row.section != rows[count - 1].section;
        ++count;
    }
    return count;
}

/** "now", "5m", "3h", "2d"; empty when the age is unknown. */
inline void formatAge(int32_t seconds, char* out, std::size_t size)
{
    if (!out || size == 0) return;
    if (seconds < 0) {
        out[0] = '\0';
    } else if (seconds < 60) {
        std::snprintf(out, size, "now");
    } else if (seconds < 3600) {
        std::snprintf(out, size, "%dm", static_cast<int>(seconds / 60));
    } else if (seconds < 86400) {
        std::snprintf(out, size, "%dh", static_cast<int>(seconds / 3600));
    } else {
        std::snprintf(out, size, "%dd", static_cast<int>(seconds / 86400));
    }
}

}  // namespace vibecoding
