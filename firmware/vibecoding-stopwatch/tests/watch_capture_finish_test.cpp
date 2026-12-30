#include "hal/audio_capture_pipeline.h"

#include <cassert>
#include <cstdio>
#include <vector>

using stopwatch::audio::CapturePipeline;
using stopwatch::audio::CapturePipelineStatus;

namespace {

/**
 * Reproduces the real streaming pattern: each completed frame is encoded and
 * consumed straight away, so the staging buffer is nearly empty at all times.
 * Judging the minimum recording length by the staged count made finish() fail
 * forever, and capture was cancelled three seconds later - after the audio had
 * already been uploaded.
 */
void finishSucceedsAfterFramesWereConsumed()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusStagingSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));

    std::vector<int16_t> hop(256, 800);
    // ~2 seconds of 44.1kHz input, well past the 250ms minimum.
    for (int pass = 0; pass < 350; ++pass) {
        assert(pipeline.process(hop.data(), hop.size()) == CapturePipelineStatus::Capturing);
        while (pipeline.sampleCount() >= stopwatch::audio::kVoiceOpusFrameSamples) {
            pipeline.consume(stopwatch::audio::kVoiceOpusFrameSamples);
        }
    }
    assert(pipeline.sampleCount() < stopwatch::audio::kVoiceOpusFrameSamples);
    assert(pipeline.finish());
    assert(pipeline.status() == CapturePipelineStatus::Complete);
}

void finishStillRejectsATooShortRecording()
{
    std::vector<int16_t> storage(stopwatch::audio::kVoiceOpusStagingSamples, 0);
    CapturePipeline pipeline;
    assert(pipeline.start(storage.data(), storage.size()));
    std::vector<int16_t> hop(256, 800);
    // A single hop is ~6ms, far below the 250ms floor.
    assert(pipeline.process(hop.data(), hop.size()) == CapturePipelineStatus::Capturing);
    assert(!pipeline.finish());
}

}  // namespace

int main()
{
    finishSucceedsAfterFramesWereConsumed();
    finishStillRejectsATooShortRecording();
    std::printf("watch_capture_finish_test OK\n");
    return 0;
}
