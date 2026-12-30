/*
 * SPDX-License-Identifier: MIT
 */
#include "audio_voice_resampler.h"

#include <algorithm>
#include <array>
#include <cmath>

namespace stopwatch::audio {
namespace {

// Symmetric 32-tap Hamming-windowed low-pass, normalized for unity DC gain.
// The 7.2 kHz cutoff leaves transition margin below the 8 kHz output Nyquist.
constexpr std::array<float, 32> coefficients = {
    -0.0003134747f, 0.0014504191f, 0.0026461014f, 0.0010473687f,
    -0.0042876065f, -0.0087521904f, -0.0040072254f, 0.0113965747f,
    0.0235572657f, 0.0120203642f, -0.0256574269f, -0.0577391317f,
    -0.0350163968f, 0.0653244408f, 0.2072411554f, 0.3110897623f,
    0.3110897623f, 0.2072411554f, 0.0653244408f, -0.0350163968f,
    -0.0577391317f, -0.0256574269f, 0.0120203642f, 0.0235572657f,
    0.0113965747f, -0.0040072254f, -0.0087521904f, -0.0042876065f,
    0.0010473687f, 0.0026461014f, 0.0014504191f, -0.0003134747f,
};

}  // namespace

void VoiceResampler::reset()
{
    _history.fill(0.0f);
    _history_write = 0;
    _phase = 0;
    _total_input_samples = 0;
    _total_output_samples = 0;
}

float VoiceResampler::filteredSample() const
{
    float value = 0.0f;
    std::size_t index = _history_write;
    for (std::size_t tap = 0; tap < tapCount; ++tap) {
        index = index == 0 ? tapCount - 1 : index - 1;
        value += _history[index] * coefficients[tap];
    }
    return value;
}

VoiceResamplerStatus VoiceResampler::process(const int16_t* input, std::size_t inputCount,
                                             int16_t* output, std::size_t outputCapacity,
                                             std::size_t& outputCount)
{
    outputCount = 0;
    if ((inputCount > 0 && input == nullptr) || (outputCapacity > 0 && output == nullptr)) {
        return VoiceResamplerStatus::InvalidArgument;
    }
    const uint64_t phaseTotal = static_cast<uint64_t>(_phase) +
                                static_cast<uint64_t>(inputCount) * kVoiceOutputSampleRate;
    const std::size_t requiredOutput = static_cast<std::size_t>(phaseTotal / kVoiceInputSampleRate);
    if (requiredOutput > outputCapacity) {
        return VoiceResamplerStatus::OutputFull;
    }
    for (std::size_t inputIndex = 0; inputIndex < inputCount; ++inputIndex) {
        _history[_history_write] = static_cast<float>(input[inputIndex]);
        _history_write = (_history_write + 1) % tapCount;
        _phase += kVoiceOutputSampleRate;
        if (_phase < kVoiceInputSampleRate) {
            continue;
        }
        _phase -= kVoiceInputSampleRate;
        const float sample = std::clamp(filteredSample(), -32768.0f, 32767.0f);
        output[outputCount++] = static_cast<int16_t>(std::lround(sample));
        ++_total_output_samples;
    }
    _total_input_samples += inputCount;
    return VoiceResamplerStatus::Ok;
}

}  // namespace stopwatch::audio
