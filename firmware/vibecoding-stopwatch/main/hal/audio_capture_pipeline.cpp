/*
 * SPDX-License-Identifier: MIT
 */
#include "audio_capture_pipeline.h"

namespace stopwatch::audio {

bool CapturePipeline::start(int16_t* output, std::size_t outputCapacity)
{
    if (capturing()) {
        return false;
    }
    // With Opus the caller drains after every frame, so a frame-sized buffer is
    // legitimate; PCM callers still pass the full-length one.
    if (output == nullptr || outputCapacity < kVoiceOpusFrameSamples) {
        _status = CapturePipelineStatus::InvalidArgument;
        return false;
    }
    _resampler.reset();
    _output = output;
    _output_capacity = outputCapacity;
    _sample_count = 0;
    _status = CapturePipelineStatus::Capturing;
    return true;
}

CapturePipelineStatus CapturePipeline::process(const int16_t* input, std::size_t inputCount)
{
    if (!capturing()) {
        return _status;
    }
    if (inputCount > 0 && input == nullptr) {
        _status = CapturePipelineStatus::InvalidArgument;
        return _status;
    }
    std::size_t produced = 0;
    const VoiceResamplerStatus result = _resampler.process(
        input, inputCount, _output + _sample_count, _output_capacity - _sample_count, produced);
    if (result != VoiceResamplerStatus::Ok) {
        _status = result == VoiceResamplerStatus::OutputFull
                      ? CapturePipelineStatus::OutputFull
                      : result == VoiceResamplerStatus::SessionLimit
                            ? CapturePipelineStatus::SessionLimit
                            : CapturePipelineStatus::InvalidArgument;
        return _status;
    }
    _sample_count += produced;
    return _status;
}

bool CapturePipeline::finish()
{
    // Judge the minimum length by what the session has produced in total, not
    // by what is still staged: with Opus every frame is encoded and consumed
    // immediately, so the staged count never reaches the threshold and finish()
    // could never succeed - capture was then cancelled 3s later, reported as
    // captureStatus=Cancelled with audio already uploaded.
    if (!capturing() || _resampler.totalOutputSamples() < kVoiceMinimumOutputSamples) {
        return false;
    }
    _status = CapturePipelineStatus::Complete;
    return true;
}

void CapturePipeline::cancel()
{
    _status = CapturePipelineStatus::Cancelled;
    _output = nullptr;
    _output_capacity = 0;
    _sample_count = 0;
    _resampler.reset();
}

void CapturePipeline::failInput()
{
    if (capturing()) {
        _status = CapturePipelineStatus::InputError;
    }
}

}  // namespace stopwatch::audio
