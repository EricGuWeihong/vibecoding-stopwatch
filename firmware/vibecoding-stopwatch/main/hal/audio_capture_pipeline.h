/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "audio_voice_resampler.h"

#include <cstddef>
#include <cstdint>

namespace stopwatch::audio {

enum class CapturePipelineStatus : uint8_t {
    Idle,
    Capturing,
    Complete,
    Cancelled,
    InvalidArgument,
    OutputFull,
    SessionLimit,
    InputError,
};

class CapturePipeline {
public:
    bool start(int16_t* output, std::size_t outputCapacity);
    CapturePipelineStatus process(const int16_t* input, std::size_t inputCount);
    bool finish();
    void cancel();
    void failInput();

    CapturePipelineStatus status() const { return _status; }
    bool capturing() const { return _status == CapturePipelineStatus::Capturing; }
    const int16_t* data() const { return _output; }
    std::size_t sampleCount() const { return _sample_count; }
    std::size_t remainingInputSamples() const { return _resampler.remainingInputSamples(); }
    /** Total resampled output for the session, unaffected by frame consumption. */
    std::size_t totalOutputSamples() const { return _resampler.totalOutputSamples(); }
    /**
     * Drops the decoded samples while keeping the session running. With Opus the
     * PCM is consumed one frame at a time and encoded immediately, so the buffer
     * only ever needs to hold a single frame rather than the whole recording.
     */
    void drain() { _sample_count = 0; }
    /** Removes the first `count` samples, keeping any surplus for the next frame. */
    void consume(std::size_t count)
    {
        if (count >= _sample_count) { _sample_count = 0; return; }
        for (std::size_t index = 0; index + count < _sample_count; ++index) {
            _output[index] = _output[index + count];
        }
        _sample_count -= count;
    }

private:
    VoiceResampler _resampler;
    int16_t* _output = nullptr;
    std::size_t _output_capacity = 0;
    std::size_t _sample_count = 0;
    CapturePipelineStatus _status = CapturePipelineStatus::Idle;
};

}  // namespace stopwatch::audio
