#include "apps/app_vibe_coding/watch_voice_error_text.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <set>
#include <string>

using vibecoding::kVoiceErrorFallback;
using vibecoding::voiceErrorText;

namespace {

bool isFallback(const vibecoding::VoiceErrorText& text)
{
    return std::strcmp(text.heading, kVoiceErrorFallback.heading) == 0 &&
           std::strcmp(text.detail, kVoiceErrorFallback.detail) == 0;
}

// Every code the Bridge can send, from bridge/src/voice/voice-failure.ts.
// A code added there without a case here silently regresses to a blank failure,
// which is exactly the behaviour this mapping exists to remove.
const char* const kBridgeCodes[] = {
    "voice_unsupported", "not_controller", "stale_lease", "target_not_writable",
    "invalid_request", "session_timeout", "audio_hash_mismatch", "asr_config",
    "asr_auth", "asr_transport", "asr_idle_timeout", "asr_task_failed", "asr_timeout",
    "asr_no_speech", "asr_silent_audio", "asr_transcript_limit", "refiner_failed",
    "provider_rejected", "window_focus_changed", "window_input_denied",
    "window_helper_missing", "window_not_applied", "internal",
};

// `invalid_request` and `internal` intentionally have no wearer-facing wording:
// neither describes anything the wearer can do, so both keep the generic text.
const std::set<std::string> kIntentionallyGeneric{"invalid_request", "internal"};

void everyActionableCodeHasItsOwnText()
{
    for (const char* code : kBridgeCodes) {
        const auto text = voiceErrorText(code);
        if (kIntentionallyGeneric.count(code) != 0) {
            assert(isFallback(text));
            continue;
        }
        assert(!isFallback(text));
        assert(std::strlen(text.heading) > 0 && std::strlen(text.heading) <= 18);
        assert(std::strlen(text.detail) > 0 && std::strlen(text.detail) <= 44);
    }
}

void unknownAndEmptyCodesDegradeQuietly()
{
    // An older or newer Bridge must never put wire data on the screen.
    assert(isFallback(voiceErrorText(nullptr)));
    assert(isFallback(voiceErrorText("")));
    assert(isFallback(voiceErrorText("a_code_from_a_newer_bridge")));
}

void desktopSideFailuresDoNotTellTheWearerToRetry()
{
    // Retrying on the watch cannot fix an unconfigured or rejected ASR key, and
    // telling the wearer to retry would send them into a loop.
    for (const char* code : {"asr_config", "asr_auth", "window_input_denied", "window_helper_missing"}) {
        const auto text = voiceErrorText(code);
        assert(std::strstr(text.detail, "Retry") == nullptr);
    }
}

}  // namespace

int main()
{
    everyActionableCodeHasItsOwnText();
    unknownAndEmptyCodesDegradeQuietly();
    desktopSideFailuresDoNotTellTheWearerToRetry();
    std::printf("watch_voice_error_text_test OK\n");
    return 0;
}
