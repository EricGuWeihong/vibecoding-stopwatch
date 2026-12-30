/*
 * Host-side tests for the "needs you" reminder latch, the reminder presenter,
 * the question wizard and the approval screen policy.
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_approval_ui_policy.h"
#include "apps/app_vibe_coding/watch_attention_policy.h"
#include "apps/app_vibe_coding/watch_notification_inbox.h"
#include "apps/app_vibe_coding/watch_optimistic_clear.h"
#include "apps/app_vibe_coding/watch_question_wizard.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <memory>

using namespace vibecoding;

namespace {

template <std::size_t N>
void setText(std::array<char, N>& destination, const char* text)
{
    destination = {};
    std::snprintf(destination.data(), N, "%s", text);
}

void addTask(WatchBridgeState& state, ProviderId provider, const char* session, TaskStatus status,
             AttentionKind kind = AttentionKind::None, const char* title = "title")
{
    TaskRow& task = state.tasks[state.task_count++];
    task = {};
    task.provider = provider;
    setText(task.id, session);
    setText(task.host_id, "pc");
    setText(task.session_id, session);
    setText(task.title, title);
    task.status = status;
    task.attention_kind = kind;
}

std::unique_ptr<WatchBridgeState> emptyState()
{
    auto state = std::make_unique<WatchBridgeState>();
    initializeOfflineWatchBridgeState(*state);
    state->has_verified_snapshot = true;
    state->controller_lease_epoch = 3;
    return state;
}

void setApproval(WatchBridgeState& state, const char* session, const char* request)
{
    state.approval = {};
    state.approval.present = true;
    state.approval.provider = ProviderId::Codex;
    setText(state.approval.host_id, "pc");
    setText(state.approval.session_id, session);
    setText(state.approval.request_id, request);
    setText(state.approval.title, "Run tests");
    setText(state.approval.detail, "npm test");
}

void reminderLatch()
{
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    uint32_t now = 1000;

    // Nothing waiting: no alert.
    auto idle = emptyState();
    addTask(*idle, ProviderId::Dsh, "a", TaskStatus::Running);
    assert(!policy.observe(*idle, now, alert));
    assert(!alert.valid);

    // Offline/unverified states are never observations.
    auto offline = std::make_unique<WatchBridgeState>();
    initializeOfflineWatchBridgeState(*offline);
    assert(!policy.observe(*offline, now, alert));

    // Entering: one alert, with kind, title and task id.
    auto waiting = emptyState();
    addTask(*waiting, ProviderId::Dsh, "a", TaskStatus::Attention, AttentionKind::Input, "会话A");
    now += 1000;
    assert(policy.observe(*waiting, now, alert));
    assert(alert.valid && alert.kind == AlertKind::Input && alert.provider == ProviderId::Dsh);
    assert(std::strcmp(alert.session_id.data(), "a") == 0 && std::strcmp(alert.title.data(), "会话A") == 0);
    assert(std::strcmp(alert.task_id.data(), "a") == 0 && alert.request_id[0] == '\0');
    assert(AttentionReminderPolicy::stillWaiting(*waiting, alert));
    assert(!AttentionReminderPolicy::stillWaiting(*idle, alert));

    // Still waiting: silent, however many snapshots arrive.
    for (int i = 0; i < 5; ++i) {
        now += 3000;
        assert(!policy.observe(*waiting, now, alert));
    }

    // A glitch snapshot (one, or two within 10 s) is not leaving.
    now += 1000;
    assert(!policy.observe(*idle, now, alert));
    now += 1000;
    assert(!policy.observe(*waiting, now, alert));
    now += 1000;
    assert(!policy.observe(*idle, now, alert));
    now += 4000;
    assert(!policy.observe(*idle, now, alert));
    assert(policy.latched(ProviderId::Dsh, "a"));
    now += 1000;
    assert(!policy.observe(*waiting, now, alert));

    // Long enough but only one snapshot: still latched.
    now += 1000;
    assert(!policy.observe(*idle, now, alert));
    now += 60000;
    assert(policy.latched(ProviderId::Dsh, "a"));
    // Second snapshot after >= 10 s: left. Re-entering alerts again.
    assert(!policy.observe(*idle, now, alert));
    assert(!policy.latched(ProviderId::Dsh, "a"));
    now += 1000;
    assert(policy.observe(*waiting, now, alert));
    assert(alert.kind == AlertKind::Input);

    // Generic attention (older Bridge, no kind) still counts as waiting.
    auto generic = emptyState();
    addTask(*generic, ProviderId::Codex, "g", TaskStatus::Attention);
    AttentionReminderPolicy fresh;
    assert(fresh.observe(*generic, now, alert));
    assert(alert.kind == AlertKind::Generic);
}

void reminderStartupAndPriority()
{
    // At boot several sessions are already waiting: one alert, the approval first.
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    auto state = emptyState();
    addTask(*state, ProviderId::Dsh, "newest", TaskStatus::Attention, AttentionKind::Input);
    addTask(*state, ProviderId::Codex, "approve-me", TaskStatus::Running, AttentionKind::None, "Thread title");
    addTask(*state, ProviderId::Claude, "older", TaskStatus::Attention, AttentionKind::Input);
    setApproval(*state, "approve-me", "req-1");
    assert(policy.observe(*state, 100, alert));
    assert(alert.kind == AlertKind::Approval);
    assert(std::strcmp(alert.session_id.data(), "approve-me") == 0);
    // The conversation title wins over the approval's operation title.
    assert(std::strcmp(alert.title.data(), "Thread title") == 0);
    assert(std::strcmp(alert.request_id.data(), "req-1") == 0);
    assert(std::strcmp(alert.task_id.data(), "approve-me") == 0);
    // All three are latched; nothing more rings.
    assert(policy.latched(ProviderId::Dsh, "newest") && policy.latched(ProviderId::Claude, "older"));
    assert(!policy.observe(*state, 2000, alert));

    // Without an approval, the newest task (first row) is named.
    AttentionReminderPolicy second;
    auto tasksOnly = emptyState();
    addTask(*tasksOnly, ProviderId::Dsh, "newest", TaskStatus::Attention, AttentionKind::Input);
    addTask(*tasksOnly, ProviderId::Claude, "older", TaskStatus::Attention, AttentionKind::Input);
    assert(second.observe(*tasksOnly, 100, alert));
    assert(std::strcmp(alert.session_id.data(), "newest") == 0 && alert.kind == AlertKind::Input);

    // A question names its own session even without a task row.
    AttentionReminderPolicy third;
    auto asked = emptyState();
    asked->question.present = true;
    asked->question.provider = ProviderId::Dsh;
    setText(asked->question.host_id, "pc");
    setText(asked->question.session_id, "q-session");
    setText(asked->question.request_id, "q-1");
    setText(asked->question.title, "问题会话");
    assert(third.observe(*asked, 100, alert));
    assert(alert.kind == AlertKind::Question && alert.task_id[0] == '\0');
    assert(std::strcmp(alert.title.data(), "问题会话") == 0);
}

void reminderNewRequestAndSettled()
{
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    auto state = emptyState();
    addTask(*state, ProviderId::Codex, "s", TaskStatus::Attention, AttentionKind::Approval);
    setApproval(*state, "s", "req-1");
    assert(policy.observe(*state, 100, alert));
    // The same request waiting: silent. The approval briefly missing: silent.
    assert(!policy.observe(*state, 1100, alert));
    auto withoutPrompt = emptyState();
    addTask(*withoutPrompt, ProviderId::Codex, "s", TaskStatus::Attention, AttentionKind::Approval);
    assert(!policy.observe(*withoutPrompt, 2100, alert));
    assert(!policy.observe(*state, 3100, alert));
    // A different request in the still-waiting session is new: alert.
    setApproval(*state, "s", "req-2");
    assert(policy.observe(*state, 4100, alert));
    assert(std::strcmp(alert.request_id.data(), "req-2") == 0);

    // A request the wearer deferred or answered never alerts by itself again.
    policy.settleRequest(ProviderId::Codex, "s", "req-3");
    assert(policy.isSettled(ProviderId::Codex, "s", "req-3"));
    assert(!policy.isSettled(ProviderId::Codex, "s", "req-2"));
    setApproval(*state, "s", "req-3");
    assert(!policy.observe(*state, 5100, alert));
    auto idle = emptyState();
    assert(!policy.observe(*idle, 6100, alert));
    assert(!policy.observe(*idle, 17000, alert));
    assert(!policy.latched(ProviderId::Codex, "s"));
    assert(!policy.observe(*state, 18000, alert));
}

void reminderLru()
{
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    char name[8] = {};
    // Seventeen distinct sessions each enter once; the table holds 16 and evicts
    // the stalest idle one, never a waiting one.
    uint32_t now = 0;
    for (int i = 0; i < 17; ++i) {
        auto state = emptyState();
        std::snprintf(name, sizeof(name), "s%d", i);
        addTask(*state, ProviderId::Dsh, name, TaskStatus::Attention, AttentionKind::Input);
        now += 1000;
        assert(policy.observe(*state, now, alert));
        assert(std::strcmp(alert.session_id.data(), name) == 0);
        // Each leaves (two snapshots, >= 10 s) before the next arrives.
        auto idle = emptyState();
        now += 1000;
        policy.observe(*idle, now, alert);
        now += 11000;
        policy.observe(*idle, now, alert);
        assert(!policy.latched(ProviderId::Dsh, name));
    }
    // Every session one snapshot can name (16 tasks + approval + question) fits
    // at once: all of them waiting, snapshot after snapshot, ring exactly once.
    {
        static_assert(AttentionReminderPolicy::kSlots >= kMaxTasks + 2);
        AttentionReminderPolicy many;
        auto crowd = emptyState();
        for (int i = 0; i < 16; ++i) {
            std::snprintf(name, sizeof(name), "t%d", i);
            addTask(*crowd, ProviderId::Dsh, name, TaskStatus::Attention, AttentionKind::Input);
        }
        setApproval(*crowd, "approval-only", "req-a");
        crowd->question.present = true;
        crowd->question.provider = ProviderId::Dsh;
        setText(crowd->question.host_id, "pc");
        setText(crowd->question.session_id, "question-only");
        setText(crowd->question.request_id, "q-a");
        assert(many.observe(*crowd, 100, alert));
        for (int round = 1; round < 20; ++round) {
            assert(!many.observe(*crowd, 100 + static_cast<uint32_t>(round) * 2000, alert));
        }
        assert(many.latched(ProviderId::Codex, "approval-only") && many.latched(ProviderId::Dsh, "question-only"));
    }
    // Sixteen sessions waiting, then a different one: it alerts and is tracked.
    AttentionReminderPolicy full;
    auto crowded = emptyState();
    for (int i = 0; i < 16; ++i) {
        std::snprintf(name, sizeof(name), "w%d", i);
        addTask(*crowded, ProviderId::Dsh, name, TaskStatus::Attention, AttentionKind::Input);
    }
    assert(full.observe(*crowded, 100, alert));
    for (int i = 0; i < 16; ++i) {
        std::snprintf(name, sizeof(name), "w%d", i);
        assert(full.latched(ProviderId::Dsh, name));
    }
    auto extra = emptyState();
    addTask(*extra, ProviderId::Dsh, "w16", TaskStatus::Attention, AttentionKind::Input);
    assert(full.observe(*extra, 200, alert));
    assert(full.latched(ProviderId::Dsh, "w16"));
}

void promptTrailsTaskRow()
{
    // The Bridge sends the task row (attentionKind=question) one snapshot before
    // the root question. One ring; the pending reminder is upgraded silently.
    AttentionReminderPolicy policy;
    ReminderPresenter presenter;
    AttentionAlert alert;
    auto rowOnly = emptyState();
    addTask(*rowOnly, ProviderId::Dsh, "s", TaskStatus::Attention, AttentionKind::Question, "会话");
    assert(policy.observe(*rowOnly, 100, alert));
    assert(alert.kind == AlertKind::Question && alert.request_id[0] == '\0');
    presenter.raise(alert);
    ReminderStep step = presenter.step(ReminderSurface::Foreground);
    assert(step.action == ReminderAction::Open && step.ring);

    auto withPrompt = emptyState();
    addTask(*withPrompt, ProviderId::Dsh, "s", TaskStatus::Attention, AttentionKind::Question, "会话");
    withPrompt->question.present = true;
    withPrompt->question.provider = ProviderId::Dsh;
    setText(withPrompt->question.host_id, "pc");
    setText(withPrompt->question.session_id, "s");
    setText(withPrompt->question.request_id, "q-1");
    assert(!policy.observe(*withPrompt, 1100, alert));  // 0 -> R: no second ring
    assert(presenter.upgradePending(*withPrompt));
    assert(presenter.pending().kind == AlertKind::Question);
    assert(std::strcmp(presenter.pending().request_id.data(), "q-1") == 0);
    assert(!presenter.upgradePending(*withPrompt));  // idempotent
    assert(presenter.step(ReminderSurface::Foreground).action == ReminderAction::None);
    assert(!policy.observe(*withPrompt, 2100, alert));
    // R1 -> R2: a genuinely new question rings again.
    setText(withPrompt->question.request_id, "q-2");
    assert(policy.observe(*withPrompt, 3100, alert));
    assert(std::strcmp(alert.request_id.data(), "q-2") == 0);
    // An upgrade never rewrites a reminder that already names another request.
    AttentionAlert named = alert;
    setText(withPrompt->question.request_id, "q-3");
    assert(!AttentionReminderPolicy::upgrade(*withPrompt, named));

    // Same for an approval trailing a generic (older Bridge) attention row.
    AttentionReminderPolicy second;
    auto generic = emptyState();
    addTask(*generic, ProviderId::Codex, "a", TaskStatus::Attention);
    assert(second.observe(*generic, 100, alert));
    assert(alert.kind == AlertKind::Generic);
    setApproval(*generic, "a", "req-1");
    AttentionAlert upgraded = alert;
    assert(!second.observe(*generic, 1100, alert));
    assert(AttentionReminderPolicy::upgrade(*generic, upgraded));
    assert(upgraded.kind == AlertKind::Approval && std::strcmp(upgraded.request_id.data(), "req-1") == 0);
    setApproval(*generic, "a", "req-2");
    assert(second.observe(*generic, 2100, alert));
}

void unchangedConfirmsAbsence()
{
    // A Bridge that answers "unchanged" sends no new snapshot after the session
    // stops waiting; its answers must still count toward leaving.
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    auto waiting = emptyState();
    addTask(*waiting, ProviderId::Dsh, "s", TaskStatus::Attention, AttentionKind::Input);
    auto idle = emptyState();
    addTask(*idle, ProviderId::Dsh, "s", TaskStatus::Running);
    assert(policy.observe(*waiting, 0, alert));
    assert(!policy.observe(*idle, 1000, alert));        // 1st confirmation
    policy.observeUnchanged(5000);                       // 2nd, but only 4 s
    assert(policy.latched(ProviderId::Dsh, "s"));
    policy.observeUnchanged(11000);                      // 3rd, 10 s: left
    assert(!policy.latched(ProviderId::Dsh, "s"));
    assert(policy.observe(*waiting, 12000, alert));      // back: rings again

    // A single absent snapshot plus a long silence is not enough...
    AttentionReminderPolicy glitch;
    assert(glitch.observe(*waiting, 0, alert));
    assert(!glitch.observe(*idle, 1000, alert));
    assert(!glitch.observe(*waiting, 60000, alert));     // one confirmation only
    // ...but two confirmations, then a late return, are judged at re-entry.
    assert(!glitch.observe(*idle, 61000, alert));
    glitch.observeUnchanged(64000);                      // 2 confirmations, 3 s
    assert(glitch.latched(ProviderId::Dsh, "s"));
    assert(glitch.observe(*waiting, 90000, alert));      // absent 29 s by now: a new episode

    // Unchanged answers after an offline state confirm nothing.
    AttentionReminderPolicy offline;
    assert(offline.observe(*waiting, 0, alert));
    assert(!offline.observe(*idle, 1000, alert));
    auto unverified = std::make_unique<WatchBridgeState>();
    initializeOfflineWatchBridgeState(*unverified);
    assert(!offline.observe(*unverified, 2000, alert));
    offline.observeUnchanged(20000);
    offline.observeUnchanged(30000);
    assert(offline.latched(ProviderId::Dsh, "s"));
    // A fresh observer that never saw a snapshot ignores them too.
    AttentionReminderPolicy blank;
    blank.observeUnchanged(1000);
}

void waitingSessions()
{
    // The full-screen reminder's right shoulder steps through every session
    // still waiting, in snapshot order (approval, question, task rows).
    auto state = emptyState();
    assert(AttentionReminderPolicy::waitingCount(*state) == 0);
    AttentionAlert none;
    AttentionAlert next;
    assert(!AttentionReminderPolicy::nextWaiting(*state, none, next) && !next.valid);

    addTask(*state, ProviderId::Dsh, "r1", TaskStatus::Attention, AttentionKind::Input, "回复一");
    addTask(*state, ProviderId::Dsh, "busy", TaskStatus::Running);
    assert(AttentionReminderPolicy::waitingCount(*state) == 1);
    // Only one: nothing to step to, from it or from a stale one.
    AttentionAlert first;
    assert(AttentionReminderPolicy::nextWaiting(*state, none, first));
    assert(std::strcmp(first.session_id.data(), "r1") == 0 && first.kind == AlertKind::Input);
    assert(std::strcmp(first.title.data(), "回复一") == 0 && std::strcmp(first.task_id.data(), "r1") == 0);
    assert(!AttentionReminderPolicy::nextWaiting(*state, first, next));

    addTask(*state, ProviderId::Claude, "i2", TaskStatus::Attention, AttentionKind::Input);
    setApproval(*state, "a0", "req-1");
    assert(AttentionReminderPolicy::waitingCount(*state) == 3);
    assert(AttentionReminderPolicy::nextWaiting(*state, first, next));
    assert(std::strcmp(next.session_id.data(), "i2") == 0 && next.kind == AlertKind::Input);
    AttentionAlert wrapped;
    assert(AttentionReminderPolicy::nextWaiting(*state, next, wrapped));
    assert(std::strcmp(wrapped.session_id.data(), "a0") == 0 && wrapped.kind == AlertKind::Approval);
    assert(std::strcmp(wrapped.request_id.data(), "req-1") == 0);
    assert(AttentionReminderPolicy::nextWaiting(*state, wrapped, next));
    assert(std::strcmp(next.session_id.data(), "r1") == 0);
    // A session that stopped waiting starts again from the first.
    AttentionAlert gone = first;
    setText(gone.session_id, "left");
    assert(AttentionReminderPolicy::nextWaiting(*state, gone, next));
    assert(std::strcmp(next.session_id.data(), "a0") == 0);
    // Unverified data names nobody.
    state->has_verified_snapshot = false;
    assert(AttentionReminderPolicy::waitingCount(*state) == 0);
    assert(!AttentionReminderPolicy::nextWaiting(*state, first, next));
}
void presenter()
{
    AttentionAlert alert;
    alert.valid = true;
    alert.kind = AlertKind::Approval;

    // Foreground: opens once with a ring, then nothing.
    ReminderPresenter p;
    assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
    p.raise(alert);
    ReminderStep s = p.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && s.ring);
    assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
    p.clear();
    assert(!p.pending().valid);

    // Voice: silent until leaving, then the ring is delivered late.
    p.raise(alert);
    for (int i = 0; i < 3; ++i) assert(p.step(ReminderSurface::Voice).action == ReminderAction::None);
    s = p.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && s.ring);
    p.clear();

    // Background: banner with ring once; returning opens the page silently.
    p.raise(alert);
    s = p.step(ReminderSurface::Background);
    assert(s.action == ReminderAction::Banner && s.ring);
    assert(p.step(ReminderSurface::Background).action == ReminderAction::None);
    s = p.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && !s.ring);

    // A reminder not yet handled opens again on re-entry, silently; a handled one does not.
    p.reopen();
    s = p.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && !s.ring);
    p.clear();
    p.reopen();
    assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
}

void presenterRouting()
{
    // Decisions take the screen; inputs, errors, finished runs and bare waits only ring.
    assert(alertTakesScreen(AlertKind::Approval) && alertTakesScreen(AlertKind::Question));
    assert(!alertTakesScreen(AlertKind::Input) && !alertTakesScreen(AlertKind::Error) &&
           !alertTakesScreen(AlertKind::Completed) && !alertTakesScreen(AlertKind::Generic));
    assert(reminderVibrateMs(AlertKind::Question) == 120 && reminderVibrateMs(AlertKind::Input) == 70);
    assert(reminderVibrateMs(AlertKind::Generic) == 70 && reminderVibrateMs(AlertKind::Error) == 120);
    // A finished run: no note, one light buzz.
    assert(!reminderChimes(AlertKind::Completed) && reminderVibrateMs(AlertKind::Completed) >= 40 &&
           reminderVibrateMs(AlertKind::Completed) <= 60);
    for (AlertKind kind : {AlertKind::Approval, AlertKind::Question, AlertKind::Input, AlertKind::Error,
                           AlertKind::Generic}) {
        assert(reminderChimes(kind));
    }

    for (AlertKind kind : {AlertKind::Input, AlertKind::Error, AlertKind::Completed, AlertKind::Generic}) {
        AttentionAlert alert;
        alert.valid = true;
        alert.kind = kind;
        ReminderPresenter p;
        p.raise(alert);
        // Busy screens defer even the ring.
        assert(p.step(ReminderSurface::Voice).action == ReminderAction::None);
        ReminderStep s = p.step(ReminderSurface::Foreground);
        assert(s.action == ReminderAction::Notify && s.ring);
        // Once: never opens, never rings again, and re-entry does not open it.
        assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
        p.reopen();
        assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
        assert(p.step(ReminderSurface::Background).action == ReminderAction::None);
        // Still held for an upgrade.
        assert(p.pending().valid);

        // In another app: banner and ring, and nothing on return.
        ReminderPresenter q;
        q.raise(alert);
        s = q.step(ReminderSurface::Background);
        assert(s.action == ReminderAction::Banner && s.ring);
        q.reopen();
        assert(q.step(ReminderSurface::Foreground).action == ReminderAction::None);
    }

    // A bare "needs you" whose approval arrives a snapshot later: rang once
    // as a notification, then the approval opens - silently.
    auto state = emptyState();
    addTask(*state, ProviderId::Codex, "s", TaskStatus::Attention);
    AttentionAlert alert;
    alert.valid = true;
    alert.kind = AlertKind::Generic;
    alert.provider = ProviderId::Codex;
    setText(alert.session_id, "s");
    ReminderPresenter p;
    p.raise(alert);
    assert(p.step(ReminderSurface::Foreground).action == ReminderAction::Notify);
    assert(!p.upgradePending(*state));
    assert(p.step(ReminderSurface::Foreground).action == ReminderAction::None);
    setApproval(*state, "s", "req-9");
    assert(p.upgradePending(*state) && p.pending().kind == AlertKind::Approval);
    ReminderStep s = p.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && !s.ring);

    // Upgraded while busy: still opens later, once.
    ReminderPresenter busy;
    AttentionAlert reply = alert;
    reply.kind = AlertKind::Input;
    busy.raise(reply);
    assert(busy.step(ReminderSurface::Foreground).action == ReminderAction::Notify);
    assert(busy.upgradePending(*state));
    assert(busy.step(ReminderSurface::Voice).action == ReminderAction::None);
    assert(busy.step(ReminderSurface::Foreground).action == ReminderAction::Open);
    assert(busy.step(ReminderSurface::Foreground).action == ReminderAction::None);

    // A question with its prompt still trailing still takes the screen (loading page).
    ReminderPresenter trailing;
    AttentionAlert question = alert;
    question.kind = AlertKind::Question;
    trailing.raise(question);
    s = trailing.step(ReminderSurface::Foreground);
    assert(s.action == ReminderAction::Open && s.ring);
}

void isoTime()
{
    int64_t seconds = 0;
    assert(parseIsoSeconds("1970-01-01T00:00:00Z", seconds) && seconds == 0);
    assert(parseIsoSeconds("2026-12-13T10:47:03.123Z", seconds) && seconds == 1797158823);
    assert(parseIsoSeconds("2026-12-13T18:47:03+08:00", seconds) && seconds == 1797158823);
    assert(parseIsoSeconds("2024-02-29T00:00:00Z", seconds) && seconds == 1709164800);
    for (const char* bad : {"", "2026-12-13", "2026-12-13T10:47:03", "2026-13-01T00:00:00Z",
                            "2026-12-13T10:47:03Zjunk", "2026-12-13T10:47:03.Z", "not a date"}) {
        assert(!parseIsoSeconds(bad, seconds));
    }
    assert(!parseIsoSeconds(nullptr, seconds));

    char text[8] = {};
    formatAge(-1, text, sizeof(text));
    assert(text[0] == '\0');
    formatAge(59, text, sizeof(text));
    assert(std::strcmp(text, "now") == 0);
    formatAge(300, text, sizeof(text));
    assert(std::strcmp(text, "5m") == 0);
    formatAge(3 * 3600 + 5, text, sizeof(text));
    assert(std::strcmp(text, "3h") == 0);
    formatAge(2 * 86400, text, sizeof(text));
    assert(std::strcmp(text, "2d") == 0);
}

void inbox()
{
    auto state = emptyState();
    PendingList list;
    collectPending(*state, list);
    assert(list.count == 0);

    setText(state->generated_at, "2026-12-13T10:47:03Z");
    addTask(*state, ProviderId::Dsh, "r", TaskStatus::Attention, AttentionKind::Input, "回复");
    state->tasks[0].updated_s = 1797158823 - 300;
    addTask(*state, ProviderId::Codex, "busy", TaskStatus::Running);
    addTask(*state, ProviderId::Codex, "a", TaskStatus::Running, AttentionKind::None, "审批会话");
    state->tasks[2].updated_s = 1797158823 - 7200;
    addTask(*state, ProviderId::Claude, "i", TaskStatus::Attention, AttentionKind::Input);
    addTask(*state, ProviderId::Dsh, "g", TaskStatus::Attention);
    setApproval(*state, "a", "req-1");
    collectPending(*state, list);
    // Approval first, merged with its task row's title and age; then attention rows.
    assert(list.count == 4);
    assert(list.items[0].kind == AlertKind::Approval && std::strcmp(list.items[0].session, "a") == 0);
    assert(std::strcmp(list.items[0].title, "审批会话") == 0 && std::strcmp(list.items[0].task_id, "a") == 0);
    assert(std::strcmp(list.items[0].request_id, "req-1") == 0 && list.items[0].age_s == 7200);
    assert(list.items[1].kind == AlertKind::Input && list.items[1].age_s == 300);
    assert(list.items[1].request_id[0] == '\0');
    assert(list.items[2].kind == AlertKind::Input && list.items[2].age_s == -1);
    assert(list.items[3].kind == AlertKind::Generic);
    assert(list.items[1].key == attentionSessionKey(ProviderId::Dsh, "r"));

    // A question for the same session as the approval stays one row.
    state->question = {};
    state->question.present = true;
    state->question.provider = ProviderId::Codex;
    setText(state->question.session_id, "a");
    setText(state->question.request_id, "q-1");
    collectPending(*state, list);
    assert(list.count == 4 && list.items[0].kind == AlertKind::Approval);
    state->question = {};

    // Read: only replies/inputs/bare waits; decisions always count.
    PendingReadSet read;
    assert(unreadCount(list, read) == 4);
    read.markRead(list.items[0].key);
    read.markRead(list.items[1].key);
    assert(pendingUnread(list.items[0], read) && !pendingUnread(list.items[1], read));
    assert(unreadCount(list, read) == 3);
    // Leaving "needs you" (latch released) forgets the read mark.
    const uint64_t replyKey = list.items[1].key;
    read.prune([replyKey](uint64_t key) { return key != replyKey; });
    assert(!read.isRead(replyKey) && read.isRead(list.items[0].key));
    // Bounded: overflow replaces the oldest instead of failing.
    for (uint64_t key = 1; key <= kMaxPending + 3; ++key) read.markRead(key);
    assert(read.isRead(kMaxPending + 3));
    read.clear();
    assert(!read.isRead(kMaxPending + 3));

    // Unverified data lists nobody.
    state->has_verified_snapshot = false;
    collectPending(*state, list);
    assert(list.count == 0);

    // Paging: three rows a page, headings at each page top and where history starts.
    const auto actions = [](std::size_t count) {
        InboxLayout layout;
        for (std::size_t i = 0; i < count; ++i) layout.order[i] = static_cast<uint8_t>(i);
        layout.action = count;
        return layout;
    };
    assert(inboxPageCount(0, 0) == 1 && inboxPageCount(2, 1) == 1 && inboxPageCount(2, 2) == 2);
    std::array<InboxRow, kInboxRowsPerPage> rows = {};
    uint8_t page = 0;
    assert(inboxPage(page, actions(0), 0, rows) == 0);
    assert(inboxPage(page, actions(2), 1, rows) == 3);
    assert(rows[0].pending && rows[0].heading && rows[0].index == 0);
    assert(rows[1].pending && !rows[1].heading && rows[1].index == 1);
    assert(!rows[2].pending && rows[2].heading && rows[2].index == 0 && rows[2].section == InboxSection::Earlier);
    page = 1;
    assert(inboxPage(page, actions(4), 3, rows) == 3);
    assert(rows[0].pending && rows[0].heading && rows[0].index == 3);
    assert(!rows[1].pending && rows[1].heading && rows[1].index == 0);
    assert(!rows[2].pending && !rows[2].heading && rows[2].index == 1);
    page = 2;
    assert(inboxPage(page, actions(4), 3, rows) == 1 && !rows[0].pending && rows[0].heading && rows[0].index == 2);
    // A page the lists no longer reach goes back to the first.
    page = 5;
    assert(inboxPage(page, actions(1), 0, rows) == 1 && page == 0);
}

void statusTones()
{
    // Status, never source: the same kind is the same colour from any provider.
    assert(statusColor(StatusTone::Error) == 0xFF5353 && statusColor(StatusTone::Action) == 0xFF9F1C);
    assert(statusColor(StatusTone::Completed) == 0x25DF72 && statusColor(StatusTone::Info) == 0x4D9BFF);
    for (AlertKind kind : {AlertKind::Approval, AlertKind::Question, AlertKind::Input, AlertKind::Generic}) {
        assert(toneForAlert(kind) == StatusTone::Action);
    }
    assert(toneForAlert(AlertKind::Error) == StatusTone::Error);
    assert(toneForAlert(AlertKind::Completed) == StatusTone::Completed);

    // Task list dots: running blue, done green, a wait by its kind.
    assert(toneForTask(TaskStatus::Running, AttentionKind::None) == StatusTone::Info);
    assert(toneForTask(TaskStatus::Done, AttentionKind::None) == StatusTone::Completed);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::None) == StatusTone::Action);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::Approval) == StatusTone::Action);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::Question) == StatusTone::Action);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::Input) == StatusTone::Action);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::Error) == StatusTone::Error);
    assert(toneForTask(TaskStatus::Attention, AttentionKind::Completed) == StatusTone::Completed);

    // History: approved green, rejected and interrupted blue.
    assert(toneForHistory(NotificationAction::Approved) == StatusTone::Completed);
    assert(toneForHistory(NotificationAction::ApprovedAll) == StatusTone::Completed);
    assert(toneForHistory(NotificationAction::Rejected) == StatusTone::Info);
    assert(toneForHistory(NotificationAction::Interrupted) == StatusTone::Info);

    // The words; no "YOUR TURN" any more.
    assert(std::strcmp(alertStatusText(AlertKind::Approval), "APPROVAL") == 0);
    assert(std::strcmp(alertStatusText(AlertKind::Question), "QUESTION") == 0);
    assert(std::strcmp(alertStatusText(AlertKind::Input), "INPUT") == 0);
    assert(std::strcmp(alertStatusText(AlertKind::Error), "ERROR") == 0);
    assert(std::strcmp(alertStatusText(AlertKind::Completed), "COMPLETED") == 0);
    assert(alertKindForTask(AttentionKind::Completed) == AlertKind::Completed);
    assert(alertKindForTask(AttentionKind::Error) == AlertKind::Error);
}

void inboxSections()
{
    // Snapshot order mixes kinds; the inbox shows ACTION, then COMPLETED, then EARLIER.
    auto state = emptyState();
    addTask(*state, ProviderId::Dsh, "done1", TaskStatus::Attention, AttentionKind::Completed, "跑完一");
    addTask(*state, ProviderId::Codex, "err", TaskStatus::Attention, AttentionKind::Error, "失败");
    addTask(*state, ProviderId::Dsh, "done2", TaskStatus::Attention, AttentionKind::Completed, "跑完二");
    addTask(*state, ProviderId::Claude, "in", TaskStatus::Attention, AttentionKind::Input);
    addTask(*state, ProviderId::Dsh, "busy", TaskStatus::Running);
    PendingList list;
    collectPending(*state, list);
    assert(list.count == 4);
    PendingReadSet read;
    InboxLayout layout;
    layoutInbox(list, read, layout);
    assert(layout.action == 2 && layout.completed == 2 && layout.pending() == 4);
    assert(std::strcmp(list.items[layout.order[0]].session, "err") == 0);
    assert(std::strcmp(list.items[layout.order[1]].session, "in") == 0);
    assert(std::strcmp(list.items[layout.order[2]].session, "done1") == 0);
    assert(std::strcmp(list.items[layout.order[3]].session, "done2") == 0);
    // An error among the actions makes their count red.
    assert(actionSectionTone(list, layout) == StatusTone::Error);
    // Unread counts finished runs; the badge goes to the most urgent.
    assert(unreadCount(list, read) == 4 && unreadTone(list, read) == StatusTone::Error);

    // Pages: ACTION heading, then COMPLETED heading where it starts; the next page restarts with its section.
    std::array<InboxRow, kInboxRowsPerPage> rows = {};
    uint8_t page = 0;
    assert(inboxPage(page, layout, 2, rows) == 3);
    assert(rows[0].section == InboxSection::Action && rows[0].heading && rows[0].pending);
    assert(rows[1].section == InboxSection::Action && !rows[1].heading);
    assert(rows[2].section == InboxSection::Completed && rows[2].heading && rows[2].pending);
    assert(std::strcmp(list.items[rows[2].index].session, "done1") == 0);
    page = 1;
    assert(inboxPage(page, layout, 2, rows) == 3);
    assert(rows[0].section == InboxSection::Completed && rows[0].heading);
    assert(std::strcmp(list.items[rows[0].index].session, "done2") == 0);
    assert(rows[1].section == InboxSection::Earlier && rows[1].heading && !rows[1].pending && rows[1].index == 0);
    assert(rows[2].section == InboxSection::Earlier && !rows[2].heading && rows[2].index == 1);

    // A tap on a finished run only marks it seen: it leaves the inbox and the count.
    assert(tapOnlyMarksSeen(AlertKind::Completed));
    for (AlertKind kind : {AlertKind::Approval, AlertKind::Question, AlertKind::Input, AlertKind::Error,
                           AlertKind::Generic}) {
        assert(!tapOnlyMarksSeen(kind));
    }
    const PendingItem& done1 = list.items[layout.order[2]];
    read.markRead(done1.key);
    layoutInbox(list, read, layout);
    assert(layout.action == 2 && layout.completed == 1);
    assert(std::strcmp(list.items[layout.order[2]].session, "done2") == 0);
    assert(unreadCount(list, read) == 3);
    // An input or error brought forward stays listed (as read) but no longer counts.
    read.markRead(list.items[layout.order[0]].key);
    layoutInbox(list, read, layout);
    assert(layout.action == 2 && unreadCount(list, read) == 2);
    assert(unreadTone(list, read) == StatusTone::Action);
    read.markRead(list.items[layout.order[1]].key);
    assert(unreadCount(list, read) == 1 && unreadTone(list, read) == StatusTone::Completed);
    // The last finished run seen: nothing unread, and no COMPLETED section at all.
    read.markRead(list.items[layout.order[2]].key);
    layoutInbox(list, read, layout);
    assert(unreadCount(list, read) == 0 && layout.completed == 0);
    page = 0;
    assert(inboxPage(page, layout, 0, rows) == 2);
    assert(rows[0].section == InboxSection::Action && rows[1].section == InboxSection::Action);
    // Without an error the action count is orange.
    auto calm = emptyState();
    addTask(*calm, ProviderId::Dsh, "q", TaskStatus::Attention, AttentionKind::Question);
    collectPending(*calm, list);
    layoutInbox(list, read, layout);
    assert(actionSectionTone(list, layout) == StatusTone::Action);

    // Only finished runs unread: green; their alert does not take the screen and never chimes.
    AttentionReminderPolicy policy;
    AttentionAlert alert;
    auto finished = emptyState();
    addTask(*finished, ProviderId::Dsh, "f", TaskStatus::Attention, AttentionKind::Completed, "完成");
    assert(policy.observe(*finished, 100, alert) && alert.kind == AlertKind::Completed);
    ReminderPresenter presenter;
    presenter.raise(alert);
    const ReminderStep step = presenter.step(ReminderSurface::Foreground);
    assert(step.action == ReminderAction::Notify && step.ring && !reminderChimes(presenter.pending().kind));
    collectPending(*finished, list);
    PendingReadSet fresh;
    assert(unreadCount(list, fresh) == 1 && unreadTone(list, fresh) == StatusTone::Completed);
    // A finished run marked seen stays seen while its session stays latched, and is new again after.
    fresh.markRead(list.items[0].key);
    fresh.prune([&policy](uint64_t key) { return policy.latchedKey(key); });
    assert(fresh.isRead(list.items[0].key));
    auto idle = emptyState();
    policy.observe(*idle, 1000, alert);
    policy.observe(*idle, 12000, alert);
    fresh.prune([&policy](uint64_t key) { return policy.latchedKey(key); });
    assert(!fresh.isRead(list.items[0].key));
}

void wizard()
{
    QuestionPrompt prompt;
    prompt.present = true;
    prompt.answerable = true;
    setText(prompt.request_id, "q-1");
    prompt.item_count = 3;
    prompt.items[0].option_count = 2;
    prompt.items[0].default_mask = 0x1;
    prompt.items[1].option_count = 4;
    prompt.items[1].multi = true;
    prompt.items[2].option_count = 3;

    QuestionWizard w;
    assert(!w.active() && w.next() == WizardStep::None && w.back() == WizardStep::None);
    assert(w.begin(prompt));
    assert(w.matches(prompt) && w.count() == 3 && w.index() == 0);
    assert(w.selected(0) && !w.selected(1));
    // Single choice: tapping another moves the selection; tapping it again clears.
    assert(w.toggle(1) && w.selected(1) && !w.selected(0));
    assert(w.toggle(1) && !w.selected(1));
    assert(w.next() == WizardStep::NeedSelection && w.index() == 0);
    assert(!w.toggle(2));  // no such option
    assert(w.toggle(1));
    assert(w.back() == WizardStep::Close);
    assert(w.next() == WizardStep::Moved && w.index() == 1);
    // Multi: toggles independently.
    assert(w.next() == WizardStep::NeedSelection);
    w.toggle(0);
    w.toggle(3);
    w.toggle(0);
    w.toggle(2);
    assert(w.mask(1) == 0xC);
    assert(w.back() == WizardStep::Moved && w.index() == 0 && w.selected(1));
    assert(w.next() == WizardStep::Moved && w.index() == 1 && !w.isLast());
    assert(w.next() == WizardStep::Moved && w.index() == 2);
    assert(w.next() == WizardStep::NeedSelection);
    w.toggle(2);
    assert(w.isLast());
    assert(w.next() == WizardStep::Submit);

    DeviceCommand command;
    assert(w.fillAnswers(command));
    assert(command.answer_count == 3);
    assert(command.answer_masks[0] == 0x2 && command.answer_masks[1] == 0xC && command.answer_masks[2] == 0x4);
    assert(command.answer_masks[3] == 0);

    // A replaced or reshaped question no longer matches.
    QuestionPrompt other = prompt;
    setText(other.request_id, "q-2");
    assert(!w.matches(other));
    other = prompt;
    other.items[1].option_count = 3;
    assert(!w.matches(other));
    other = prompt;
    other.present = false;
    assert(!w.matches(other));

    // Not answerable on the Watch: no wizard.
    QuestionPrompt remote = prompt;
    remote.answerable = false;
    QuestionWizard none;
    assert(!none.begin(remote) && !none.fillAnswers(command));
}

void approvalScreen()
{
    auto state = emptyState();
    setApproval(*state, "s", "req-1");
    auto policy = std::make_unique<WatchApprovalUiPolicy>();
    policy->observe(state->approval, state->controller_lease_epoch, 0);
    // No surface other than Approval itself is ever taken over.
    for (ApprovalUiSurface surface : {ApprovalUiSurface::Home, ApprovalUiSurface::Tasks,
                                      ApprovalUiSurface::Settings, ApprovalUiSurface::Notifications,
                                      ApprovalUiSurface::Recording, ApprovalUiSurface::Review,
                                      ApprovalUiSurface::Other}) {
        assert(policy->transition(surface, true) == ApprovalUiTransition::None);
    }
    assert(!policy->canAct(state->approval, state->controller_lease_epoch));
    // Explicit View.
    assert(policy->open());
    assert(policy->canAct(state->approval, state->controller_lease_epoch));
    assert(policy->transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::None);
    // Leaving without a decision defers that request.
    policy->defer();
    assert(policy->isDeferred(state->approval, state->controller_lease_epoch));
    assert(!policy->canAct(state->approval, state->controller_lease_epoch));
    assert(policy->transition(ApprovalUiSurface::Home, true) == ApprovalUiTransition::None);
    // ...but View still opens it.
    assert(policy->open());
    policy->commandQueued(100);
    assert(policy->isSubmitted(state->approval, state->controller_lease_epoch));
    assert(policy->transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Dismiss);
    assert(!policy->open());
    // A different request is neither deferred nor submitted.
    setApproval(*state, "s", "req-2");
    assert(!policy->isDeferred(state->approval, state->controller_lease_epoch));
    policy->observe(state->approval, state->controller_lease_epoch, 200);
    assert(policy->open());
    // The request vanishing while on screen dismisses it.
    state->approval = {};
    policy->observe(state->approval, state->controller_lease_epoch, 300);
    assert(policy->transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Dismiss);
}

void optimisticClears()
{
    // A read mark sent as notice.read: restored when refused or never delivered,
    // kept when accepted, left alone while still queued.
    PendingReadSet read;
    NoticeReadTracker tracker;
    const uint64_t key = attentionSessionKey(ProviderId::Dsh, "done-1");
    read.markRead(key);
    tracker.begin(key, 7);
    assert(tracker.settle(CommandOutcome::Queued) == 0 && tracker.seq() == 7);
    assert(tracker.settle(CommandOutcome::Rejected) == key && tracker.seq() == 0);
    read.unmark(key);
    assert(!read.isRead(key));
    read.markRead(key);
    tracker.begin(key, 8);
    assert(tracker.settle(CommandOutcome::Accepted) == 0);
    assert(read.isRead(key));
    tracker.begin(key, 9);
    assert(tracker.settle(CommandOutcome::Failed) == key);
    tracker.begin(key, 10);
    assert(tracker.settle(CommandOutcome::Idle) == 0 && tracker.seq() == 0);
    assert(tracker.settle(CommandOutcome::Rejected) == 0);  // Nothing followed any more.
    read.unmark(0);

    // An accepted answer takes only that session's question wait out at once.
    auto state = emptyState();
    addTask(*state, ProviderId::Dsh, "q-1", TaskStatus::Attention, AttentionKind::Question);
    addTask(*state, ProviderId::Dsh, "q-2", TaskStatus::Attention, AttentionKind::Question);
    addTask(*state, ProviderId::Dsh, "done", TaskStatus::Attention, AttentionKind::Completed);
    state->question.present = true;
    state->question.provider = ProviderId::Dsh;
    setText(state->question.session_id, "q-1");
    state->providers[2].attention_count = 3;
    assert(clearSettledWait(*state, ProviderId::Dsh, "q-1", SettledWait::Question));
    assert(!state->question.present);
    assert(state->tasks[0].status == TaskStatus::Running && state->tasks[0].attention_kind == AttentionKind::None);
    assert(state->tasks[1].status == TaskStatus::Attention);
    assert(state->tasks[2].status == TaskStatus::Attention);
    assert(state->providers[2].attention_count == 2);
    PendingList pending;
    collectPending(*state, pending);
    assert(pending.count == 2);
    // Repeating it, another provider, or a wrong kind changes nothing.
    assert(!clearSettledWait(*state, ProviderId::Dsh, "q-1", SettledWait::Question));
    assert(!clearSettledWait(*state, ProviderId::Codex, "q-2", SettledWait::Question));
    assert(!clearSettledWait(*state, ProviderId::Dsh, "done", SettledWait::Question));
    assert(!clearSettledWait(*state, ProviderId::Dsh, "", SettledWait::Question));

    // An accepted decision: the approval and its task row (with or without a kind).
    auto approval = emptyState();
    setApproval(*approval, "a-1", "req-1");
    addTask(*approval, ProviderId::Codex, "a-1", TaskStatus::Attention);
    addTask(*approval, ProviderId::Codex, "a-2", TaskStatus::Attention, AttentionKind::Approval);
    assert(clearSettledWait(*approval, ProviderId::Codex, "a-1", SettledWait::Approval));
    assert(!approval->approval.present);
    assert(approval->tasks[0].status == TaskStatus::Running);
    assert(approval->tasks[1].status == TaskStatus::Attention);
    assert(clearSettledWait(*approval, ProviderId::Codex, "a-2", SettledWait::Approval));
    assert(approval->tasks[1].status == TaskStatus::Running);
}

}  // namespace

int main()
{
    reminderLatch();
    reminderStartupAndPriority();
    reminderNewRequestAndSettled();
    reminderLru();
    promptTrailsTaskRow();
    unchangedConfirmsAbsence();
    waitingSessions();
    presenter();
    presenterRouting();
    isoTime();
    inbox();
    statusTones();
    inboxSections();
    wizard();
    approvalScreen();
    optimisticClears();
    std::puts("attention policy tests passed");
    return 0;
}
