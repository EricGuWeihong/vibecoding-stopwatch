/*
 * SPDX-FileCopyrightText: 2026 M5Stack Technology CO LTD
 *
 * SPDX-License-Identifier: MIT
 */
#include "hal.h"
#include "audio_capture_pipeline.h"
#include "audio_opus_packets.h"

#include <opus_encoder.h>
#include "utils/settings/settings.h"
#include <algorithm>
#include <cmath>
#include <memory>
#include <mooncake_log.h>
#include <driver/i2s_std.h>
#include <esp_heap_caps.h>
#include <esp_log.h>
#include <esp_dsp.h>
#include <esp_codec_dev.h>
#include <esp_codec_dev_defaults.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/idf_additions.h>
#include <mutex>

static const std::string_view _tag = "HAL-Audio";

#define I2S_PORT         I2S_NUM_0
#define I2S_MCLK_PIN     (gpio_num_t)18
#define I2S_BCLK_PIN     (gpio_num_t)17
#define I2S_DADC_IN_PIN  (gpio_num_t)16
#define I2S_LRCK_PIN     (gpio_num_t)15
#define I2S_DDAC_OUT_PIN (gpio_num_t)21

static class AudioCodec {
public:
    static constexpr int sample_rate       = 44100;
    static constexpr int spectrum_fft_size = 512;
    static constexpr int spectrum_hop_size = 256;
    static constexpr uint32_t notify_playback = 1u << 0;
    static constexpr uint32_t notify_spectrum = 1u << 1;
    static constexpr uint32_t notify_voice_start = 1u << 2;
    static constexpr uint32_t notify_voice_finish = 1u << 3;
    static constexpr uint32_t notify_voice_cancel = 1u << 4;
    /** 20 ms frames match the Ogg granule arithmetic on the desktop. */
    static constexpr int kVoiceOpusFrameMs = 20;
    /**
     * Opus stores roughly 3 KB/s, so this holds about a minute at an eighth of
     * what the same duration of PCM required. Deliberately conservative: TLS
     * setup began failing with MBEDTLS_ERR_SSL_ALLOC_FAILED at 576 KiB.
     */
    static constexpr std::size_t kVoiceOpusStorageBytes = 192 * 1024;

    void init(i2c_master_bus_handle_t i2c_bus)
    {
        _silence_buffer.resize(sample_rate * 0.1);
        _silence_buffer.assign(_silence_buffer.size(), 0);
        _spectrum_init();

        _i2s_init();

        audio_codec_i2s_cfg_t i2s_cfg = {
            .rx_handle = _rx_handle,
            .tx_handle = _tx_handle,
        };
        _data_if = audio_codec_new_i2s_data(&i2s_cfg);

        audio_codec_i2c_cfg_t i2c_cfg = {.addr = ES8311_CODEC_DEFAULT_ADDR, .bus_handle = i2c_bus};
        _ctrl_if                      = audio_codec_new_i2c_ctrl(&i2c_cfg);

        _gpio_if = audio_codec_new_gpio();

        es8311_codec_cfg_t es8311_cfg = {
            .ctrl_if     = _ctrl_if,
            .gpio_if     = _gpio_if,
            .codec_mode  = ESP_CODEC_DEV_WORK_MODE_BOTH,
            .pa_pin      = GPIO_NUM_NC,
            .pa_reverted = false,
            .use_mclk    = true,
        };
        _codec_if = es8311_codec_new(&es8311_cfg);

        esp_codec_dev_cfg_t dev_cfg = {
            .dev_type = ESP_CODEC_DEV_TYPE_IN_OUT,
            .codec_if = _codec_if,
            .data_if  = _data_if,
        };
        _codec_dev = esp_codec_dev_new(&dev_cfg);

        esp_codec_dev_set_in_gain(_codec_dev, 30.0);

        esp_codec_dev_sample_info_t fs = {
            .bits_per_sample = 16,
            .channel         = 1,
            .sample_rate     = sample_rate,
        };
        esp_codec_dev_open(_codec_dev, &fs);

        // Serial capture of the crash showed "stack overflow in task
        // audio_task" at 20 KiB, and the device reports only ~49 KiB of free
        // internal RAM with a 28 KiB largest block - so a bigger internal stack
        // is not available. The stack is placed in PSRAM instead, which lifts
        // the ceiling: this task only reads I2S and runs the encoder, neither
        // of which touches the stack with the cache disabled.
        const BaseType_t taskCreated = xTaskCreateWithCaps(
            [](void* obj) { static_cast<AudioCodec*>(obj)->_task_entry(); },
            "audio_task", 64 * 1024, this, 5, &_task_handle,
            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        if (taskCreated != pdPASS) {
            _task_handle = nullptr;
            mclog::tagError(_tag, "audio task creation failed");
        }
    }

    void updateSpectrum(Hal::AudioSpectrumFrame& frame)
    {
        if (_spectrum_available == false || _task_handle == nullptr) {
            return;
        }
        {
            std::lock_guard<std::mutex> lock(_mutex);
            _spectrum_requested = true;
        }
        xTaskNotify(_task_handle, notify_spectrum, eSetBits);
        std::lock_guard<std::mutex> lock(_mutex);
        frame = _latest_spectrum;
    }

    void setVolume(int volume)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        esp_codec_dev_set_out_vol(_codec_dev, volume);
    }

    int getVolume()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        int volume = 0;
        esp_codec_dev_get_out_vol(_codec_dev, &volume);
        return volume;
    }

    void setMicGain(float gain)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        _pending_voice_gain = gain;
    }

    void play(std::vector<int16_t>& data, bool async)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        if (_task_handle == nullptr) {
            mclog::tagError(_tag, "audio playback rejected because audio task is unavailable");
            return;
        }
        if (_voice_pipeline.capturing() || _voice_start_pending) {
            mclog::tagWarn(_tag, "audio playback rejected while voice capture is active");
            return;
        }
        if (async) {
            // Support interruption: overwrite data and notify task
            _audio_data = data;
            _is_playing = true;
            xTaskNotify(_task_handle, notify_playback, eSetBits);
        } else {
            if (_is_playing) {
                mclog::tagWarn(_tag, "audio is playing");
                return;
            }
            _write(data);
        }
    }

    bool startVoiceCapture(float gain)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        if (_task_handle == nullptr || _codec_dev == nullptr) {
            _voice_public_status = Hal::VoiceCaptureStatus::InvalidState;
            return false;
        }
        if (_voice_pipeline.capturing() || _voice_start_pending) {
            return false;
        }
        if (_is_playing) {
            _voice_public_status = Hal::VoiceCaptureStatus::Busy;
            return false;
        }
        if (_voice_pcm == nullptr) {
            // Only one encoder frame of PCM is ever live: it is encoded and
            // dropped immediately. Holding the whole take as PCM cost 1.92 MB
            // and made the upload seven times slower than real time.
            _voice_pcm = static_cast<int16_t*>(heap_caps_malloc(
                stopwatch::audio::kVoiceOpusStagingSamples * sizeof(int16_t),
                MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        }
        if (_voice_opus_storage == nullptr) {
            _voice_opus_storage = static_cast<uint8_t*>(heap_caps_malloc(
                kVoiceOpusStorageBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        }
        if (_voice_encoder == nullptr) {
            _voice_encoder = new (std::nothrow) OpusEncoderWrapper(
                static_cast<int>(stopwatch::audio::kVoiceOutputSampleRate), 1, kVoiceOpusFrameMs);
            // The wrapper defaults to complexity 0 and documents that 5 nearly
            // saturates an ESP32C3. Raising it costs CPU *and* stack on a task
            // that already overflowed, so the default is left alone.

        }
        if (_voice_pcm == nullptr || _voice_opus_storage == nullptr || _voice_encoder == nullptr) {
            _voice_public_status = Hal::VoiceCaptureStatus::AllocationFailed;
            return false;
        }
        ESP_LOGW("HAL-Audio", "VOICE_MEM internal_free=%u internal_largest=%u "
                 "psram_free=%u psram_largest=%u",
                 static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL)),
                 static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL)),
                 static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)),
                 static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)));
        _pending_voice_gain = gain;
        _voice_start_pending = true;
        _voice_public_status = Hal::VoiceCaptureStatus::Idle;
        xTaskNotify(_task_handle, notify_voice_start, eSetBits);
        return true;
    }

    bool finishVoiceCapture()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        if (_task_handle == nullptr) {
            return false;
        }
        if (_voice_finish_pending) {
            return true;
        }
        if (!_voice_pipeline.capturing()) {
            return false;
        }
        _voice_finish_pending = true;
        _voice_public_status = Hal::VoiceCaptureStatus::Finishing;
        xTaskNotify(_task_handle, notify_voice_finish, eSetBits);
        return true;
    }

    void cancelVoiceCapture()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        if (_task_handle != nullptr && (_voice_pipeline.capturing() || _voice_start_pending)) {
            xTaskNotify(_task_handle, notify_voice_cancel, eSetBits);
        }
    }

    Hal::VoiceCaptureStatus voiceCaptureStatus()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        return _voice_public_status;
    }

    std::size_t voiceCaptureSampleCount()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        return _voice_pipeline.sampleCount();
    }

    bool copyVoiceCapture(int16_t* output, std::size_t outputCapacity, std::size_t& outputCount)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        outputCount = 0;
        if (_voice_pipeline.status() != stopwatch::audio::CapturePipelineStatus::Complete ||
            output == nullptr || outputCapacity < _voice_pipeline.sampleCount()) {
            return false;
        }
        outputCount = _voice_pipeline.sampleCount();
        std::copy_n(_voice_pipeline.data(), outputCount, output);
        return true;
    }

    /**
     * Reads encoded Opus packets by byte offset, never splitting one: the
     * desktop wraps each packet in an Ogg page and a fragment is undecodable.
     */
    bool readVoiceOpus(std::size_t byteOffset, uint8_t* output, std::size_t outputCapacity,
                       std::size_t& bytesWritten, std::size_t& packetsWritten)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        const auto status = _voice_pipeline.status();
        if (status != stopwatch::audio::CapturePipelineStatus::Complete &&
            status != stopwatch::audio::CapturePipelineStatus::Capturing) {
            bytesWritten = 0;
            packetsWritten = 0;
            return false;
        }
        return _voice_opus.readFrom(byteOffset, output, outputCapacity, bytesWritten, packetsWritten);
    }

    std::size_t voiceOpusBytes()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        return _voice_opus.totalBytes();
    }

    bool discardVoiceOpusThrough(std::size_t absoluteByteOffset)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        return _voice_opus.discardThrough(absoluteByteOffset);
    }

    std::size_t voiceCapturedSeconds()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        return _voice_pipeline.totalOutputSamples() / stopwatch::audio::kVoiceOutputSampleRate;
    }

    bool readVoiceCapture(std::size_t offsetSamples, int16_t* output,
                          std::size_t outputCapacity, std::size_t& outputCount)
    {
        std::lock_guard<std::mutex> lock(_mutex);
        outputCount = 0;
        const std::size_t sampleCount = _voice_pipeline.sampleCount();
        const auto status = _voice_pipeline.status();
        // Reading while still capturing is what lets the upload stream run
        // concurrently with the recording; requiring Complete kept the cloud
        // ASR idle for the whole recording. A short read is normal here and
        // means "no new samples yet", not a failure.
        if ((status != stopwatch::audio::CapturePipelineStatus::Complete &&
             status != stopwatch::audio::CapturePipelineStatus::Capturing) ||
            output == nullptr || outputCapacity == 0 || offsetSamples > sampleCount) {
            return false;
        }
        outputCount = std::min(outputCapacity, sampleCount - offsetSamples);
        std::copy_n(_voice_pipeline.data() + offsetSamples, outputCount, output);
        return true;
    }

    void discardVoiceCapture()
    {
        std::lock_guard<std::mutex> lock(_mutex);
        if (_voice_pipeline.capturing() || _voice_start_pending) {
            if (_task_handle != nullptr) {
                xTaskNotify(_task_handle, notify_voice_cancel, eSetBits);
            }
            return;
        }
        _voice_pipeline.cancel();
        if (_voice_pcm != nullptr) {
            heap_caps_free(_voice_pcm);
            _voice_pcm = nullptr;
        }
        _release_voice_opus();
        _voice_public_status = Hal::VoiceCaptureStatus::Idle;
    }

private:
    void _task_entry()
    {
        mclog::tagInfo(_tag, "start audio play task");
        std::vector<int16_t> current_data;

        while (1) {
            bool voiceCapturing = false;
            {
                std::lock_guard<std::mutex> lock(_mutex);
                voiceCapturing = _voice_pipeline.capturing();
            }
            uint32_t notifications = 0;
            xTaskNotifyWait(0, UINT32_MAX, &notifications, voiceCapturing ? 0 : portMAX_DELAY);
            {
                std::lock_guard<std::mutex> lock(_mutex);
                // A cancel and a start can arrive in the same wake-up because
                // task notifications coalesce. Cancelling first is correct, but
                // dropping the newer start left capture stopped with no reason
                // reported - observed as captureStatus=Cancelled, 0 bytes.
                const bool restartAfterCancel =
                    (notifications & notify_voice_cancel) != 0 &&
                    (notifications & notify_voice_start) != 0;
                if ((notifications & notify_voice_cancel) != 0) {
                    _voice_start_pending = restartAfterCancel;
                    _voice_finish_pending = false;
                    _voice_pipeline.cancel();
                    // Keep the buffers when a start is riding the same wake-up:
                    // they are owned by startVoiceCapture() on the caller's
                    // thread, and freeing them here would leave the restart with
                    // a null staging buffer.
                    if (!restartAfterCancel) {
                        if (_voice_pcm != nullptr) {
                            heap_caps_free(_voice_pcm);
                            _voice_pcm = nullptr;
                        }
                        _release_voice_opus();
                    }
                    _voice_public_status = restartAfterCancel ? Hal::VoiceCaptureStatus::Idle
                                                              : Hal::VoiceCaptureStatus::Cancelled;
                }
                if (((notifications & notify_voice_start) != 0 || restartAfterCancel) &&
                    _voice_start_pending) {
                    _voice_start_pending = false;
                    _voice_finish_pending = false;
                    esp_codec_dev_set_in_gain(_codec_dev, _pending_voice_gain);
                    _voice_opus.reset(_voice_opus_storage, kVoiceOpusStorageBytes);
            // Reserve once: the encode path runs every 20 ms and reallocating
            // there fragments the heap and adds jitter.
            _voice_frame.reserve(stopwatch::audio::kVoiceOpusFrameSamples);
            _voice_encoded.reserve(stopwatch::audio::OpusPacketBuffer::kMaxPacketBytes);
            if (_voice_encoder != nullptr) _voice_encoder->ResetState();
            if (_voice_pipeline.start(_voice_pcm, stopwatch::audio::kVoiceOpusStagingSamples)) {
                        _voice_public_status = Hal::VoiceCaptureStatus::Capturing;
                    } else {
                        _voice_public_status = Hal::VoiceCaptureStatus::InvalidState;
                    }
                }
                if ((notifications & notify_voice_finish) != 0) {
                    _voice_finish_pending = true;
                }
                // The latch is the source of truth, not a single task notification.
                // This makes Finish reliable even if the audio task was inside an I2S
                // read when the user pressed the shoulder key.
                if (_voice_finish_pending && _voice_pipeline.finish()) {
                    _voice_finish_pending = false;
                    _voice_public_status = Hal::VoiceCaptureStatus::Complete;
                }
                if ((notifications & notify_spectrum) != 0) {
                    _spectrum_requested = true;
                }
                voiceCapturing = _voice_pipeline.capturing();
            }

            if (voiceCapturing) {
                if (!_capture_hop(true)) {
                    std::lock_guard<std::mutex> lock(_mutex);
                    _voice_finish_pending = false;
                    if (_voice_pipeline.status() == stopwatch::audio::CapturePipelineStatus::SessionLimit) {
                        _voice_public_status = Hal::VoiceCaptureStatus::SessionLimit;
                    } else if (_voice_pipeline.status() == stopwatch::audio::CapturePipelineStatus::Capturing) {
                        _voice_pipeline.failInput();
                        _voice_public_status = Hal::VoiceCaptureStatus::InputError;
                    }
                }
                continue;
            }

            bool shouldCaptureSpectrum = false;
            {
                std::lock_guard<std::mutex> lock(_mutex);
                shouldCaptureSpectrum = _spectrum_requested;
                _spectrum_requested = false;
            }
            if (shouldCaptureSpectrum) {
                _capture_hop(false);
            }

            if ((notifications & notify_playback) != 0) while (true) {
                // Fetch data safely
                {
                    std::lock_guard<std::mutex> lock(_mutex);
                    if (_audio_data.empty()) {
                        _is_playing = false;
                        break;
                    }
                    current_data = _audio_data;
                    _audio_data.clear();
                    _is_playing = true;
                }

                if (current_data.empty()) {
                    break;
                }

                size_t offset        = 0;
                size_t total_samples = current_data.size();
                bool interrupted     = false;
                // Chunk size in samples (e.g. 1024 bytes = 512 samples)
                const size_t CHUNK_SAMPLES = 512;

                while (offset < total_samples) {
                    // Check for interruption (new play request)
                    uint32_t playbackNotifications = 0;
                    if (xTaskNotifyWait(0, notify_playback, &playbackNotifications, 0) == pdTRUE &&
                        (playbackNotifications & notify_playback) != 0) {
                        // mclog::tagInfo(_tag, "playback interrupted");
                        interrupted = true;
                        break;
                    }

                    size_t remain        = total_samples - offset;
                    size_t write_samples = (remain > CHUNK_SAMPLES) ? CHUNK_SAMPLES : remain;

                    esp_codec_dev_write(_codec_dev, (void*)&current_data[offset], write_samples * sizeof(int16_t));
                    offset += write_samples;
                }

                if (interrupted) {
                    // Stop current playback immediately and flush DMA
                    i2s_channel_disable(_tx_handle);
                    i2s_channel_enable(_tx_handle);
                    continue;
                }

                // Normal finish, play silence to avoid pop/waiting
                esp_codec_dev_write(_codec_dev, (void*)_silence_buffer.data(),
                                    _silence_buffer.size() * sizeof(int16_t));
            }
        }
    }

    void _write(const std::vector<int16_t>& data)
    {
        esp_codec_dev_write(_codec_dev, (void*)data.data(), data.size() * sizeof(int16_t));
        esp_codec_dev_write(_codec_dev, (void*)_silence_buffer.data(), _silence_buffer.size() * sizeof(int16_t));
    }

    void _i2s_init()
    {
        mclog::tagInfo(_tag, "i2s init");

        i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(I2S_PORT, I2S_ROLE_MASTER);
        i2s_std_config_t std_cfg   = {
            .clk_cfg  = I2S_STD_CLK_DEFAULT_CONFIG(sample_rate),
            .slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO),
            .gpio_cfg =
                {
                    .mclk = I2S_MCLK_PIN,
                    .bclk = I2S_BCLK_PIN,
                    .ws   = I2S_LRCK_PIN,
                    .dout = I2S_DDAC_OUT_PIN,
                    .din  = I2S_DADC_IN_PIN,
                },
        };

        ESP_ERROR_CHECK(i2s_new_channel(&chan_cfg, &_tx_handle, &_rx_handle));
        ESP_ERROR_CHECK(i2s_channel_init_std_mode(_tx_handle, &std_cfg));
        ESP_ERROR_CHECK(i2s_channel_init_std_mode(_rx_handle, &std_cfg));
        ESP_ERROR_CHECK(i2s_channel_enable(_tx_handle));
        ESP_ERROR_CHECK(i2s_channel_enable(_rx_handle));
    }

    void _spectrum_init()
    {
        esp_err_t ret = dsps_fft2r_init_fc32(nullptr, spectrum_fft_size);
        if (ret != ESP_OK) {
            mclog::tagError(_tag, "fft init failed: {}", ret);
            return;
        }

        dsps_wind_hann_f32(_spectrum_window.data(), spectrum_fft_size);

        constexpr int max_bin = spectrum_fft_size / 2;
        const float nyquist   = static_cast<float>(sample_rate) * 0.5f;
        const float min_hz    = static_cast<float>(sample_rate) / static_cast<float>(spectrum_fft_size);
        const float log_min   = std::log10(min_hz);
        const float log_max   = std::log10(nyquist);

        _band_bin_edges[0] = 1;
        for (std::size_t i = 1; i < Hal::AudioSpectrumFrame::bandCount; ++i) {
            float t            = static_cast<float>(i) / static_cast<float>(Hal::AudioSpectrumFrame::bandCount);
            float edge_hz      = std::pow(10.0f, log_min + (log_max - log_min) * t);
            int edge_bin       = static_cast<int>(std::lround(edge_hz * spectrum_fft_size / sample_rate));
            int min_edge       = _band_bin_edges[i - 1] + 1;
            int max_edge       = max_bin - static_cast<int>(Hal::AudioSpectrumFrame::bandCount - i);
            _band_bin_edges[i] = std::clamp(edge_bin, min_edge, max_edge);
        }
        _band_bin_edges[Hal::AudioSpectrumFrame::bandCount] = max_bin;
        _spectrum_available                                 = true;
    }

    void _release_voice_opus()
    {
        _voice_opus.reset(nullptr, 0);
        if (_voice_opus_storage != nullptr) {
            heap_caps_free(_voice_opus_storage);
            _voice_opus_storage = nullptr;
        }
        delete _voice_encoder;
        _voice_encoder = nullptr;
    }

    /** Encodes any complete frame sitting in the pipeline and drains it. */
    bool _encode_ready_frames()
    {
        if (_voice_encoder == nullptr) return false;
        while (_voice_pipeline.sampleCount() >= stopwatch::audio::kVoiceOpusFrameSamples) {
            if (_voice_opus.full()) {
                // This now holds only Bridge-unacknowledged packets. If it fills,
                // transport has stopped keeping up and continuing would drop
                // speech. Report a capture error instead of silently finishing
                // and starting recognition while the wearer is still talking.
                return false;
            }
            _voice_frame.assign(_voice_pipeline.data(),
                                _voice_pipeline.data() + stopwatch::audio::kVoiceOpusFrameSamples);
            // Consume exactly one frame; draining everything would discard the
            // samples the resampler had already produced beyond it.
            _voice_pipeline.consume(stopwatch::audio::kVoiceOpusFrameSamples);
            _voice_encoded.clear();
            // This overload does not buffer: it demands exactly one frame and
            // fails only on a real fault (no encoder, wrong size, encode error).
            // Skipping those silently discarded audio and hid the cause.
            if (!_voice_encoder->Encode(std::move(_voice_frame), _voice_encoded)) return false;
            // DTX can legitimately emit nothing for a silent frame.
            if (_voice_encoded.empty()) continue;
            if (!_voice_opus.append(_voice_encoded.data(), _voice_encoded.size())) return false;
        }
        return true;
    }

    bool _capture_hop(bool captureVoice)
    {
        esp_err_t ret = esp_codec_dev_read(_codec_dev, _spectrum_pcm_hop.data(), sizeof(int16_t) * spectrum_hop_size);
        if (ret != ESP_OK) {
            return false;
        }

        std::move(_spectrum_time_domain.begin() + spectrum_hop_size, _spectrum_time_domain.end(),
                  _spectrum_time_domain.begin());

        for (int i = 0; i < spectrum_hop_size; ++i) {
            _spectrum_time_domain[spectrum_fft_size - spectrum_hop_size + i] =
                static_cast<float>(_spectrum_pcm_hop[i]) / 32768.0f;
        }

        _spectrum_samples_ready = std::min<std::size_t>(_spectrum_samples_ready + spectrum_hop_size, spectrum_fft_size);
        if (_spectrum_samples_ready >= spectrum_fft_size) {
            Hal::AudioSpectrumFrame nextSpectrum = {};
            _process_spectrum_frame(nextSpectrum);
            std::lock_guard<std::mutex> lock(_mutex);
            _latest_spectrum = nextSpectrum;
        }
        if (captureVoice) {
            std::lock_guard<std::mutex> lock(_mutex);
            const std::size_t voiceInputCount = std::min(
                _spectrum_pcm_hop.size(), _voice_pipeline.remainingInputSamples());
            if (voiceInputCount == 0) {
                _voice_pipeline.finish();
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::Complete;
                return true;
            }
            // Drain completed frames first: the resampler refuses to write when
            // the free space is smaller than its output, so the staging buffer
            // must be emptied before each pass, not after.
            if (!_encode_ready_frames()) {
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::InputError;
                return false;
            }
            const auto status = _voice_pipeline.process(_spectrum_pcm_hop.data(), voiceInputCount);
            if (status == stopwatch::audio::CapturePipelineStatus::SessionLimit) {
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::SessionLimit;
                return false;
            }
            if (status == stopwatch::audio::CapturePipelineStatus::OutputFull) {
                // Distinct from the duration cap: this is a staging-buffer bug,
                // and reporting it as SessionLimit hid exactly that.
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::InputError;
                return false;
            }
            if (!_encode_ready_frames()) {
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::InputError;
                return false;
            }
            if (_voice_pipeline.remainingInputSamples() == 0) {
                _voice_pipeline.finish();
                _voice_finish_pending = false;
                _voice_public_status = Hal::VoiceCaptureStatus::Complete;
            }
            if (status != stopwatch::audio::CapturePipelineStatus::Capturing) {
                _voice_public_status = Hal::VoiceCaptureStatus::InvalidState;
                return false;
            }
        }
        return true;
    }

    void _process_spectrum_frame(Hal::AudioSpectrumFrame& frame)
    {
        float mean = 0.0f;
        for (float sample : _spectrum_time_domain) {
            mean += sample;
        }
        mean /= static_cast<float>(spectrum_fft_size);

        for (int i = 0; i < spectrum_fft_size; ++i) {
            float sample                    = (_spectrum_time_domain[i] - mean) * _spectrum_window[i];
            _spectrum_fft_buffer[i * 2]     = sample;
            _spectrum_fft_buffer[i * 2 + 1] = 0.0f;
        }

        if (dsps_fft2r_fc32(_spectrum_fft_buffer.data(), spectrum_fft_size) != ESP_OK) {
            return;
        }
        if (dsps_bit_rev_fc32(_spectrum_fft_buffer.data(), spectrum_fft_size) != ESP_OK) {
            return;
        }

        float peak_bin_magnitude = 0.0f;
        int peak_bin_index       = 0;
        float top1               = 0.0f;
        float top2               = 0.0f;
        float top3               = 0.0f;

        for (std::size_t band = 0; band < Hal::AudioSpectrumFrame::bandCount; ++band) {
            int start_bin = _band_bin_edges[band];
            int end_bin   = _band_bin_edges[band + 1];
            float energy  = 0.0f;
            float peak    = 0.0f;
            int count     = 0;

            for (int bin = start_bin; bin < end_bin; ++bin) {
                float re  = _spectrum_fft_buffer[bin * 2];
                float im  = _spectrum_fft_buffer[bin * 2 + 1];
                float mag = std::sqrt(re * re + im * im) * (2.0f / static_cast<float>(spectrum_fft_size));
                if (mag > peak_bin_magnitude) {
                    peak_bin_magnitude = mag;
                    peak_bin_index     = bin;
                }
                peak = std::max(peak, mag);
                energy += mag * mag;
                ++count;
            }

            float rms = count > 0 ? std::sqrt(energy / static_cast<float>(count)) : 0.0f;
            float raw = rms * 0.48f + peak * 0.52f;
            float low_emphasis =
                1.12f - 0.22f * (static_cast<float>(band) / static_cast<float>(Hal::AudioSpectrumFrame::bandCount - 1));
            raw *= low_emphasis;

            float floor_alpha = raw < _spectrum_noise_floor[band] ? 0.45f : 0.004f;
            _spectrum_noise_floor[band] += (raw - _spectrum_noise_floor[band]) * floor_alpha;
            raw                       = std::max(raw - (_spectrum_noise_floor[band] * 2.20f + 0.0018f), 0.0f);
            _spectrum_raw_bands[band] = raw;

            if (raw >= top1) {
                top3 = top2;
                top2 = top1;
                top1 = raw;
            } else if (raw >= top2) {
                top3 = top2;
                top2 = raw;
            } else if (raw > top3) {
                top3 = raw;
            }
        }

        float frame_reference = std::max(top1 * 0.80f + top2 * 0.14f + top3 * 0.06f, 0.0015f);
        float norm_alpha      = frame_reference > _spectrum_normalization_level ? 0.44f : 0.16f;
        _spectrum_normalization_level += (frame_reference - _spectrum_normalization_level) * norm_alpha;
        _spectrum_normalization_level = std::clamp(_spectrum_normalization_level, 0.0015f, 1.0f);

        if (peak_bin_magnitude > 0.0f) {
            float refined_bin = static_cast<float>(peak_bin_index);
            if (peak_bin_index > 1 && peak_bin_index < (spectrum_fft_size / 2 - 1)) {
                float left_re      = _spectrum_fft_buffer[(peak_bin_index - 1) * 2];
                float left_im      = _spectrum_fft_buffer[(peak_bin_index - 1) * 2 + 1];
                float right_re     = _spectrum_fft_buffer[(peak_bin_index + 1) * 2];
                float right_im     = _spectrum_fft_buffer[(peak_bin_index + 1) * 2 + 1];
                float center_power = peak_bin_magnitude * peak_bin_magnitude;
                float left_power   = left_re * left_re + left_im * left_im;
                float right_power  = right_re * right_re + right_im * right_im;
                float denom        = left_power - 2.0f * center_power + right_power;

                if (std::fabs(denom) > 1e-9f) {
                    float offset = 0.5f * (left_power - right_power) / denom;
                    refined_bin += std::clamp(offset, -0.5f, 0.5f);
                }
            }
            frame.peakFrequencyHz =
                refined_bin * static_cast<float>(sample_rate) / static_cast<float>(spectrum_fft_size);
        } else {
            frame.peakFrequencyHz = 0.0f;
        }

        for (std::size_t band = 0; band < Hal::AudioSpectrumFrame::bandCount; ++band) {
            float ratio      = _spectrum_raw_bands[band] / _spectrum_normalization_level;
            float normalized = std::clamp(std::pow(ratio, 0.55f), 0.0f, 1.0f);
            if (normalized < 0.035f) {
                normalized = 0.0f;
            }

            float smooth_alpha = normalized > _spectrum_smoothed_bands[band] ? 0.82f : 0.40f;
            _spectrum_smoothed_bands[band] += (normalized - _spectrum_smoothed_bands[band]) * smooth_alpha;
            frame.bands[band] = std::clamp(_spectrum_smoothed_bands[band], 0.0f, 1.0f);
        }
    }

    i2s_chan_handle_t _tx_handle          = NULL;
    i2s_chan_handle_t _rx_handle          = NULL;
    esp_codec_dev_handle_t _codec_dev     = NULL;
    const audio_codec_data_if_t* _data_if = NULL;
    const audio_codec_ctrl_if_t* _ctrl_if = NULL;
    const audio_codec_gpio_if_t* _gpio_if = NULL;
    const audio_codec_if_t* _codec_if     = NULL;

    TaskHandle_t _task_handle                                                    = nullptr;
    std::mutex _mutex;
    std::vector<int16_t> _audio_data;
    std::vector<int16_t> _silence_buffer;
    std::array<int16_t, spectrum_hop_size> _spectrum_pcm_hop                       = {};
    std::array<float, spectrum_fft_size> _spectrum_time_domain                     = {};
    std::array<float, spectrum_fft_size> _spectrum_window                          = {};
    std::array<float, spectrum_fft_size * 2> _spectrum_fft_buffer                  = {};
    std::array<float, Hal::AudioSpectrumFrame::bandCount> _spectrum_raw_bands      = {};
    std::array<float, Hal::AudioSpectrumFrame::bandCount> _spectrum_smoothed_bands = {};
    std::array<float, Hal::AudioSpectrumFrame::bandCount> _spectrum_noise_floor    = {};
    std::array<int, Hal::AudioSpectrumFrame::bandCount + 1> _band_bin_edges        = {};
    stopwatch::audio::CapturePipeline _voice_pipeline;
    int16_t* _voice_pcm                                                            = nullptr;
    uint8_t* _voice_opus_storage                                                   = nullptr;
    OpusEncoderWrapper* _voice_encoder                                             = nullptr;
    stopwatch::audio::OpusPacketBuffer _voice_opus;
    std::vector<int16_t> _voice_frame;
    std::vector<uint8_t> _voice_encoded;
    Hal::AudioSpectrumFrame _latest_spectrum                                       = {};
    std::size_t _spectrum_samples_ready                                            = 0;
    float _spectrum_normalization_level                                            = 0.03f;
    float _pending_voice_gain                                                      = 30.0f;
    bool _spectrum_available                                                       = false;
    bool _spectrum_requested                                                       = false;
    bool _voice_start_pending                                                      = false;
    bool _voice_finish_pending                                                     = false;
    bool _is_playing                                                               = false;
    Hal::VoiceCaptureStatus _voice_public_status                                   = Hal::VoiceCaptureStatus::Idle;
} _audio_codec;

void Hal::audio_init()
{
    mclog::tagInfo(_tag, "init");

    _audio_codec.init(i2c_bus_get_internal_bus_handle(_i2c_bus));

    ioe_speaker_enable(true);

    // Load volume from settings
    setSpeakerVolume(getSpeakerVolume(true), false);
}

void Hal::setSpeakerVolume(int volume, bool saveToSettings)
{
    _spk_volume = volume;
    _spk_volume = uitk::clamp(_spk_volume, 0, 100);

    mclog::tagInfo(_tag, "set speaker volume to {}", _spk_volume);
    _audio_codec.setVolume(_spk_volume);

    if (saveToSettings) {
        Settings settings(std::string(Hal::SettingsNs), true);
        settings.SetInt("spk_vol", _spk_volume);
        mclog::tagInfo(_tag, "volume saved to settings: {}", _spk_volume);
    }
}

int Hal::getSpeakerVolume(bool loadFromSettings)
{
    _spk_volume = _audio_codec.getVolume();

    if (loadFromSettings) {
        Settings settings(std::string(Hal::SettingsNs), false);
        _spk_volume = settings.GetInt("spk_vol", 80);
        _spk_volume = uitk::clamp(_spk_volume, 0, 100);
        mclog::tagInfo(_tag, "volume loaded from settings: {}", _spk_volume);
    }

    return _spk_volume;
}

void Hal::audioPlay(std::vector<int16_t>& data, bool async)
{
    _audio_codec.play(data, async);
}

int Hal::getAudioSampleRate()
{
    return _audio_codec.sample_rate;
}

void Hal::updateAudioSpectrum()
{
    _audio_codec.updateSpectrum(_audio_spectrum);
}

bool Hal::startVoiceCapture(float gain)
{
    return _audio_codec.startVoiceCapture(gain);
}

bool Hal::finishVoiceCapture()
{
    return _audio_codec.finishVoiceCapture();
}

void Hal::cancelVoiceCapture()
{
    _audio_codec.cancelVoiceCapture();
}

Hal::VoiceCaptureStatus Hal::getVoiceCaptureStatus()
{
    return _audio_codec.voiceCaptureStatus();
}

std::size_t Hal::getVoiceCaptureSampleCount()
{
    return _audio_codec.voiceCaptureSampleCount();
}

bool Hal::readVoiceOpus(std::size_t byteOffset, uint8_t* output, std::size_t outputCapacity,
                        std::size_t& bytesWritten, std::size_t& packetsWritten)
{
    return _audio_codec.readVoiceOpus(byteOffset, output, outputCapacity, bytesWritten, packetsWritten);
}

bool Hal::discardVoiceOpusThrough(std::size_t absoluteByteOffset)
{
    return _audio_codec.discardVoiceOpusThrough(absoluteByteOffset);
}

std::size_t Hal::getVoiceOpusBytes()
{
    return _audio_codec.voiceOpusBytes();
}

std::size_t Hal::getVoiceCapturedSeconds()
{
    return _audio_codec.voiceCapturedSeconds();
}

bool Hal::copyVoiceCapture(int16_t* output, std::size_t outputCapacity, std::size_t& outputCount)
{
    return _audio_codec.copyVoiceCapture(output, outputCapacity, outputCount);
}

bool Hal::readVoiceCapture(std::size_t offsetSamples, int16_t* output,
                           std::size_t outputCapacity, std::size_t& outputCount)
{
    return _audio_codec.readVoiceCapture(offsetSamples, output, outputCapacity, outputCount);
}

void Hal::discardVoiceCapture()
{
    _audio_codec.discardVoiceCapture();
}

namespace {

extern const uint8_t _boot_sfx_start[] asm("_binary_boot_sfx_bin_start");
extern const uint8_t _boot_sfx_end[] asm("_binary_boot_sfx_bin_end");

}  // namespace

void Hal::playBootSfx()
{
    mclog::tagInfo(_tag, "play boot sfx");

    const std::size_t byte_count = _boot_sfx_end - _boot_sfx_start;
    if (byte_count == 0 || (byte_count % sizeof(int16_t)) != 0) {
        mclog::tagError(_tag, "boot sfx binary has invalid size: {}", byte_count);
        return;
    }

    const auto* samples     = reinterpret_cast<const int16_t*>(_boot_sfx_start);
    const std::size_t count = byte_count / sizeof(int16_t);
    std::vector<int16_t> pcm(samples, samples + count);

    audioPlay(pcm, true);
}
