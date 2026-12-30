#pragma once

#include <cstring>

namespace vibecoding {

/**
 * Renders the Bridge's bounded failure codes as text for the 466x466 screen.
 *
 * Every failure used to arrive as one blank "VOICE FAILED", so a denied
 * Accessibility grant, a focus change and a silent microphone were
 * indistinguishable without reflashing. The code is mapped here rather than
 * displayed: the wire string is never drawn, so an unknown code degrades to the
 * generic failure instead of putting arbitrary wire data on screen.
 *
 * Both strings are deliberately short. The heading is scanned, and the detail
 * must state what the wearer should physically do next - a failure the wearer
 * cannot act on is no better than the blank screen this replaces.
 */
struct VoiceErrorText {
    const char* heading;
    const char* detail;
};

constexpr VoiceErrorText kVoiceErrorFallback{"VOICE FAILED", "Recording kept. Tap Retry."};

inline VoiceErrorText voiceErrorText(const char* code)
{
    if (code == nullptr || code[0] == '\0') return kVoiceErrorFallback;

    // Active-window delivery.
    if (std::strcmp(code, "window_focus_changed") == 0) {
        return {"WINDOW CHANGED", "Click the target window, then Send."};
    }
    if (std::strcmp(code, "window_input_denied") == 0) {
        return {"INPUT BLOCKED", "Allow Accessibility on the desktop."};
    }
    if (std::strcmp(code, "window_helper_missing") == 0) {
        return {"HELPER MISSING", "Install the input helper on the desktop."};
    }
    if (std::strcmp(code, "window_not_applied") == 0) {
        return {"NOT ACCEPTED", "Click into the input box, then Send."};
    }

    // Capture and transport.
    if (std::strcmp(code, "session_timeout") == 0) {
        return {"TOOK TOO LONG", "Recording kept. Tap Retry."};
    }
    if (std::strcmp(code, "audio_hash_mismatch") == 0) {
        return {"AUDIO CORRUPTED", "Recording kept. Tap Retry."};
    }
    if (std::strcmp(code, "asr_transport") == 0) {
        return {"NO ASR LINK", "Check the desktop network, then Retry."};
    }

    // Speech itself. These are the wearer's to fix, not the desktop's.
    if (std::strcmp(code, "asr_no_speech") == 0 || std::strcmp(code, "asr_silent_audio") == 0) {
        return {"NO SPEECH HEARD", "Speak closer to the watch and Retry."};
    }
    if (std::strcmp(code, "asr_transcript_limit") == 0) {
        return {"TOO LONG", "Say it in a shorter take."};
    }

    // Desktop-side configuration. Retrying on the watch cannot help.
    if (std::strcmp(code, "asr_config") == 0) {
        return {"ASR NOT SET UP", "Run bridge:voice-config on the desktop."};
    }
    if (std::strcmp(code, "asr_auth") == 0) {
        return {"ASR KEY REJECTED", "Check the ASR key on the desktop."};
    }
    if (std::strcmp(code, "asr_idle_timeout") == 0 || std::strcmp(code, "asr_timeout") == 0 ||
        std::strcmp(code, "asr_task_failed") == 0) {
        return {"ASR FAILED", "Recording kept. Tap Retry."};
    }
    if (std::strcmp(code, "refiner_failed") == 0) {
        return {"REFINE FAILED", "Recording kept. Tap Retry."};
    }

    // Routing and ownership.
    if (std::strcmp(code, "target_not_writable") == 0) {
        return {"TARGET CLOSED", "Pick another task or use the window."};
    }
    if (std::strcmp(code, "stale_lease") == 0 || std::strcmp(code, "not_controller") == 0) {
        return {"CONTROL LOST", "Reopen the app to take control."};
    }
    if (std::strcmp(code, "voice_unsupported") == 0) {
        return {"VOICE OFF", "Enable voice on the desktop Bridge."};
    }
    if (std::strcmp(code, "provider_rejected") == 0) {
        return {"NOT DELIVERED", "Check the desktop, then Retry."};
    }

    return kVoiceErrorFallback;
}

}  // namespace vibecoding
