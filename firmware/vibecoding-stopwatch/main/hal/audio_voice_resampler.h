/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <limits>

namespace stopwatch::audio {

inline constexpr uint32_t kVoiceInputSampleRate = 44100;
inline constexpr uint32_t kVoiceOutputSampleRate = 16000;
inline constexpr std::size_t kVoiceMinimumOutputSamples = kVoiceOutputSampleRate / 4;
/**
 * Recording length cap. PCM held the whole take in RAM at 32 KB/s, so 60 s cost
 * 1.92 MB and was the binding constraint. Opus stores about 3 KB/s, so the same
 * memory budget buys minutes instead of a minute.
 */
/** One encoder frame: 20 ms at 16 kHz, matching the Ogg granule arithmetic. */
inline constexpr std::size_t kVoiceOpusFrameSamples = kVoiceOutputSampleRate / 50;
/**
 * The PCM staging buffer must hold a whole frame *plus* one resampler pass:
 * the resampler refuses to write when the remaining space is smaller than its
 * output (~93 samples per 256-sample hop), so a buffer sized to exactly one
 * frame reports OutputFull before a single frame is ever completed.
 */
inline constexpr std::size_t kVoiceOpusStagingSamples = kVoiceOpusFrameSamples * 2;

enum class VoiceResamplerStatus : uint8_t {
    Ok,
    InvalidArgument,
    OutputFull,
    SessionLimit,
};

class VoiceResampler {
public:
    void reset();
    VoiceResamplerStatus process(const int16_t* input, std::size_t inputCount,
                                 int16_t* output, std::size_t outputCapacity,
                                 std::size_t& outputCount);
    std::size_t totalOutputSamples() const { return _total_output_samples; }
    std::size_t totalInputSamples() const { return _total_input_samples; }
    // Capture duration is user-controlled. Memory stays bounded by the rolling
    // acknowledged Opus window rather than by a fixed sample-count deadline.
    std::size_t remainingInputSamples() const { return std::numeric_limits<std::size_t>::max(); }

private:
    static constexpr std::size_t tapCount = 32;
    std::array<float, tapCount> _history = {};
    std::size_t _history_write = 0;
    uint32_t _phase = 0;
    std::size_t _total_input_samples = 0;
    std::size_t _total_output_samples = 0;

    float filteredSample() const;
};

}  // namespace stopwatch::audio
