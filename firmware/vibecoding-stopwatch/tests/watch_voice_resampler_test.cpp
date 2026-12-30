#include "hal/audio_capture_pipeline.h"

#include <algorithm>
#include <cassert>
#include <cmath>
#include <cstdint>
#include <vector>

namespace {

std::vector<int16_t> tone(float frequency, float seconds, float amplitude = 12000.0f)
{
    const std::size_t count = static_cast<std::size_t>(stopwatch::audio::kVoiceInputSampleRate * seconds);
    std::vector<int16_t> samples(count);
    for (std::size_t index = 0; index < count; ++index) {
        samples[index] = static_cast<int16_t>(std::lround(
            amplitude * std::sin(2.0f * 3.14159265358979323846f * frequency *
                                 static_cast<float>(index) / stopwatch::audio::kVoiceInputSampleRate)));
    }
    return samples;
}

std::vector<int16_t> resample(const std::vector<int16_t>& input, std::size_t chunkSize)
{
    stopwatch::audio::VoiceResampler resampler;
    std::vector<int16_t> result;
    std::vector<int16_t> output(input.size() * stopwatch::audio::kVoiceOutputSampleRate /
                                    stopwatch::audio::kVoiceInputSampleRate + 2);
    for (std::size_t offset = 0; offset < input.size(); offset += chunkSize) {
        const std::size_t count = std::min(chunkSize, input.size() - offset);
        std::size_t outputCount = 0;
        assert(resampler.process(input.data() + offset, count, output.data(), output.size(), outputCount) ==
               stopwatch::audio::VoiceResamplerStatus::Ok);
        result.insert(result.end(), output.begin(), output.begin() + outputCount);
    }
    return result;
}

double rms(const std::vector<int16_t>& samples, std::size_t skip)
{
    double sum = 0.0;
    for (std::size_t index = skip; index < samples.size(); ++index) {
        const double value = samples[index];
        sum += value * value;
    }
    return std::sqrt(sum / static_cast<double>(samples.size() - skip));
}

}  // namespace

int main()
{
    const auto speechBand = tone(1000.0f, 1.0f);
    const auto whole = resample(speechBand, speechBand.size());
    const auto fragmented = resample(speechBand, 257);
    assert(whole == fragmented);
    assert(whole.size() == stopwatch::audio::kVoiceOutputSampleRate);
    assert(rms(whole, 64) > 7000.0);

    const auto stopBand = resample(tone(12000.0f, 1.0f), 511);
    assert(stopBand.size() == stopwatch::audio::kVoiceOutputSampleRate);
    assert(rms(stopBand, 64) < rms(whole, 64) * 0.08);

    stopwatch::audio::VoiceResampler resampler;
    std::vector<int16_t> longInput(stopwatch::audio::kVoiceInputSampleRate, 1000);
    std::vector<int16_t> longOutput(stopwatch::audio::kVoiceOutputSampleRate + 8);
    std::size_t outputCount = 0;
    for (int second = 0; second < 181; ++second) {
        assert(resampler.process(longInput.data(), longInput.size(), longOutput.data(), longOutput.size(), outputCount) ==
               stopwatch::audio::VoiceResamplerStatus::Ok);
        assert(outputCount == stopwatch::audio::kVoiceOutputSampleRate);
    }
    assert(resampler.totalOutputSamples() == 181U * stopwatch::audio::kVoiceOutputSampleRate);
    assert(resampler.totalInputSamples() == 181U * stopwatch::audio::kVoiceInputSampleRate);

    resampler.reset();
    std::array<int16_t, 100> smallInput = {};
    std::array<int16_t, 1> smallOutput = {};
    assert(resampler.process(smallInput.data(), smallInput.size(), smallOutput.data(), smallOutput.size(), outputCount) ==
           stopwatch::audio::VoiceResamplerStatus::OutputFull);
    assert(outputCount == 0);
    assert(resampler.totalOutputSamples() == 0);
    std::array<int16_t, 40> retryOutput = {};
    assert(resampler.process(smallInput.data(), smallInput.size(), retryOutput.data(), retryOutput.size(), outputCount) ==
           stopwatch::audio::VoiceResamplerStatus::Ok);
    assert(outputCount == 36);
    assert(resampler.process(nullptr, 1, smallOutput.data(), smallOutput.size(), outputCount) ==
           stopwatch::audio::VoiceResamplerStatus::InvalidArgument);

    stopwatch::audio::CapturePipeline pipeline;
    std::vector<int16_t> pipelineOutput(stopwatch::audio::kVoiceOutputSampleRate * 2);
    assert(pipeline.start(pipelineOutput.data(), pipelineOutput.size()));
    assert(!pipeline.start(pipelineOutput.data(), pipelineOutput.size()));
    assert(pipeline.status() == stopwatch::audio::CapturePipelineStatus::Capturing);
    assert(pipeline.process(speechBand.data(), speechBand.size()) ==
           stopwatch::audio::CapturePipelineStatus::Capturing);
    assert(pipeline.sampleCount() == stopwatch::audio::kVoiceOutputSampleRate);
    assert(pipeline.finish());
    assert(pipeline.status() == stopwatch::audio::CapturePipelineStatus::Complete);
    assert(!pipeline.finish());
    pipeline.cancel();
    assert(pipeline.sampleCount() == 0);
    assert(pipeline.status() == stopwatch::audio::CapturePipelineStatus::Cancelled);

    assert(pipeline.start(pipelineOutput.data(), pipelineOutput.size()));
    assert(!pipeline.finish());
    assert(pipeline.status() == stopwatch::audio::CapturePipelineStatus::Capturing);
    const std::vector<int16_t> minimumInput(stopwatch::audio::kVoiceInputSampleRate / 4, 1000);
    assert(pipeline.process(minimumInput.data(), minimumInput.size()) ==
           stopwatch::audio::CapturePipelineStatus::Capturing);
    assert(pipeline.sampleCount() == stopwatch::audio::kVoiceMinimumOutputSamples);
    assert(pipeline.finish());

    assert(pipeline.start(pipelineOutput.data(), pipelineOutput.size()));
    pipeline.failInput();
    assert(pipeline.status() == stopwatch::audio::CapturePipelineStatus::InputError);
    assert(pipeline.process(speechBand.data(), speechBand.size()) ==
           stopwatch::audio::CapturePipelineStatus::InputError);
    return 0;
}
