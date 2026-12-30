/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

// Voice uploads are Opus, not PCM. A 2-3 second recording is commonly only
// 4-7 KiB after encoding, so the old 8 KiB PCM minimum rejected valid speech
// before a voice.finish envelope could even be sent. Header-only captures stay
// below this floor and ASR remains responsible for detecting silence.
inline constexpr std::uint32_t kMinimumEncodedVoiceBytes = 512U;

constexpr bool voiceEncodedPayloadHasMinimum(std::uint32_t bytes)
{
    return bytes >= kMinimumEncodedVoiceBytes;
}

enum class VoiceTransferStage : std::uint8_t {
    Idle,
    Queued,
    Streaming,
    Finishing,
    Processing,
    Complete,
    Failed,
    Cancelled,
};

enum class VoiceTransferAction : std::uint8_t {
    None,
    Start,
    Chunk,
    Finish,
    Poll,
    Cancel,
    /** Everything captured so far is sent, but the recording is still running. */
    Wait,
};

enum class VoiceResumeAckDisposition : std::uint8_t {
    Invalid,
    InSync,
    OneChunkAhead,
};

inline constexpr std::uint32_t kVoiceMaxConsecutiveFailures = 3U;
inline constexpr std::uint32_t kVoiceNoProgressTimeoutMs = 30000U;
inline constexpr std::uint32_t kVoiceRetryBackoffMs = 500U;

constexpr bool voiceCanRetryWithoutProgress(std::uint32_t failures)
{
    return failures < kVoiceMaxConsecutiveFailures;
}

constexpr bool voiceUploadProgressTimedOut(std::uint32_t nowMs, std::uint32_t progressMs)
{
    return static_cast<std::uint32_t>(nowMs - progressMs) > kVoiceNoProgressTimeoutMs;
}

// A failed Finish/Poll must retry that same operation. Reopening Start after
// SHA finalization cannot rebuild the already-discarded audio prefix.
constexpr VoiceTransferStage voiceRecoveryStage(VoiceTransferStage failedStage,
                                                bool digestFinalized)
{
    if (failedStage == VoiceTransferStage::Processing) return VoiceTransferStage::Processing;
    if (failedStage == VoiceTransferStage::Finishing || digestFinalized) {
        return VoiceTransferStage::Finishing;
    }
    return VoiceTransferStage::Queued;
}

/**
 * A reopened durable session may be exactly at the Watch's last confirmed
 * prefix, or one chunk ahead when the previous response was lost after the
 * Bridge committed it. Anything else would require audio the Watch has already
 * released or would skip audio it still owns, so it must fail closed.
 */
constexpr VoiceResumeAckDisposition classifyVoiceResumeAck(std::uint32_t localSequence,
                                                            std::uint32_t localOffset,
                                                            std::uint32_t acknowledgedSequence,
                                                            std::uint32_t acknowledgedOffset,
                                                            std::uint32_t availableBytes,
                                                            std::uint32_t maxChunkBytes)
{
    if (acknowledgedOffset > availableBytes) return VoiceResumeAckDisposition::Invalid;
    if (acknowledgedSequence == localSequence && acknowledgedOffset == localOffset) {
        return VoiceResumeAckDisposition::InSync;
    }
    if (localSequence != UINT32_MAX && acknowledgedSequence == localSequence + 1U &&
        acknowledgedOffset > localOffset && acknowledgedOffset - localOffset <= maxChunkBytes) {
        return VoiceResumeAckDisposition::OneChunkAhead;
    }
    return VoiceResumeAckDisposition::Invalid;
}

/**
 * Upload runs concurrently with capture, so the Watch no longer waits for the
 * recording to end before sending anything: the cloud ASR is streaming and was
 * previously left idle for the whole recording.
 *
 * `availableBytes` is what capture has produced so far, not the final size.
 * Treating "sent everything available" as "the recording ended" would truncate
 * the audio at whatever instant the uploader caught up, so finishing requires
 * `captureComplete` as well.
 */
constexpr VoiceTransferAction nextVoiceTransferAction(VoiceTransferStage stage,
                                                       bool cancelRequested,
                                                       std::uint32_t sentBytes,
                                                       std::uint32_t availableBytes,
                                                       bool captureComplete)
{
    if (cancelRequested && (stage == VoiceTransferStage::Queued ||
                            stage == VoiceTransferStage::Streaming ||
                            stage == VoiceTransferStage::Finishing ||
                            stage == VoiceTransferStage::Processing)) {
        return VoiceTransferAction::Cancel;
    }
    switch (stage) {
        case VoiceTransferStage::Queued: return VoiceTransferAction::Start;
        case VoiceTransferStage::Streaming:
            if (sentBytes < availableBytes) return VoiceTransferAction::Chunk;
            // Never finish an empty recording. Capture reports zero bytes in the
            // window between startVoiceCapture() and the audio task running, and
            // finishing there uploads nothing at all.
            if (availableBytes == 0) return VoiceTransferAction::Wait;
            return captureComplete ? VoiceTransferAction::Finish : VoiceTransferAction::Wait;
        case VoiceTransferStage::Finishing: return VoiceTransferAction::Finish;
        case VoiceTransferStage::Processing: return VoiceTransferAction::Poll;
        case VoiceTransferStage::Idle:
        case VoiceTransferStage::Complete:
        case VoiceTransferStage::Failed:
        case VoiceTransferStage::Cancelled:
        default: return VoiceTransferAction::None;
    }
}

constexpr bool voiceTransferTerminal(VoiceTransferStage stage)
{
    return stage == VoiceTransferStage::Complete || stage == VoiceTransferStage::Failed ||
           stage == VoiceTransferStage::Cancelled;
}

constexpr bool voiceProcessingTimedOut(std::uint32_t nowMs, std::uint32_t startedAtMs)
{
    return static_cast<std::uint32_t>(nowMs - startedAtMs) > 75000U;
}

}  // namespace vibecoding
