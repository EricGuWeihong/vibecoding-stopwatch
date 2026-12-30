/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class VoiceQueueResult : std::uint8_t {
    Queued,
    TransportUnavailable,
    InvalidTarget,
    CaptureIncomplete,
    Busy,
};

/**
 * `captureComplete` is retained for callers that report it, but no longer gates
 * admission: the upload streams alongside the recording, so a capture still in
 * progress is the normal case rather than a rejection.
 */
constexpr VoiceQueueResult voiceQueueAdmission(bool transportReady, bool captureComplete, bool busy)
{
    (void)captureComplete;
    if (!transportReady) return VoiceQueueResult::TransportUnavailable;
    if (busy) return VoiceQueueResult::Busy;
    return VoiceQueueResult::Queued;
}

/**
 * A failed upload resumes (same session id, offset and chunk sequence) only
 * when it is retried for the same recording. A new recording's Opus cache
 * starts again at byte 0, so resuming the old session there asked for bytes
 * the cache never holds: no chunk was ever sent and every later recording
 * failed until a reboot.
 */
constexpr bool resumesVoiceUpload(bool previousFailed, bool hasSession, std::uint32_t uploadCapture,
                                  std::uint32_t currentCapture)
{
    return previousFailed && hasSession && uploadCapture == currentCapture;
}

constexpr const char* voiceQueueHeading(VoiceQueueResult result)
{
    switch (result) {
        case VoiceQueueResult::TransportUnavailable: return "BRIDGE UNAVAILABLE";
        case VoiceQueueResult::InvalidTarget: return "NO ACTIVE TASK";
        case VoiceQueueResult::CaptureIncomplete: return "CAPTURE INCOMPLETE";
        case VoiceQueueResult::Busy: return "VOICE BUSY";
        case VoiceQueueResult::Queued:
        default: return "ASR + REFINING";
    }
}

constexpr const char* voiceQueueDetail(VoiceQueueResult result)
{
    switch (result) {
        case VoiceQueueResult::TransportUnavailable:
            return "Recording saved locally.\nReconnect Bridge, then tap Retry.";
        case VoiceQueueResult::InvalidTarget:
            return "Recording saved locally.\nStart or select a task, then tap Retry.";
        case VoiceQueueResult::CaptureIncomplete:
            return "No complete recording is available.\nDelete and record again.";
        case VoiceQueueResult::Busy:
            return "Another voice request is still active.\nWait, then tap Retry.";
        case VoiceQueueResult::Queued:
        default:
            return "Bailian is transcribing and organizing the instruction.";
    }
}

}  // namespace vibecoding
