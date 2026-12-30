/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"

namespace vibecoding {

enum class ApprovalUiSurface { Home, Tasks, Settings, Notifications, Recording, Review, Other, Approval };
enum class ApprovalUiTransition { None, Show, Dismiss };

// Only UI bookkeeping: observing/transitioning can never queue a decision or
// touch capture, upload, delivery, provider selection or the frozen voice target.
class WatchApprovalUiPolicy {
public:
    void observe(const ApprovalPrompt& prompt, uint32_t leaseEpoch, uint32_t now = 0)
    {
        _pending = request(prompt, leaseEpoch);
        // A queued command is not proof of upstream approval. If a later signed
        // snapshot still carries this exact pending prompt, allow another fresh
        // manual decision after a conservative delay. This never resends a command.
        if (same(_pending, _submitted) &&
            static_cast<uint32_t>(now - _submitted_at) >= 10000U) {
            _submitted = {};
        }
    }

    void hide() { _shown = {}; } // App re-entry must retain the submitted latch.

    // An arriving request takes over the screen through the app's reminder (or
    // a task row), which opens it through open(). Only the Approval screen
    // itself is kept current here - refreshed in place, or dismissed once the
    // request is gone or already answered.
    ApprovalUiTransition transition(ApprovalUiSurface surface, bool inputIdle)
    {
        // A release from the old page must finish there, never on Approve.
        if (!inputIdle || surface != ApprovalUiSurface::Approval) return ApprovalUiTransition::None;
        if (!_pending.valid || sameRequest(_pending, _submitted)) {
            hide();
            return ApprovalUiTransition::Dismiss;
        }
        if (same(_pending, _shown)) return ApprovalUiTransition::None;
        _shown = _pending;
        return ApprovalUiTransition::Show;
    }

    /** Explicit View: true when the pending request can be shown for a decision. */
    bool open()
    {
        if (!_pending.valid || sameRequest(_pending, _submitted)) return false;
        _shown = _pending;
        return true;
    }

    /**
     * Leaving the Approval screen without deciding. The request stays pending
     * upstream, but must not pop back up by itself; only an explicit View
     * shows it again.
     */
    void defer()
    {
        if (_shown.valid && !sameRequest(_shown, _submitted)) _deferred = _shown;
        hide();
    }

    bool isDeferred(const ApprovalPrompt& prompt, uint32_t leaseEpoch) const
    {
        return sameRequest(request(prompt, leaseEpoch), _deferred);
    }

    bool isSubmitted(const ApprovalPrompt& prompt, uint32_t leaseEpoch) const
    {
        return sameRequest(request(prompt, leaseEpoch), _submitted);
    }

    bool canAct(const ApprovalPrompt& latest, uint32_t leaseEpoch) const
    {
        return same(_shown, _pending) && same(_shown, request(latest, leaseEpoch)) &&
               !sameRequest(_shown, _submitted);
    }

    void commandQueued(uint32_t now = 0) { _submitted = _shown; _submitted_at = now; }

private:
    struct Request {
        bool valid = false;
        uint32_t lease_epoch = 0;
        ProviderId provider = ProviderId::Codex;
        std::array<char, 97> host_id = {};
        std::array<char, 257> session_id = {};
        std::array<char, 161> request_id = {};
        std::array<char, 161> turn_id = {};
        std::array<char, 161> title = {};
        std::array<char, 513> detail = {};
        bool allow_approve_all = false;
    };

    static Request request(const ApprovalPrompt& prompt, uint32_t leaseEpoch)
    {
        Request result;
        result.valid = prompt.present && leaseEpoch != 0 && prompt.host_id[0] != '\0' &&
                       prompt.session_id[0] != '\0' && prompt.request_id[0] != '\0';
        result.lease_epoch = leaseEpoch;
        result.provider = prompt.provider;
        result.host_id = prompt.host_id;
        result.session_id = prompt.session_id;
        result.request_id = prompt.request_id;
        result.turn_id = prompt.turn_id;
        result.title = prompt.title;
        result.detail = prompt.detail;
        result.allow_approve_all = prompt.allow_approve_all;
        return result;
    }

    static bool sameRequest(const Request& a, const Request& b)
    {
        return a.valid && b.valid && a.provider == b.provider &&
               a.host_id == b.host_id && a.session_id == b.session_id && a.request_id == b.request_id;
    }

    static bool same(const Request& a, const Request& b)
    {
        return sameRequest(a, b) && a.lease_epoch == b.lease_epoch &&
               a.turn_id == b.turn_id && a.title == b.title && a.detail == b.detail &&
               a.allow_approve_all == b.allow_approve_all;
    }

    Request _pending;
    Request _shown;
    Request _submitted;
    Request _deferred;
    uint32_t _submitted_at = 0;
};

} // namespace vibecoding
