/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class VoiceUiPhase : std::uint8_t {
    Recording,
    Understanding,
    Failed,
};

struct VoiceUiPresentation {
    const char* status;
    const char* stage;
    const char* hint;
    bool animate_spectrum;
};

enum class VoiceCancelAction : std::uint8_t {
    Exit,
    Retry,
};

constexpr bool voiceRecordingTranscriptVisible(bool finishRequested)
{
    return finishRequested;
}

constexpr VoiceUiPresentation voiceUiPresentation(VoiceUiPhase phase)
{
    switch (phase) {
        case VoiceUiPhase::Understanding:
            return {"UNDERSTANDING...", "Analyzing...", "Please wait for a second", false};
        case VoiceUiPhase::Failed:
            return {"CAPTURE FAILED", "Capture failed", "Tap Cancel and try again", false};
        case VoiceUiPhase::Recording:
        default:
            return {"RECORDING", "Listening...", "Tap Finish to complete", true};
    }
}

constexpr VoiceCancelAction voiceCancelAction(VoiceUiPhase phase)
{
    return phase == VoiceUiPhase::Failed ? VoiceCancelAction::Retry : VoiceCancelAction::Exit;
}

/**
 * A previous session can leave the capture pipeline still running, and
 * startVoiceCapture() then refuses without reporting a reason - which the UI
 * rendered as "CAPTURE FAILED" on entry, permanently, until a reboot.
 *
 * `capturing` covers both an active capture and a pending start.
 */
constexpr bool needsVoiceCaptureCleanup(bool capturing)
{
    return capturing;
}

// Local capture and desktop routing are separate phases. Voice must never
// degrade into an FFT-only animation while session discovery is catching up.
constexpr bool shouldStartLocalVoiceCapture(bool targetAvailable)
{
    (void)targetAvailable;
    return true;
}

constexpr bool voiceFinishTimedOut(std::uint32_t now, std::uint32_t requestedAt)
{
    return static_cast<std::uint32_t>(now - requestedAt) >= 3000U;
}

}  // namespace vibecoding
