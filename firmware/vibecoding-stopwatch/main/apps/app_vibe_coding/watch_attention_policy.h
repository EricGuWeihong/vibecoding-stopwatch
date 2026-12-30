/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"

#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>

namespace vibecoding {

/** What the reminder says the session is waiting for. */
enum class AlertKind : uint8_t {
    /** `attention` with no (or an unknown) attentionKind, e.g. an older Bridge. */
    Generic,
    Approval,
    Question,
    Input,
    /** A finished run not yet looked at: nothing to do, so it never rings. */
    Completed,
    /** A failed or blocked run. */
    Error,
};

/**
 * Only a decision the Watch itself can make takes the whole screen. An input,
 * an error, a finished run or an unspecified wait goes to the inbox.
 */
inline bool alertTakesScreen(AlertKind kind)
{
    return kind == AlertKind::Approval || kind == AlertKind::Question;
}

/** Whether the reminder plays its note. A finished run only buzzes. */
inline bool reminderChimes(AlertKind kind)
{
    return kind != AlertKind::Completed;
}

/**
 * One short buzz: firmer for a decision or an error, lighter for an input,
 * lightest for a finished run.
 */
inline uint32_t reminderVibrateMs(AlertKind kind)
{
    if (kind == AlertKind::Completed) return 50;
    return alertTakesScreen(kind) || kind == AlertKind::Error ? 120 : 70;
}

/** Maps a task row's attentionKind to the reminder kind. */
inline AlertKind alertKindForTask(AttentionKind kind)
{
    switch (kind) {
        case AttentionKind::Approval: return AlertKind::Approval;
        case AttentionKind::Question: return AlertKind::Question;
        case AttentionKind::Input: return AlertKind::Input;
        case AttentionKind::Completed: return AlertKind::Completed;
        case AttentionKind::Error: return AlertKind::Error;
        case AttentionKind::None:
        default: return AlertKind::Generic;
    }
}

struct AttentionAlert {
    bool valid = false;
    AlertKind kind = AlertKind::Generic;
    ProviderId provider = ProviderId::Codex;
    std::array<char, 97> host_id = {};
    std::array<char, 257> session_id = {};
    std::array<char, 161> title = {};
    /** The session's task row id, empty when the snapshot has none. */
    std::array<char, 161> task_id = {};
    /** Approval or question request id, empty for task-only reminders. */
    std::array<char, 161> request_id = {};
};

inline uint64_t attentionHash(uint8_t salt, const char* first, const char* second = nullptr)
{
    uint64_t hash = 1469598103934665603ULL ^ salt;
    const auto mix = [&hash](const char* text) {
        for (const char* cursor = text; cursor && *cursor; ++cursor) {
            hash ^= static_cast<uint8_t>(*cursor);
            hash *= 1099511628211ULL;
        }
        hash ^= 0xFFU;  // separator, so ("ab","c") != ("a","bc")
        hash *= 1099511628211ULL;
    };
    mix(first);
    mix(second);
    return hash == 0 ? 1 : hash;
}

inline uint64_t attentionSessionKey(ProviderId provider, const char* sessionId)
{
    return attentionHash(static_cast<uint8_t>(static_cast<uint8_t>(provider) + 1U), sessionId);
}

inline uint64_t attentionRequestKey(ProviderId provider, const char* sessionId, const char* requestId)
{
    if (!requestId || !requestId[0]) return 0;
    return attentionHash(static_cast<uint8_t>(static_cast<uint8_t>(provider) + 17U), sessionId, requestId);
}

/**
 * Edge detector for "a session needs you". Pure bookkeeping, no I/O.
 *
 * A session needs the wearer while it has an `attention` task row, or the
 * snapshot's approval/question points at it. Only entering that state alerts;
 * waiting does not repeat. Leaving requires the absence to be confirmed at
 * least twice (a changed snapshot or an "unchanged" answer both count) over at
 * least 10 s, so a BLE reconnect or an observation glitch cannot ring twice.
 * A request id that replaces another in a session still waiting (R1 -> R2) is
 * a new thing to answer and alerts again; a prompt arriving after its task row
 * (0 -> R) does not. The latch lives here, not in the snapshot, in an LRU large
 * enough for every session one snapshot can name.
 */
class AttentionReminderPolicy {
public:
    static constexpr std::size_t kSlots = kMaxTasks + 2;
    static constexpr std::size_t kSettledRequests = 8;
    static constexpr uint32_t kClearMs = 10000;
    static constexpr uint8_t kClearConfirmations = 2;

    /**
     * Observe one newly decoded snapshot. Returns true with `alert` filled when
     * at least one session entered the state; several at once alert only once,
     * naming the newest (approval, then question, then tasks newest-first).
     */
    bool observe(const WatchBridgeState& state, uint32_t now, AttentionAlert& alert)
    {
        alert = {};
        if (!state.has_verified_snapshot) {
            _have_snapshot = false;
            return false;
        }
        Candidates candidates = {};
        const std::size_t count = collect(state, candidates);

        ++_clock;
        _have_snapshot = true;
        const Candidate* chosen = nullptr;
        for (std::size_t i = 0; i < count; ++i) {
            Candidate& candidate = candidates[i];
            Slot* slot = find(candidate.key);
            bool fresh = false;
            if (!slot) {
                slot = allocate(candidate.key);
                fresh = true;
            } else if (!slot->needing || leftLongEnough(*slot, now)) {
                // Back after a confirmed absence: a new episode.
                fresh = true;
            } else if (candidate.request != 0 && slot->request != 0 && candidate.request != slot->request) {
                // R1 -> R2 within one episode: a genuinely new request. 0 -> R is
                // the prompt catching up with its task row and stays silent.
                fresh = true;
            }
            slot->needing = true;
            slot->clear_count = 0;
            slot->used = _clock;
            slot->seen = _clock;
            if (fresh || candidate.request != 0) slot->request = candidate.request;
            if (fresh && !settled(candidate.request) && !chosen) chosen = &candidate;
        }
        confirmAbsences(now);
        if (!chosen) return false;
        fill(*chosen, alert);
        return true;
    }

    /**
     * The Bridge answered "unchanged": the last observed snapshot still holds.
     * That confirms every absence in it once more, so leaving does not depend
     * on the snapshot happening to change again.
     */
    void observeUnchanged(uint32_t now)
    {
        if (_have_snapshot) confirmAbsences(now);
    }

    /** An offline/unverified state: later "unchanged" answers confirm nothing. */
    void observeOffline() { _have_snapshot = false; }

    /**
     * The task row often arrives a snapshot before its approval/question. Fill
     * the pending alert's kind and request id in place once the prompt shows
     * up; returns true when anything changed. Never rings.
     */
    static bool upgrade(const WatchBridgeState& state, AttentionAlert& alert)
    {
        if (!alert.valid) return false;
        const auto sameSession = [&alert](ProviderId provider, const char* session) {
            return provider == alert.provider && std::strcmp(session, alert.session_id.data()) == 0;
        };
        const bool approval = state.approval.present &&
                              sameSession(state.approval.provider, state.approval.session_id.data());
        const bool question = state.question.present &&
                              sameSession(state.question.provider, state.question.session_id.data());
        AlertKind kind = alert.kind;
        const char* request = nullptr;
        if (question && (alert.kind == AlertKind::Question || !approval)) {
            kind = AlertKind::Question;
            request = state.question.request_id.data();
        } else if (approval) {
            kind = AlertKind::Approval;
            request = state.approval.request_id.data();
        }
        if (!request || (kind == alert.kind && std::strcmp(request, alert.request_id.data()) == 0)) return false;
        if (alert.request_id[0] != '\0' && std::strcmp(request, alert.request_id.data()) != 0) {
            return false;  // A different request is a new reminder, not an upgrade.
        }
        alert.kind = kind;
        copyText(alert.request_id, request);
        return true;
    }

    /** Whether the session is latched as waiting (hysteresis included). */
    bool latched(ProviderId provider, const char* sessionId) const
    {
        return latchedKey(attentionSessionKey(provider, sessionId));
    }

    /** latched(), by attentionSessionKey(). */
    bool latchedKey(uint64_t sessionKey) const
    {
        const Slot* slot = find(sessionKey);
        return slot && slot->needing;
    }

    /**
     * A request the wearer answered or deliberately left on the Watch must not
     * pop up again by itself, even if its session later re-enters the state.
     */
    void settleRequest(ProviderId provider, const char* sessionId, const char* requestId)
    {
        const uint64_t key = attentionRequestKey(provider, sessionId, requestId);
        if (key == 0 || settled(key)) return;
        _settled[_settled_next] = key;
        _settled_next = (_settled_next + 1) % kSettledRequests;
    }

    bool isSettled(ProviderId provider, const char* sessionId, const char* requestId) const
    {
        return settled(attentionRequestKey(provider, sessionId, requestId));
    }

    /** Whether `state` still has `alert`'s session waiting (no hysteresis). */
    static bool stillWaiting(const WatchBridgeState& state, const AttentionAlert& alert)
    {
        if (!alert.valid) return false;
        const auto sameSession = [&alert](ProviderId provider, const char* session) {
            return provider == alert.provider && std::strcmp(session, alert.session_id.data()) == 0;
        };
        if (state.approval.present && sameSession(state.approval.provider, state.approval.session_id.data())) {
            return true;
        }
        if (state.question.present && sameSession(state.question.provider, state.question.session_id.data())) {
            return true;
        }
        for (std::size_t i = 0; i < state.task_count && i < state.tasks.size(); ++i) {
            if (state.tasks[i].status == TaskStatus::Attention &&
                sameSession(state.tasks[i].provider, state.tasks[i].session_id.data())) {
                return true;
            }
        }
        return false;
    }

    /** How many sessions `state` has waiting right now (no hysteresis). */
    static std::size_t waitingCount(const WatchBridgeState& state)
    {
        if (!state.has_verified_snapshot) return 0;
        Candidates candidates = {};
        return collect(state, candidates);
    }

    /**
     * The waiting session after `current` in snapshot order (approval, then
     * question, then task rows), wrapping around; the first one when `current`
     * is no longer waiting. False when nothing other than `current` waits.
     */
    static bool nextWaiting(const WatchBridgeState& state, const AttentionAlert& current, AttentionAlert& next)
    {
        next = {};
        if (!state.has_verified_snapshot) return false;
        Candidates candidates = {};
        const std::size_t count = collect(state, candidates);
        if (count == 0) return false;
        std::size_t at = count;
        if (current.valid) {
            const uint64_t key = attentionSessionKey(current.provider, current.session_id.data());
            for (std::size_t i = 0; i < count; ++i) {
                if (candidates[i].key == key) at = i;
            }
        }
        const std::size_t pick = at == count ? 0 : (at + 1) % count;
        if (pick == at) return false;
        fill(candidates[pick], next);
        return true;
    }

private:
    struct Candidate {
        uint64_t key = 0;
        uint64_t request = 0;
        ProviderId provider = ProviderId::Codex;
        AlertKind kind = AlertKind::Generic;
        const char* host = nullptr;
        const char* session = nullptr;
        const char* title = nullptr;
        const char* request_id = nullptr;
        const TaskRow* task = nullptr;
    };
    using Candidates = std::array<Candidate, kMaxTasks + 2>;

    /** Every session `state` has waiting, newest first; returns the count. */
    static std::size_t collect(const WatchBridgeState& state, Candidates& candidates)
    {
        std::size_t count = 0;
        const auto add = [&](ProviderId provider, const char* host, const char* session, AlertKind kind,
                             const char* title, const char* requestId) -> Candidate* {
            if (!session || !session[0]) return nullptr;
            const uint64_t key = attentionSessionKey(provider, session);
            for (std::size_t i = 0; i < count; ++i) {
                if (candidates[i].key == key) return &candidates[i];
            }
            if (count >= candidates.size()) return nullptr;
            Candidate& entry = candidates[count++];
            entry.key = key;
            entry.provider = provider;
            entry.host = host;
            entry.session = session;
            entry.kind = kind;
            entry.title = title;
            entry.request_id = requestId;
            entry.request = attentionRequestKey(provider, session, requestId);
            return &entry;
        };
        if (state.approval.present) {
            add(state.approval.provider, state.approval.host_id.data(), state.approval.session_id.data(),
                AlertKind::Approval, state.approval.title.data(), state.approval.request_id.data());
        }
        if (state.question.present) {
            add(state.question.provider, state.question.host_id.data(), state.question.session_id.data(),
                AlertKind::Question, state.question.title.data(), state.question.request_id.data());
        }
        for (std::size_t i = 0; i < state.task_count && i < state.tasks.size(); ++i) {
            const TaskRow& task = state.tasks[i];
            const uint64_t key = attentionSessionKey(task.provider, task.session_id.data());
            Candidate* existing = nullptr;
            for (std::size_t c = 0; c < count; ++c) {
                if (candidates[c].key == key) existing = &candidates[c];
            }
            if (existing) {
                // The conversation title reads better than an operation name.
                if (!existing->task) {
                    existing->task = &task;
                    existing->title = task.title.data();
                }
                continue;
            }
            if (task.status != TaskStatus::Attention) continue;
            Candidate* entry = add(task.provider, task.host_id.data(), task.session_id.data(),
                                   kindFor(task.attention_kind), task.title.data(), nullptr);
            if (entry) entry->task = &task;
        }
        return count;
    }

    struct Slot {
        bool occupied = false;
        bool needing = false;
        uint8_t clear_count = 0;
        uint32_t clear_since = 0;
        uint32_t used = 0;
        uint32_t seen = 0;
        uint64_t key = 0;
        uint64_t request = 0;
    };

    static AlertKind kindFor(AttentionKind kind) { return alertKindForTask(kind); }

    template <std::size_t N>
    static void copyText(std::array<char, N>& destination, const char* source)
    {
        destination = {};
        if (!source) return;
        std::size_t length = std::strlen(source);
        if (length >= N) length = N - 1;
        std::memcpy(destination.data(), source, length);
    }

    static void fill(const Candidate& candidate, AttentionAlert& alert)
    {
        alert.valid = true;
        alert.kind = candidate.kind;
        alert.provider = candidate.provider;
        copyText(alert.host_id, candidate.host);
        copyText(alert.session_id, candidate.session);
        copyText(alert.title, candidate.title);
        copyText(alert.task_id, candidate.task ? candidate.task->id.data() : nullptr);
        copyText(alert.request_id, candidate.request_id);
    }

    Slot* find(uint64_t key)
    {
        for (Slot& slot : _slots) {
            if (slot.occupied && slot.key == key) return &slot;
        }
        return nullptr;
    }

    const Slot* find(uint64_t key) const
    {
        for (const Slot& slot : _slots) {
            if (slot.occupied && slot.key == key) return &slot;
        }
        return nullptr;
    }

    Slot* allocate(uint64_t key)
    {
        // Free slot, else the least recently seen idle one, else the oldest.
        Slot* victim = nullptr;
        for (Slot& slot : _slots) {
            if (!slot.occupied) { victim = &slot; break; }
        }
        if (!victim) {
            for (Slot& slot : _slots) {
                if (!slot.needing && (!victim || slot.used < victim->used)) victim = &slot;
            }
        }
        if (!victim) {
            for (Slot& slot : _slots) {
                if (!victim || slot.used < victim->used) victim = &slot;
            }
        }
        *victim = {};
        victim->occupied = true;
        victim->key = key;
        return victim;
    }

    static bool leftLongEnough(const Slot& slot, uint32_t now)
    {
        return slot.clear_count >= kClearConfirmations &&
               static_cast<uint32_t>(now - slot.clear_since) >= kClearMs;
    }

    void confirmAbsences(uint32_t now)
    {
        for (Slot& slot : _slots) {
            if (!slot.occupied || !slot.needing || slot.seen == _clock) continue;
            if (slot.clear_count == 0) slot.clear_since = now;
            if (slot.clear_count < 255) ++slot.clear_count;
            if (leftLongEnough(slot, now)) {
                slot.needing = false;
                slot.request = 0;
            }
        }
    }

    bool settled(uint64_t request) const
    {
        if (request == 0) return false;
        for (uint64_t entry : _settled) {
            if (entry == request) return true;
        }
        return false;
    }

    std::array<Slot, kSlots> _slots = {};
    std::array<uint64_t, kSettledRequests> _settled = {};
    std::size_t _settled_next = 0;
    uint32_t _clock = 0;
    bool _have_snapshot = false;
};

/** Where the reminder can surface on this tick. */
enum class ReminderSurface : uint8_t {
    /** VibeCoding in front on an ordinary screen. */
    Foreground,
    /**
     * VibeCoding in front on a screen that must not be covered - dictation,
     * pairing, or an Approval/Question decision: stay silent, deliver later.
     */
    Voice,
    /** Another app is in front; VibeCoding only sees onSleeping(). */
    Background,
};

/**
 * Open: take the whole screen - the Approval or Question page itself (or a
 * short loading page while the request trails its task row). Notify: ring
 * only; the session waits in the inbox. Banner: passive, another app's screen.
 */
enum class ReminderAction : uint8_t { None, Open, Banner, Notify };

struct ReminderStep {
    ReminderAction action = ReminderAction::None;
    /** Play the chime and vibrate with this action. */
    bool ring = false;
};

/**
 * Holds the one unhandled reminder and decides how it surfaces. Only an
 * approval or a question takes the screen; anything else rings and goes to
 * the inbox, but stays held so the request arriving after it (an approval
 * trailing a bare "needs you") still opens, silently. A Voice screen defers
 * everything; leaving it delivers the ring late. A background ring shows a
 * passive banner and keeps a decision page for when VibeCoding is next opened,
 * without ringing a second time.
 */
class ReminderPresenter {
public:
    void raise(const AttentionAlert& alert)
    {
        _pending = alert;
        _ring_due = true;
        _open_due = alertTakesScreen(alert.kind);
    }

    ReminderStep step(ReminderSurface surface)
    {
        ReminderStep result;
        if (!_pending.valid) return result;
        switch (surface) {
            case ReminderSurface::Voice:
                return result;
            case ReminderSurface::Foreground:
                if (_open_due) {
                    result.action = ReminderAction::Open;
                    result.ring = _ring_due;
                    _open_due = false;
                    _ring_due = false;
                } else if (_ring_due) {
                    result.action = ReminderAction::Notify;
                    result.ring = true;
                    _ring_due = false;
                }
                return result;
            case ReminderSurface::Background:
                if (!_ring_due) return result;
                result.action = ReminderAction::Banner;
                result.ring = true;
                _ring_due = false;
                return result;
        }
        return result;
    }

    /**
     * The prompt caught up with its task row: refine the pending reminder
     * silently. A reminder that only rang becomes one to open once it turns
     * out to be a decision the Watch can make.
     */
    bool upgradePending(const WatchBridgeState& state)
    {
        const bool tookScreen = alertTakesScreen(_pending.kind);
        if (!AttentionReminderPolicy::upgrade(state, _pending)) return false;
        if (!tookScreen && alertTakesScreen(_pending.kind)) _open_due = true;
        return true;
    }

    /** Re-entering VibeCoding: a decision not yet shown opens then, silently. */
    void reopen()
    {
        if (_pending.valid && alertTakesScreen(_pending.kind)) _open_due = true;
    }

    /** Shown, closed or gone stale: the reminder is handled and not shown again. */
    void clear() { _pending = {}; _ring_due = false; _open_due = false; }

    const AttentionAlert& pending() const { return _pending; }

private:
    AttentionAlert _pending = {};
    bool _ring_due = false;
    bool _open_due = false;
};

}  // namespace vibecoding
