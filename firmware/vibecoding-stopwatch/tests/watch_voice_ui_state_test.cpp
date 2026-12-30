#include "apps/app_vibe_coding/watch_voice_ui_state.h"
#include "apps/app_vibe_coding/watch_voice_queue_policy.h"
#include "apps/app_vibe_coding/watch_voice_target_policy.h"
#include "apps/app_vibe_coding/watch_desktop_focus_state.h"
#include "apps/app_vibe_coding/watch_approval_ui_policy.h"

#include <cassert>
#include <string_view>

int main()
{
    using vibecoding::ApprovalUiSurface;
    using vibecoding::ApprovalUiTransition;
    vibecoding::ApprovalPrompt approval;
    approval.present = true;
    approval.provider = vibecoding::ProviderId::Claude;
    std::strcpy(approval.host_id.data(), "pc");
    std::strcpy(approval.session_id.data(), "approval-task");
    std::strcpy(approval.request_id.data(), "request-1");
    constexpr uint32_t lease = 17;

    // No surface is ever preempted by an arriving request any more: the reminder
    // card's View opens it explicitly. An old-page press/release still has to
    // finish before the approval panel can receive a fresh explicit action.
    for (const auto surface : {ApprovalUiSurface::Tasks, ApprovalUiSurface::Settings,
                               ApprovalUiSurface::Notifications, ApprovalUiSurface::Home}) {
        vibecoding::WatchApprovalUiPolicy policy;
        policy.observe(approval, lease);
        assert(!policy.canAct(approval, lease));
        assert(policy.transition(surface, false) == ApprovalUiTransition::None);
        assert(policy.transition(surface, true) == ApprovalUiTransition::None);
        assert(!policy.canAct(approval, lease));
        assert(policy.open());
        assert(policy.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::None);
        assert(policy.canAct(approval, lease));
        // Only queue success after a deliberate decision consumes this request.
        policy.commandQueued();
        assert(!policy.canAct(approval, lease));
        assert(policy.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Dismiss);
        policy.observe(approval, lease); // Repeated snapshots cannot replay it.
        assert(!policy.open());
        policy.hide(); // Neither app re-entry nor a disappearing/reappearing row replays it.
        policy.observe({}, lease);
        policy.observe(approval, lease);
        assert(!policy.open());
        policy.observe(approval, lease + 1); // Lease renewal must not replay a queued decision.
        assert(!policy.open());
        auto next = approval;
        std::strcpy(next.request_id.data(), "request-2");
        policy.observe(next, lease);
        assert(policy.transition(ApprovalUiSurface::Home, true) == ApprovalUiTransition::None);
        assert(policy.open());
        assert(!policy.canAct(approval, lease));
        assert(policy.canAct(next, lease));
    }

    // No capture/upload/delivery phase in Recording or Review may be torn down.
    // The same pending request survives repeated ticks and the Recording -> Review
    // transition, and can still be opened from Home without another snapshot.
    vibecoding::WatchApprovalUiPolicy deferred;
    deferred.observe(approval, lease);
    for (const auto surface : {ApprovalUiSurface::Recording, ApprovalUiSurface::Review,
                               ApprovalUiSurface::Other}) {
        for (int tick = 0; tick < 4; ++tick) {
            assert(deferred.transition(surface, true) == ApprovalUiTransition::None);
            assert(!deferred.canAct(approval, lease));
        }
    }
    assert(deferred.transition(ApprovalUiSurface::Home, true) == ApprovalUiTransition::None);
    assert(deferred.open());

    // Disappearing cancels it; resolution dismisses an already-shown panel.
    // Neither path can queue a stale approval decision.
    deferred.observe({}, lease);
    assert(!deferred.canAct(approval, lease));
    assert(deferred.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Dismiss);
    assert(!deferred.open());
    deferred.observe(approval, lease);
    assert(deferred.transition(ApprovalUiSurface::Recording, true) == ApprovalUiTransition::None);
    deferred.observe({}, lease);
    assert(!deferred.open());

    // Identical provider request IDs in another session/host/lease are distinct.
    deferred.observe(approval, lease);
    assert(deferred.open());
    auto replacement = approval;
    std::strcpy(replacement.session_id.data(), "next-task");
    deferred.observe(replacement, lease);
    assert(!deferred.canAct(approval, lease));
    assert(!deferred.canAct(replacement, lease)); // Still showing the old panel.
    assert(deferred.transition(ApprovalUiSurface::Approval, false) == ApprovalUiTransition::None);
    assert(deferred.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Show);
    assert(deferred.canAct(replacement, lease));
    deferred.commandQueued();
    std::strcpy(replacement.host_id.data(), "another-pc");
    deferred.observe(replacement, lease);
    assert(deferred.open());
    deferred.commandQueued();
    std::strcpy(replacement.request_id.data(), "request-3");
    deferred.observe(replacement, lease + 1);
    assert(!deferred.canAct(replacement, lease + 1));
    assert(deferred.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Show);
    deferred.observe(replacement, 0);
    assert(!deferred.canAct(replacement, 0));
    assert(deferred.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Dismiss);

    // Same request ID cannot hide a changed command, turn or capability behind
    // an already-painted Approve button.
    vibecoding::WatchApprovalUiPolicy consistency;
    consistency.observe(approval, lease);
    assert(consistency.open());
    auto changedContext = approval;
    std::strcpy(changedContext.detail.data(), "A different command");
    consistency.observe(changedContext, lease);
    assert(!consistency.canAct(changedContext, lease));
    assert(consistency.transition(ApprovalUiSurface::Approval, true) == ApprovalUiTransition::Show);
    assert(consistency.canAct(changedContext, lease));
    changedContext.allow_approve_all = true;
    consistency.observe(changedContext, lease);
    assert(!consistency.canAct(changedContext, lease));

    // Only a later still-pending snapshot may re-arm a manual button after an
    // unconfirmed/failed queue result; no automatic command is ever produced.
    vibecoding::WatchApprovalUiPolicy retryApproval;
    retryApproval.observe(approval, lease, 100);
    assert(retryApproval.open());
    retryApproval.commandQueued(100);
    retryApproval.observe(approval, lease, 10099);
    assert(!retryApproval.open());
    retryApproval.observe(approval, lease, 10100);
    assert(retryApproval.transition(ApprovalUiSurface::Home, true) == ApprovalUiTransition::None);
    assert(retryApproval.open());
    assert(retryApproval.canAct(approval, lease));

    // Production identity reads used by Voice re-entry and snapshot reconciliation.
    // Window delivery carries a provider alias; it is never the selected task.
    for (const auto provider : {vibecoding::ProviderId::Codex, vibecoding::ProviderId::Claude,
                               vibecoding::ProviderId::Dsh}) {
        const bool window = provider != vibecoding::ProviderId::Dsh;
        const std::string conversation = "5e551013-0000-4000-8000-000000000003";
        const std::string delivery = window
            ? (provider == vibecoding::ProviderId::Codex ? "codex" : "claude") : conversation;
        vibecoding::TaskRow selected[2] = {};
        selected[0].provider = provider;
        selected[0].status = vibecoding::TaskStatus::Done;
        std::strcpy(selected[0].host_id.data(), "desktop-example");
        std::strcpy(selected[0].session_id.data(), conversation.c_str());
        selected[1] = selected[0];
        std::strcpy(selected[1].session_id.data(), "newer-task");
        selected[1].status = vibecoding::TaskStatus::Running;
        const auto& taskIdentity = vibecoding::voiceTargetTaskIdentity(window, delivery, conversation);
        assert(taskIdentity == conversation);
        // Home -> Voice -> recording -> Finish/Retry must keep the same selection.
        for (int reentry = 0; reentry < 4; ++reentry) {
            assert(vibecoding::selectVoiceTargetIndex(selected, 2, provider,
                "desktop-example", taskIdentity.c_str()) == 0);
            assert(vibecoding::findExactVoiceTarget(selected, 2, provider,
                "desktop-example", taskIdentity.c_str()).provider_index == 0);
        }
        std::swap(selected[0], selected[1]);
        assert(vibecoding::findExactVoiceTarget(selected, 2, provider,
            "desktop-example", taskIdentity.c_str()).provider_index == 1);
        assert(vibecoding::selectVoiceTargetIndex(selected, 2, provider,
            "desktop-example", taskIdentity.c_str()) == 1);
    }
    const std::string windowAlias = "codex", noConversation;
    assert(vibecoding::voiceTargetTaskIdentity(true, windowAlias, noConversation).empty());
    using vibecoding::VoiceUiPhase;

    // In-stream ASR may already have text, but it cannot cover the listening
    // waveform. Only an explicit Finish unlocks transcript display.
    static_assert(!vibecoding::voiceRecordingTranscriptVisible(false));
    static_assert(vibecoding::voiceRecordingTranscriptVisible(true));
    bool finishRequested = false;
    assert(!vibecoding::voiceRecordingTranscriptVisible(finishRequested));
    finishRequested = true;
    assert(vibecoding::voiceRecordingTranscriptVisible(finishRequested));
    // Retrying/starting a new recording hides the previous text again.
    finishRequested = false;
    assert(!vibecoding::voiceRecordingTranscriptVisible(finishRequested));

    constexpr auto recording = vibecoding::voiceUiPresentation(VoiceUiPhase::Recording);
    static_assert(recording.animate_spectrum);
    assert(std::string_view(recording.stage) == "Listening...");
    assert(std::string_view(recording.hint) == "Tap Finish to complete");
    static_assert(vibecoding::voiceCancelAction(VoiceUiPhase::Recording) ==
                  vibecoding::VoiceCancelAction::Exit);

    constexpr auto understanding = vibecoding::voiceUiPresentation(VoiceUiPhase::Understanding);
    static_assert(!understanding.animate_spectrum);
    assert(std::string_view(understanding.status) == "UNDERSTANDING...");
    assert(std::string_view(understanding.stage) == "Analyzing...");
    assert(std::string_view(understanding.hint) == "Please wait for a second");

    constexpr auto failed = vibecoding::voiceUiPresentation(VoiceUiPhase::Failed);
    static_assert(!failed.animate_spectrum);
    assert(std::string_view(failed.status) == "CAPTURE FAILED");
    assert(std::string_view(failed.stage) == "Capture failed");
    assert(std::string_view(failed.hint) == "Tap Cancel and try again");
    static_assert(vibecoding::voiceCancelAction(VoiceUiPhase::Failed) ==
                  vibecoding::VoiceCancelAction::Retry);
    static_assert(vibecoding::shouldStartLocalVoiceCapture(true));
    static_assert(vibecoding::shouldStartLocalVoiceCapture(false));

    // Entering Voice while a previous capture is still live must clean up first:
    // startVoiceCapture() refuses silently in that state, and the UI rendered
    // that refusal as "CAPTURE FAILED" on every entry until a reboot.
    static_assert(vibecoding::needsVoiceCaptureCleanup(true));
    static_assert(!vibecoding::needsVoiceCaptureCleanup(false));

    using vibecoding::VoiceQueueResult;
    static_assert(vibecoding::voiceQueueAdmission(true, true, false) == VoiceQueueResult::Queued);
    static_assert(vibecoding::voiceQueueAdmission(false, true, false) == VoiceQueueResult::TransportUnavailable);
    static_assert(vibecoding::voiceQueueAdmission(true, true, true) == VoiceQueueResult::Busy);
    // Streaming upload is admitted while the recording is still running: that
    // is the whole point, and requiring a finished capture kept the streaming
    // cloud ASR idle until the user stopped speaking.
    static_assert(vibecoding::voiceQueueAdmission(true, false, false) == VoiceQueueResult::Queued);
    static_assert(vibecoding::voiceQueueAdmission(false, false, false) == VoiceQueueResult::TransportUnavailable);
    static_assert(vibecoding::voiceQueueAdmission(true, false, true) == VoiceQueueResult::Busy);

    // Retrying the same recording resumes its failed session; a new recording
    // never does (otherwise a new capture resumes at the old session's offset,
    // its fresh Opus cache never held those bytes, and every later recording
    // fails until a reboot).
    static_assert(vibecoding::resumesVoiceUpload(true, true, 7, 7));
    static_assert(!vibecoding::resumesVoiceUpload(true, true, 7, 8));
    static_assert(!vibecoding::resumesVoiceUpload(true, false, 7, 7));
    static_assert(!vibecoding::resumesVoiceUpload(false, true, 7, 7));

    vibecoding::TaskRow tasks[4] = {};
    tasks[0].provider = vibecoding::ProviderId::Codex;
    tasks[0].status = vibecoding::TaskStatus::Done;
    std::strcpy(tasks[0].host_id.data(), "mac");
    std::strcpy(tasks[0].session_id.data(), "old");
    tasks[1].provider = vibecoding::ProviderId::Codex;
    tasks[1].status = vibecoding::TaskStatus::Running;
    std::strcpy(tasks[1].host_id.data(), "mac");
    std::strcpy(tasks[1].session_id.data(), "running");
    tasks[2].provider = vibecoding::ProviderId::Claude;
    tasks[2].status = vibecoding::TaskStatus::Done;
    std::strcpy(tasks[2].host_id.data(), "mac");
    std::strcpy(tasks[2].session_id.data(), "claude-old");
    tasks[3].provider = vibecoding::ProviderId::Claude;
    tasks[3].status = vibecoding::TaskStatus::Done;
    std::strcpy(tasks[3].host_id.data(), "mac");
    std::strcpy(tasks[3].session_id.data(), "selected");
    assert(vibecoding::selectVoiceTargetIndex(tasks, 4, vibecoding::ProviderId::Codex,
                                               nullptr, nullptr) == 1);
    assert(vibecoding::selectVoiceTargetIndex(tasks, 4, vibecoding::ProviderId::Codex,
                                               "mac", "selected") == vibecoding::kNoVoiceTarget);

    tasks[2].status = vibecoding::TaskStatus::Attention;
    assert(vibecoding::selectVoiceTargetIndex(tasks, 4, vibecoding::ProviderId::Claude,
                                               nullptr, nullptr) == 2);

    // Two active sessions for the provider no longer refuse. The Bridge sorts
    // tasks by last activity, most recent first, so the first match is the
    // conversation the wearer is currently in; refusing here meant the ordinary
    // case of two open sessions selected nothing and forced a trip to the list.
    tasks[3].status = vibecoding::TaskStatus::Running;
    assert(vibecoding::selectVoiceTargetIndex(tasks, 4, vibecoding::ProviderId::Claude,
                                               nullptr, nullptr) == 2);
    // An explicit selection still outranks the recency default.
    assert(vibecoding::selectVoiceTargetIndex(tasks, 4, vibecoding::ProviderId::Claude,
                                               "mac", "selected") == 3);
    const auto exactClaude = vibecoding::findExactVoiceTarget(
        tasks, 4, vibecoding::ProviderId::Claude, "mac", "selected");
    assert(exactClaude.provider_present);
    assert(exactClaude.provider_index == 1);
    const auto staleClaude = vibecoding::findExactVoiceTarget(
        tasks, 4, vibecoding::ProviderId::Claude, "mac", "missing");
    assert(staleClaude.provider_present);
    assert(staleClaude.provider_index == vibecoding::kNoVoiceTarget);
    const auto absentDsh = vibecoding::findExactVoiceTarget(
        tasks, 4, vibecoding::ProviderId::Dsh, "pc", "missing");
    assert(!absentDsh.provider_present);
    assert(absentDsh.provider_index == vibecoding::kNoVoiceTarget);
    // A provider with no session of its own must fail closed. Cross-provider
    // fallback can paste Codex dictation into Claude or vice versa.
    vibecoding::TaskRow codexOnly[2] = {};
    codexOnly[0].provider = vibecoding::ProviderId::Codex;
    codexOnly[0].status = vibecoding::TaskStatus::Running;
    std::strcpy(codexOnly[0].host_id.data(), "mac");
    std::strcpy(codexOnly[0].session_id.data(), "codex-newest");
    codexOnly[1].provider = vibecoding::ProviderId::Codex;
    codexOnly[1].status = vibecoding::TaskStatus::Running;
    std::strcpy(codexOnly[1].host_id.data(), "mac");
    std::strcpy(codexOnly[1].session_id.data(), "codex-older");
    assert(vibecoding::selectVoiceTargetIndex(codexOnly, 2, vibecoding::ProviderId::Claude,
                                               nullptr, nullptr) == vibecoding::kNoVoiceTarget);
    assert(vibecoding::selectVoiceTargetIndex(codexOnly, 2, vibecoding::ProviderId::Dsh,
                                               nullptr, nullptr) == vibecoding::kNoVoiceTarget);

    vibecoding::TaskRow dshTasks[2] = {};
    dshTasks[0].provider = vibecoding::ProviderId::Dsh;
    dshTasks[0].status = vibecoding::TaskStatus::Done;
    std::strcpy(dshTasks[0].host_id.data(), "pc");
    std::strcpy(dshTasks[0].session_id.data(), "dsh-old");
    dshTasks[1].provider = vibecoding::ProviderId::Dsh;
    dshTasks[1].status = vibecoding::TaskStatus::Running;
    std::strcpy(dshTasks[1].host_id.data(), "pc");
    std::strcpy(dshTasks[1].session_id.data(), "dsh-active");
    assert(vibecoding::selectVoiceTargetIndex(dshTasks, 2, vibecoding::ProviderId::Dsh,
                                               nullptr, nullptr) == 1);
    assert(vibecoding::selectVoiceTargetIndex(dshTasks, 2, vibecoding::ProviderId::Dsh,
                                               "pc", "dsh-old") == 0);
    assert(vibecoding::selectVoiceTargetIndex(dshTasks, 2, vibecoding::ProviderId::Codex,
                                               "pc", "dsh-old") == vibecoding::kNoVoiceTarget);

    using vibecoding::VoiceTargetRoute;
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Dsh,
                  true, true, true, true, true) == VoiceTargetRoute::ProviderSession);
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Dsh,
                  false, false, true, true, true) == VoiceTargetRoute::None);
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Codex,
                  false, false, true, true, true) == VoiceTargetRoute::Window);
    // Windows has no active-window watcher. An exact selected/default task still
    // supplies the authenticated host needed for window delivery.
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Codex,
                  false, true, true, true, false) == VoiceTargetRoute::Window);
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Claude,
                  false, true, true, true, false) == VoiceTargetRoute::Window);
    static_assert(vibecoding::selectVoiceTargetRoute(vibecoding::ProviderId::Claude,
                  true, true, true, true, true) == VoiceTargetRoute::ProviderSession);

    // Every session finished: speaking to a completed conversation is ordinary,
    // and requiring an active one previously left nothing selectable at all.
    vibecoding::TaskRow finished[2] = {};
    finished[0].provider = vibecoding::ProviderId::Codex;
    finished[0].status = vibecoding::TaskStatus::Done;
    std::strcpy(finished[0].host_id.data(), "mac");
    std::strcpy(finished[0].session_id.data(), "codex-done");
    finished[1].provider = vibecoding::ProviderId::Claude;
    finished[1].status = vibecoding::TaskStatus::Done;
    std::strcpy(finished[1].host_id.data(), "mac");
    std::strcpy(finished[1].session_id.data(), "claude-done");
    assert(vibecoding::selectVoiceTargetIndex(finished, 2, vibecoding::ProviderId::Claude,
                                               nullptr, nullptr) == 1);
    // Provider identity outranks activity in another provider.
    finished[0].status = vibecoding::TaskStatus::Running;
    assert(vibecoding::selectVoiceTargetIndex(finished, 2, vibecoding::ProviderId::Claude,
                                               nullptr, nullptr) == 1);

    using vibecoding::DesktopFocusOutcome;
    static_assert(vibecoding::desktopFocusPresentation(DesktopFocusOutcome::Queued).selected);
    static_assert(vibecoding::desktopFocusPresentation(DesktopFocusOutcome::Focused).selected);
    static_assert(vibecoding::exitTaskListAfterOpen(true));
    static_assert(!vibecoding::exitTaskListAfterOpen(false));
    static_assert(vibecoding::desktopFocusPresentation(DesktopFocusOutcome::Unsupported).selected);
    assert(std::string_view(vibecoding::desktopFocusPresentation(
        DesktopFocusOutcome::Unsupported).detail) == "TARGET SELECTED • DESKTOP SWITCH UNSUPPORTED");
    assert(std::string_view(vibecoding::desktopFocusPresentation(
        DesktopFocusOutcome::Failed).detail) == "TARGET SELECTED • DESKTOP SWITCH FAILED");

    static_assert(!vibecoding::voiceFinishTimedOut(3999U, 1000U));
    static_assert(vibecoding::voiceFinishTimedOut(4000U, 1000U));
    static_assert(vibecoding::voiceFinishTimedOut(3000U, 0xfffffff0U));
    return 0;
}
