#include "hal/audio_capture_pipeline.h"

#include <array>
#include <cassert>
#include <cstdio>
#include <vector>

using stopwatch::audio::CapturePipeline;
using stopwatch::audio::CapturePipelineStatus;

namespace {

/**
 * The staging buffer must hold a whole encoder frame plus one resampler pass.
 * Sized to exactly one frame, the resampler reported OutputFull before a single
 * frame ever completed, the pipeline left Capturing, and the screen showed
 * "CAPTURE ERROR" the instant Voice was opened.
 */
void stagingBufferSurvivesRepeatedHops()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusStagingSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));

    // 256-sample hops at 44.1 kHz, the real capture cadence.
    std::vector<int16_t> hop(256, 1000);
    for (int pass = 0; pass < 40; ++pass) {
        const auto status = pipeline.process(hop.data(), hop.size());
        assert(status == CapturePipelineStatus::Capturing);
        // Drain whole frames the way the encoder does.
        while (pipeline.sampleCount() >= stopwatch::audio::kVoiceOpusFrameSamples) {
            pipeline.consume(stopwatch::audio::kVoiceOpusFrameSamples);
        }
    }
}

void consumeKeepsTheSurplus()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusStagingSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));

    std::vector<int16_t> hop(256, 500);
    while (pipeline.sampleCount() < stopwatch::audio::kVoiceOpusFrameSamples) {
        assert(pipeline.process(hop.data(), hop.size()) == CapturePipelineStatus::Capturing);
    }
    const std::size_t before = pipeline.sampleCount();
    pipeline.consume(stopwatch::audio::kVoiceOpusFrameSamples);
    // Draining everything would throw away audio the resampler already produced.
    assert(pipeline.sampleCount() == before - stopwatch::audio::kVoiceOpusFrameSamples);
}

void consumingMoreThanAvailableEmptiesRatherThanUnderflows()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusStagingSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));
    std::vector<int16_t> hop(256, 7);
    assert(pipeline.process(hop.data(), hop.size()) == CapturePipelineStatus::Capturing);
    pipeline.consume(storage.size() * 4);
    assert(pipeline.sampleCount() == 0);
}

void aFrameSizedBufferIsStillAcceptedForNonStreamingCallers()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusFrameSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));
}

}  // namespace

int main()
{
    stagingBufferSurvivesRepeatedHops();
    consumeKeepsTheSurplus();
    consumingMoreThanAvailableEmptiesRatherThanUnderflows();
    aFrameSizedBufferIsStillAcceptedForNonStreamingCallers();
    std::printf("watch_capture_staging_test OK\n");
    return 0;
}
