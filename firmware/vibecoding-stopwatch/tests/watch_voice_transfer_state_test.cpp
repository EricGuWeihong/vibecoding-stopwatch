#include "apps/app_vibe_coding/watch_voice_transfer_state.h"

#include <cassert>

int main()
{
    using vibecoding::VoiceTransferAction;
    using vibecoding::VoiceTransferStage;
    using vibecoding::VoiceResumeAckDisposition;
    static_assert(vibecoding::voiceCanRetryWithoutProgress(0));
    static_assert(vibecoding::voiceCanRetryWithoutProgress(2));
    static_assert(!vibecoding::voiceCanRetryWithoutProgress(3));
    static_assert(!vibecoding::voiceUploadProgressTimedOut(30000, 0));
    static_assert(vibecoding::voiceUploadProgressTimedOut(30001, 0));
    static_assert(vibecoding::voiceUploadProgressTimedOut(30000, 0xfffffff0U));
    static_assert(vibecoding::voiceRecoveryStage(VoiceTransferStage::Streaming, false) == VoiceTransferStage::Queued);
    static_assert(vibecoding::voiceRecoveryStage(VoiceTransferStage::Finishing, true) == VoiceTransferStage::Finishing);
    static_assert(vibecoding::voiceRecoveryStage(VoiceTransferStage::Queued, true) == VoiceTransferStage::Finishing);
    static_assert(vibecoding::voiceRecoveryStage(VoiceTransferStage::Processing, true) == VoiceTransferStage::Processing);
    static_assert(!vibecoding::voiceEncodedPayloadHasMinimum(511));
    static_assert(vibecoding::voiceEncodedPayloadHasMinimum(512));
    // Real failed short recordings were 4.3-5.2 KiB and must be allowed to send
    // voice.finish; the Bridge/ASR will still reject silence or malformed audio.
    static_assert(vibecoding::voiceEncodedPayloadHasMinimum(4391));
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Queued, false, 0, 8000, true) == VoiceTransferAction::Start);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 0, 8000, true) == VoiceTransferAction::Chunk);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 8000, 8000, true) == VoiceTransferAction::Finish);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Processing, false, 8000, 8000, true) == VoiceTransferAction::Poll);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Processing, true, 8000, 8000, true) == VoiceTransferAction::Cancel);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Complete, true, 8000, 8000, true) == VoiceTransferAction::None);

    // Streaming upload: the recording is still running, so "everything sent so
    // far" must not be mistaken for "the recording ended". Finishing here would
    // truncate the audio to whatever happened to be captured at that instant.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 8000, 8000, false) == VoiceTransferAction::Wait);
    // More audio has since been captured: resume sending immediately.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 8000, 16000, false) == VoiceTransferAction::Chunk);
    // The user pressed Finish and the tail has been sent: only now may we finish.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 16000, 16000, true) == VoiceTransferAction::Finish);
    // Cancel always wins over waiting, so a stalled recording still releases.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, true, 8000, 8000, false) == VoiceTransferAction::Cancel);
    // An empty recording must never be finished. Capture reports zero bytes in
    // the window between startVoiceCapture() and the audio task actually
    // running, and finishing there uploads nothing and fails the session.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 0, 0, true) == VoiceTransferAction::Wait);
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, false, 0, 0, false) == VoiceTransferAction::Wait);
    // A cancel during that window still releases the session.
    static_assert(vibecoding::nextVoiceTransferAction(
        VoiceTransferStage::Streaming, true, 0, 0, true) == VoiceTransferAction::Cancel);
    // Waiting is not a terminal stage and must never look like one.
    static_assert(!vibecoding::voiceTransferTerminal(VoiceTransferStage::Streaming));
    static_assert(vibecoding::voiceTransferTerminal(VoiceTransferStage::Complete));
    static_assert(vibecoding::voiceTransferTerminal(VoiceTransferStage::Failed));
    static_assert(vibecoding::voiceTransferTerminal(VoiceTransferStage::Cancelled));
    static_assert(!vibecoding::voiceTransferTerminal(VoiceTransferStage::Processing));
    static_assert(!vibecoding::voiceProcessingTimedOut(75000U, 0U));
    static_assert(vibecoding::voiceProcessingTimedOut(75001U, 0U));
    static_assert(vibecoding::voiceProcessingTimedOut(75000U, 0xfffffff0U));

    // Reopening a durable rolling stream accepts only the exact cumulative ACK
    // or one committed chunk whose response was lost. Regressions, gaps and
    // mismatched byte/sequence pairs must fail closed.
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 7, 32000, 40000, 8192) ==
                  VoiceResumeAckDisposition::InSync);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 8, 40000, 40000, 8192) ==
                  VoiceResumeAckDisposition::OneChunkAhead);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 6, 24000, 40000, 8192) ==
                  VoiceResumeAckDisposition::Invalid);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 9, 40000, 40000, 8192) ==
                  VoiceResumeAckDisposition::Invalid);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 8, 32000, 40000, 8192) ==
                  VoiceResumeAckDisposition::Invalid);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 8, 40001, 40000, 8192) ==
                  VoiceResumeAckDisposition::Invalid);
    static_assert(vibecoding::classifyVoiceResumeAck(7, 32000, 8, 40193, 50000, 8192) ==
                  VoiceResumeAckDisposition::Invalid);
    assert(true);
    return 0;
}
