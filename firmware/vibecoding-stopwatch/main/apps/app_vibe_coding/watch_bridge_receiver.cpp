/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_receiver.h"

#include "watch_base64.h"

#include "watch_bridge_envelope.h"
#include "watch_bridge_ble.h"
#include "watch_bridge_ble_gate.h"

#include <esp_http_client.h>
#include <esp_heap_caps.h>
#include <esp_random.h>
#include <esp_log.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <ssid_manager.h>
#include <wifi_manager.h>
#include <algorithm>
#include <ctime>
#include <hal/hal.h>
#include <mbedtls/base64.h>
#include <mbedtls/sha256.h>
#include <cstdlib>
#include <new>
#include <string>
#include <utility>

namespace vibecoding {
namespace {

constexpr const char* kTag = "VibeBridge";
constexpr uint32_t kMaxBackoffMs = 60000;
constexpr uint32_t kBleStopSupervisorMs = 3000;
// Capture reports Idle until the audio task picks up the start notification;
// beyond this the session fails with a diagnostic instead of stalling.
constexpr uint32_t kVoiceCaptureStallMs = 3000;
/** libopus reports this for a 20 ms frame; the desktop needs it for OpusHead. */
constexpr uint32_t kVoiceOpusPreSkip = 312;
// Every Bridge certificate created by the desktop pairing flow contains this
// stable SAN. The CA is still the exact certificate pinned during pairing;
// separating its verified name from the URL lets a trusted host move between
// DHCP addresses without weakening certificate or key verification.
constexpr const char* kBridgeCertificateName = "localhost";

struct HttpResponseBuffer {
    std::string bytes;
    bool overflow = false;
};

struct HttpClientGuard {
    esp_http_client_handle_t handle = nullptr;
    ~HttpClientGuard() { if (handle) esp_http_client_cleanup(handle); }
};

/** Never freed: the receiver is a process-lifetime singleton. */
WatchBridgeState& allocateSnapshotStorage()
{
    void* memory = heap_caps_malloc(sizeof(WatchBridgeState), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!memory) memory = heap_caps_malloc(sizeof(WatchBridgeState), MALLOC_CAP_8BIT);
    if (!memory) std::abort();
    return *new (memory) WatchBridgeState();
}

}  // namespace

WatchBridgeReceiver::WatchBridgeReceiver()
    : _snapshot(allocateSnapshotStorage()), _snapshot_staging(allocateSnapshotStorage())
{
    initializeOfflineWatchBridgeState(_snapshot);
    initializeOfflineWatchBridgeState(_snapshot_staging);
}

WatchBridgeReceiver& GetWatchBridgeReceiver()
{
    static WatchBridgeReceiver receiver;
    return receiver;
}

const char* receiverStatusText(ReceiverStatus status)
{
    switch (status) {
        case ReceiverStatus::ConfigMissing: return "PAIR DEVICE";
        case ReceiverStatus::ConfigInvalid: return "CONFIG ERROR";
        case ReceiverStatus::WifiMissing: return "ADD WI-FI";
        case ReceiverStatus::WifiConnecting: return "WI-FI...";
        case ReceiverStatus::BridgeConnecting: return "BRIDGE...";
        case ReceiverStatus::Online: return "ONLINE";
        case ReceiverStatus::Backoff: return "RETRYING";
        case ReceiverStatus::AuthError: return "AUTH ERROR";
        case ReceiverStatus::BleAdvertising: return "BLE READY";
        case ReceiverStatus::BleConnecting: return "BLUETOOTH...";
        case ReceiverStatus::TransportFault: return "RADIO ERROR";
        case ReceiverStatus::Disabled:
        default:
            return "OFFLINE";
    }
}

void WatchBridgeReceiver::start()
{
    bool expected = false;
    if (!_started.compare_exchange_strong(expected, true)) {
        return;
    }

    const uint8_t storedPreference =
        loadTransportPreferenceByte(static_cast<uint8_t>(TransportPreference::WifiOnly));
    if (storedPreference <= static_cast<uint8_t>(TransportPreference::BleOnly)) {
        _transport_preference.store(static_cast<TransportPreference>(storedPreference));
    }

    const BridgeConfigStatus configStatus = loadBridgeDeviceConfig(_config);
    if (configStatus != BridgeConfigStatus::Ready) {
        setStatus(configStatus == BridgeConfigStatus::Disabled ? ReceiverStatus::Disabled
                  : configStatus == BridgeConfigStatus::Missing ? ReceiverStatus::ConfigMissing
                                                               : ReceiverStatus::ConfigInvalid);
        return;
    }
    if (SsidManager::GetInstance().GetSsidList().empty()) {
        setStatus(ReceiverStatus::WifiMissing);
        return;
    }

    auto& wifi = WifiManager::GetInstance();
    WifiManagerConfig wifiConfig;
    wifiConfig.ssid_prefix = "VibeCoding";
    wifiConfig.station_scan_min_interval_seconds = 5;
    wifiConfig.station_scan_max_interval_seconds = 120;
    if (!wifi.Initialize(wifiConfig)) {
        setStatus(ReceiverStatus::Backoff);
        return;
    }
    wifi.StartStation();
    wifi.SetPowerSaveLevel(WifiPowerSaveLevel::BALANCED);
    _wifi_started.store(true);
    _lease_epoch = beginBridgeLeaseEpoch();
    resetEnvelopeSession();
    _transport_ready.store(_lease_epoch != 0);
    setStatus(ReceiverStatus::WifiConnecting);

    if (xTaskCreate(taskEntry, "vibe_bridge", 16384, this, 3, nullptr) != pdPASS) {
        setStatus(ReceiverStatus::Backoff);
        ESP_LOGE(kTag, "failed to create receiver task");
        _started.store(false);
    } else {
        _task_running.store(true);
    }
}

bool WatchBridgeReceiver::reloadAfterPairing()
{
    if (_task_running.load()) {
        _reload_requested.store(true);
        return true;
    }
    _started.store(false);
    start();
    return status() != ReceiverStatus::ConfigMissing && status() != ReceiverStatus::ConfigInvalid &&
           status() != ReceiverStatus::Disabled;
}

bool WatchBridgeReceiver::selectHostProfile(std::size_t index)
{
    if (selectBridgeHostProfile(index) != ESP_OK) return false;
    return reloadAfterPairing();
}

ReceiverStatus WatchBridgeReceiver::status() const
{
    return _status.load();
}

bool WatchBridgeReceiver::wifiStarted() const
{
    return _wifi_started.load();
}

ReceiverTransport WatchBridgeReceiver::transport() const { return _transport.load(); }
void WatchBridgeReceiver::setNativeAppsReady() { _native_apps_ready.store(true); }

void WatchBridgeReceiver::setTransportPreference(TransportPreference preference)
{
    _transport_preference.store(preference);
    // Survive a reboot. Without this the choice lived only in RAM, so any reset
    // returned the wearer to the factory default, which read as the setting
    // being ignored.
    const esp_err_t stored = saveTransportPreferenceByte(static_cast<uint8_t>(preference));
    if (stored != ESP_OK) {
        ESP_LOGW(kTag, "transport preference not persisted: %s", esp_err_to_name(stored));
    }
    // Apply immediately rather than at the next health observation: the wearer
    // picked this because the current link is not working.
    if (preference == TransportPreference::WifiOnly) _wifi_requested.store(true);
    else if (preference == TransportPreference::BleOnly) _ble_requested.store(true);
    // A deliberate choice retries a controller that failed before.
    _ble_start_failed = false;
    _transport_unhealthy_tracking = false;
}

bool WatchBridgeReceiver::bleCooldownActive() const
{
#if VIBECODING_BLE_RUNTIME
    return vibecoding::bleCooldownActive(_ble_start_failed.load(), GetHAL().millis(),
                                         _last_ble_failure_ms.load());
#else
    return false;
#endif
}

bool WatchBridgeReceiver::requestBleFallback()
{
#if VIBECODING_BLE_RUNTIME
    if (!_native_apps_ready.load() || _transport.load() != ReceiverTransport::Wifi) return false;
    _ble_requested.store(true);
    return true;
#else
    return false;
#endif
}

bool WatchBridgeReceiver::requestWifiTransport()
{
#if VIBECODING_BLE_RUNTIME
    if (_transport.load() != ReceiverTransport::Ble) return false;
    _wifi_requested.store(true);
    return true;
#else
    return _transport.load() == ReceiverTransport::Wifi;
#endif
}

bool WatchBridgeReceiver::copySnapshotIfNew(uint32_t knownRevision, WatchBridgeState& output,
                                            uint32_t& newRevision) const
{
    std::lock_guard<std::mutex> lock(_snapshot_mutex);
    newRevision = _snapshot_revision;
    if (_snapshot_revision == 0 || _snapshot_revision == knownRevision) {
        return false;
    }
    output = _snapshot;
    return true;
}

bool WatchBridgeReceiver::queueCommand(const DeviceCommand& command)
{
    if (!_transport_ready.load() || command.controller_lease_epoch == 0) {
        return false;
    }
    // Reset and Enter belong to the dictation that is on screen right now. The
    // UI ends that Voice session as soon as it has queued the command, so the
    // id is captured here, before it is cleared. The two mutexes never nest.
    std::string voiceSessionId;
    if (command.type == DeviceCommandType::DesktopInputClear ||
        command.type == DeviceCommandType::DesktopInputSubmit) {
        std::lock_guard<std::mutex> voiceLock(_voice_mutex);
        voiceSessionId = _voice_session_id;
    }
    std::lock_guard<std::mutex> lock(_command_mutex);
    if (_command_count >= _command_queue.size()) {
        return false;
    }
    const std::size_t tail = (_command_head + _command_count) % _command_queue.size();
    _command_queue[tail] = command;
    _command_queue[tail].voice_session_id = std::move(voiceSessionId);
    ++_command_count;
    if (command.type == DeviceCommandType::DesktopFocus) {
        _desktop_focus_outcome.store(DesktopFocusOutcome::Queued);
    } else if (command.type == DeviceCommandType::QuestionAnswer) {
        _question_answer_seq = command.local_seq;
        _question_answer_outcome = CommandOutcome::Queued;
    } else if (command.local_seq != 0) {
        _tracked_commands[_tracked_next] = {command.local_seq, CommandOutcome::Queued};
        _tracked_next = (_tracked_next + 1) % _tracked_commands.size();
    }
    return true;
}

CommandOutcome WatchBridgeReceiver::commandOutcome(uint32_t localSeq) const
{
    std::lock_guard<std::mutex> lock(_command_mutex);
    if (localSeq == 0) return CommandOutcome::Idle;
    for (const TrackedCommand& tracked : _tracked_commands) {
        if (tracked.seq == localSeq) return tracked.outcome;
    }
    return CommandOutcome::Idle;
}

void WatchBridgeReceiver::noteCommandOutcome(const DeviceCommand& command, CommandOutcome outcome)
{
    if (command.type == DeviceCommandType::QuestionAnswer) {
        noteQuestionAnswerOutcome(command.local_seq, outcome);
        return;
    }
    if (command.local_seq == 0) return;
    std::lock_guard<std::mutex> lock(_command_mutex);
    for (TrackedCommand& tracked : _tracked_commands) {
        if (tracked.seq == command.local_seq) tracked.outcome = outcome;
    }
}

CommandOutcome WatchBridgeReceiver::questionAnswerOutcome(uint32_t localSeq) const
{
    std::lock_guard<std::mutex> lock(_command_mutex);
    return localSeq != 0 && localSeq == _question_answer_seq ? _question_answer_outcome : CommandOutcome::Idle;
}

void WatchBridgeReceiver::noteQuestionAnswerOutcome(uint32_t localSeq, CommandOutcome outcome)
{
    // A late receipt for an earlier submission must not overwrite a retry's result.
    std::lock_guard<std::mutex> lock(_command_mutex);
    if (localSeq == _question_answer_seq) _question_answer_outcome = outcome;
}

DesktopFocusOutcome WatchBridgeReceiver::desktopFocusOutcome() const
{
    return _desktop_focus_outcome.load();
}

void WatchBridgeReceiver::noteVoiceCaptureStarted()
{
    std::lock_guard<std::mutex> lock(_voice_mutex);
    ++_voice_capture_generation;
}

VoiceQueueResult WatchBridgeReceiver::queueVoiceUpload(const VoiceUploadTarget& target)
{
    // Snapshot HAL facts before taking the Receiver lock. Audio and Receiver
    // mutexes never nest, so capture cancellation cannot deadlock admission.
    const Hal::VoiceCaptureStatus queueCaptureStatus = GetHAL().getVoiceCaptureStatus();
    const bool captureComplete = queueCaptureStatus == Hal::VoiceCaptureStatus::Complete;
    // Streaming starts while capture is still running, so seed the budget with
    // whatever exists now; sendVoiceUpload() re-reads it every pass.
    const uint32_t captureBytes =
        static_cast<uint32_t>(GetHAL().getVoiceCaptureSampleCount() * sizeof(int16_t));
    const bool transportReady = _transport_ready.load();
    std::lock_guard<std::mutex> lock(_voice_mutex);
    const uint32_t nowMs = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
    const bool busy = _voice_upload_pending || _voice_upload.status == VoiceUploadStatus::Uploading ||
        _voice_upload.status == VoiceUploadStatus::Processing;
    const VoiceQueueResult admission = voiceQueueAdmission(transportReady, captureComplete, busy);
    if (admission != VoiceQueueResult::Queued) return admission;
    const bool resume = resumesVoiceUpload(_voice_upload.status == VoiceUploadStatus::Failed,
                                           !_voice_session_id.empty(), _voice_upload_capture,
                                           _voice_capture_generation);
    // A previous terminal session starts fresh. A failed rolling session keeps
    // its identity, cumulative offset, chunk sequence and SHA so the Bridge can
    // reopen its durable spool instead of asking the Watch for released bytes -
    // but only for the same recording; a new one starts its own session.
    releaseVoiceHttpClient();
    _voice_target = target;
    _voice_upload_capture = _voice_capture_generation;
    if (!resume) _voice_upload = {};
    _voice_upload.status = VoiceUploadStatus::Queued;
    _voice_upload.error_code.clear();
    _voice_upload.total_bytes = captureBytes;
    _voice_upload_pending = true;
    _voice_submit_pending = false;
    _voice_cancel_requested = false;
    _voice_transfer_stage = resume ? _voice_recovery_stage : VoiceTransferStage::Queued;
    _voice_consecutive_failures = 0;
    _voice_last_progress_ms = nowMs;
    _voice_retry_waiting = false;
    if (!resume) _voice_recovery_stage = VoiceTransferStage::Queued;
    if (!resume) {
        _voice_session_id.clear();
        _voice_offset_samples = 0;
        _voice_chunk_sequence = 0;
        _voice_audio_sha256.clear();
    }
    _voice_abort_is_failure = false;
    _voice_processing_started_ms = _voice_transfer_stage == VoiceTransferStage::Processing ? nowMs : 0;
    _voice_wait_started_ms = 0;
    _voice_capture_stalled = false;
    if (!resume && _voice_sha_active) {
        mbedtls_sha256_free(&_voice_sha);
        _voice_sha_active = false;
    }
    return VoiceQueueResult::Queued;
}

bool WatchBridgeReceiver::queueVoiceSubmit(const VoiceUploadTarget& target)
{
    std::lock_guard<std::mutex> lock(_voice_mutex);
    if (!_transport_ready.load() || status() != ReceiverStatus::Online ||
        _voice_upload.status != VoiceUploadStatus::Complete ||
        _voice_session_id.empty() || target.controller_lease_epoch == 0 ||
        target.host_id.empty() || target.session_id.empty()) return false;
    _voice_target = target;
    _voice_upload.status = VoiceUploadStatus::SubmitQueued;
    _voice_submit_pending = true;
    return true;
}

void WatchBridgeReceiver::cancelVoiceUpload()
{
    std::lock_guard<std::mutex> lock(_voice_mutex);
    if (_voice_upload.status == VoiceUploadStatus::SubmitQueued) {
        _voice_submit_pending = false;
        _voice_upload.status = VoiceUploadStatus::Complete;
        return;
    }
    if (_voice_upload.status == VoiceUploadStatus::Queued) {
        _voice_cancel_requested = true;
        return;
    }
    _voice_cancel_requested = true;
}

VoiceUploadSnapshot WatchBridgeReceiver::voiceUploadSnapshot() const
{
    std::lock_guard<std::mutex> lock(_voice_mutex);
    return _voice_upload;
}

void WatchBridgeReceiver::clearVoiceUpload()
{
    std::lock_guard<std::mutex> lock(_voice_mutex);
    if (_voice_upload.status == VoiceUploadStatus::Uploading ||
        _voice_upload.status == VoiceUploadStatus::Processing ||
        _voice_upload.status == VoiceUploadStatus::Submitting) return;
    _voice_upload = {};
    _voice_upload_pending = false;
    _voice_submit_pending = false;
    _voice_cancel_requested = false;
    _voice_session_id.clear();
    _voice_transfer_stage = VoiceTransferStage::Idle;
    _voice_recovery_stage = VoiceTransferStage::Queued;
    _voice_consecutive_failures = 0;
    _voice_last_progress_ms = 0;
    _voice_retry_waiting = false;
    _voice_offset_samples = 0;
    _voice_chunk_sequence = 0;
    _voice_audio_sha256.clear();
    _voice_abort_is_failure = false;
    _voice_processing_started_ms = 0;
    _voice_wait_started_ms = 0;
    _voice_capture_stalled = false;
    if (_voice_sha_active) {
        mbedtls_sha256_free(&_voice_sha);
        _voice_sha_active = false;
    }
}

void WatchBridgeReceiver::taskEntry(void* context)
{
    static_cast<WatchBridgeReceiver*>(context)->run();
}

esp_err_t WatchBridgeReceiver::httpEventHandler(esp_http_client_event_t* event)
{
    if (event->event_id != HTTP_EVENT_ON_DATA || event->data_len <= 0 || !event->user_data) {
        return ESP_OK;
    }
    auto* response = static_cast<HttpResponseBuffer*>(event->user_data);
    const std::size_t incoming = static_cast<std::size_t>(event->data_len);
    if (response->bytes.size() + incoming > kMaxEnvelopeBytes) {
        response->overflow = true;
        return ESP_FAIL;
    }
    response->bytes.append(static_cast<const char*>(event->data), incoming);
    return ESP_OK;
}

void WatchBridgeReceiver::run()
{
    uint32_t retryDelayMs = 2000;
    while (true) {
#if VIBECODING_BLE_RUNTIME
        if (!advanceTransportLifecycle()) {
            setStatus(ReceiverStatus::TransportFault);
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        // A connected peer that has not authenticated must not keep the single
        // connection slot. A no-op unless such a link has outlived its deadline.
        WatchBridgeBleTransport::instance().enforceAuthenticationDeadline();
#endif
        if (_reload_requested.exchange(false)) {
            bool cancellingVoice = false;
            {
                std::lock_guard<std::mutex> lock(_voice_mutex);
                cancellingVoice = _voice_upload_pending;
                if (cancellingVoice) _voice_cancel_requested = true;
            }
            if (cancellingVoice) {
                sendVoiceUpload();
                std::lock_guard<std::mutex> lock(_voice_mutex);
                if (_voice_upload_pending) {
                    _reload_requested.store(true);
                    vTaskDelay(pdMS_TO_TICKS(100));
                    continue;
                }
            }
            if (!applyActiveHostProfile()) {
                vTaskDelay(pdMS_TO_TICKS(1000));
                continue;
            }
            retryDelayMs = 2000;
            // Drain every queued command before starting a snapshot transfer.
            // Once a BLE snapshot starts it cannot be preempted, so allowing one
            // between commands reintroduced multi-second Reset/Send latency.
            continue;
        }
        if (!activeTransportConnected()) {
            noteTransportHealth(false);
            setStatus(_transport.load() == ReceiverTransport::Ble
                          ? ReceiverStatus::BleAdvertising : ReceiverStatus::WifiConnecting);
            vTaskDelay(pdMS_TO_TICKS(1000));
            continue;
        }
        DeviceCommand command;
        if (popCommand(command)) {
            if (status() != ReceiverStatus::Online) {
                setStatus(ReceiverStatus::BridgeConnecting);
            }
            if (!sendCommand(command)) {
                if (command.type == DeviceCommandType::DesktopFocus) {
                    _desktop_focus_outcome.store(DesktopFocusOutcome::Failed);
                } else {
                    noteCommandOutcome(command, CommandOutcome::Failed);
                }
                if (status() != ReceiverStatus::AuthError) {
                    setStatus(ReceiverStatus::Backoff);
                }
                const bool interrupted = waitForWorkOrTransportChange(retryDelayMs);
                retryDelayMs = interrupted ? 2000 : std::min(retryDelayMs * 2, kMaxBackoffMs);
                continue;
            }
            retryDelayMs = 2000;
        }
        bool voicePending = false;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            voicePending = _voice_upload_pending;
        }
        if (voicePending) {
            sendVoiceUpload();
            retryDelayMs = 2000;
        }
        bool voiceSubmitPending = false;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            voiceSubmitPending = _voice_submit_pending;
        }
        if (voiceSubmitPending) {
            sendVoiceSubmit();
            retryDelayMs = 2000;
        }
        bool voiceActive = false;
        VoiceUploadStatus voiceStatus = VoiceUploadStatus::Idle;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            voiceStatus = _voice_upload.status;
            // The whole voice phase - key press through a finished or failed
            // send - not just the upload flag. Naming the states that end the
            // phase rather than the ones that make it up means a future
            // intermediate state counts as busy instead of quietly reopening the
            // snapshot in the middle of a recording.
            voiceActive = _voice_upload_pending || _voice_submit_pending ||
                !(voiceStatus == VoiceUploadStatus::Idle ||
                  voiceStatus == VoiceUploadStatus::Complete ||
                  voiceStatus == VoiceUploadStatus::Cancelled ||
                  voiceStatus == VoiceUploadStatus::Failed ||
                  voiceStatus == VoiceUploadStatus::Submitted ||
                  voiceStatus == VoiceUploadStatus::SubmitFailed);
        }
        if (voiceActive) {
            // Voice owns the link for the whole phase; the snapshot waits.
            //
            // The previous gate only deferred the snapshot until the poll
            // interval expired, so any recording longer than five seconds was
            // interrupted by a 4501-byte download that held the link for 2.4
            // seconds and drained the mbuf pool. The next audio chunk then hit
            // BLE_HS_ENOMEM and took the session with it - measured after five
            // chunks had already uploaded cleanly. Nothing in the snapshot is
            // worth a lost recording, and the voice session carries its own
            // 75-second watchdog, so this cannot hold the UI indefinitely.
            //
            // One authenticated Voice action per pass. Yield after every 8 KiB
            // chunk and poll cloud processing at a bounded 2 Hz.
            vTaskDelay(pdMS_TO_TICKS(voiceStatus == VoiceUploadStatus::Processing ? 500 : 20));
            continue;
        }
        if (status() != ReceiverStatus::Online) {
            setStatus(ReceiverStatus::BridgeConnecting);
        }
        if (fetchSnapshot()) {
            noteTransportHealth(true);
            retryDelayMs = 2000;
            setStatus(ReceiverStatus::Online);
            if (_transport.load() != ReceiverTransport::Ble) {
                _negotiated_ble_poll_interval_ms = 0;
            }
            const uint32_t pollIntervalMs =
                _transport.load() == ReceiverTransport::Ble &&
                        _negotiated_ble_poll_interval_ms >= 2000
                    ? _negotiated_ble_poll_interval_ms
                    : _config.poll_interval_ms;
            // A doorbell from the Bridge ends the wait early: something changed.
            (void)waitForWorkOrTransportChange(pollIntervalMs, true);
        } else {
            noteTransportHealth(false);
            if (status() != ReceiverStatus::AuthError) {
                setStatus(ReceiverStatus::Backoff);
            }
            const bool interrupted = waitForWorkOrTransportChange(voiceActive ? 500 : retryDelayMs);
            if (!voiceActive) {
                retryDelayMs = interrupted ? 2000 : std::min(retryDelayMs * 2, kMaxBackoffMs);
            }
        }
    }
}

/**
 * Sleeps, but wakes as soon as something is queued to send.
 *
 * The poll interval is five seconds by default, and the loop used to sleep it
 * out before looking at the command queue. A Reset or Enter pressed on the Watch
 * therefore landed up to five seconds later - long enough for the wearer to
 * conclude nothing happened and start typing, and then have that typing deleted
 * by the command finally arriving.
 */
bool WatchBridgeReceiver::waitForWorkOrTransportChange(uint32_t milliseconds, bool wakeOnDoorbell)
{
    constexpr uint32_t kSliceMs = 50;
    const bool connectedAtStart = activeTransportConnected();
    for (uint32_t elapsed = 0; elapsed < milliseconds; elapsed += kSliceMs) {
#if VIBECODING_BLE_RUNTIME
        // Only the regular poll wait: a backoff after a failure stays a backoff.
        if (wakeOnDoorbell && _transport.load() == ReceiverTransport::Ble &&
            WatchBridgeBleTransport::instance().takeDoorbell()) return true;
#else
        (void)wakeOnDoorbell;
#endif
        // Voice counts as queued work too, not just the command queue.
        //
        // Watching only _command_count reproduced this function's own bug for
        // recordings: pressing the voice key while the loop slept out the poll
        // interval delayed voice.start by the remainder of it. Measured over
        // BLE, start left the Watch 5.6 to 7.2 seconds after the press - the
        // recording had already ended, so the session died having uploaded zero
        // chunks. mutationInFlight() is the predicate that already knows about
        // both queues; using it keeps the two from drifting apart again.
        if (shouldInterruptTransportWait(mutationInFlight(), connectedAtStart,
                                         activeTransportConnected())) return true;
#if VIBECODING_BLE_RUNTIME
        WatchBridgeBleTransport::instance().enforceAuthenticationDeadline();
#endif
        vTaskDelay(pdMS_TO_TICKS(std::min(kSliceMs, milliseconds - elapsed)));
    }
    return false;
}

bool WatchBridgeReceiver::mutationInFlight() const
{
    {
        std::lock_guard<std::mutex> lock(_command_mutex);
        if (_command_count != 0) return true;
    }
    std::lock_guard<std::mutex> lock(_voice_mutex);
    return _voice_upload_pending || _voice_submit_pending ||
           _voice_upload.status == VoiceUploadStatus::Submitting;
}

bool WatchBridgeReceiver::activeTransportConnected() const
{
#if VIBECODING_BLE_RUNTIME
    if (_transport.load() == ReceiverTransport::Ble) return WatchBridgeBleTransport::instance().connected();
#endif
    return _transport.load() == ReceiverTransport::Wifi && WifiManager::GetInstance().IsConnected();
}

void WatchBridgeReceiver::noteTransportHealth(bool healthy)
{
#if VIBECODING_BLE_RUNTIME
    const uint32_t now = GetHAL().millis();
    const TransportPreference preference = _transport_preference.load();
    if (_transport.load() == ReceiverTransport::Wifi) {
        if (healthy && preference != TransportPreference::BleOnly) {
            _transport_unhealthy_tracking = false;
            return;
        }
        if (!_transport_unhealthy_tracking) {
            _transport_unhealthy_since_ms = now;
            _transport_unhealthy_tracking = true;
        }
        if (shouldAutomaticallyRequestBle({
                .preference = preference,
                .now_ms = now,
                .unhealthy_since_ms = _transport_unhealthy_since_ms,
                .last_ble_failure_ms = _last_ble_failure_ms,
                .unhealthy_observed = _transport_unhealthy_tracking,
                .ble_start_failed = _ble_start_failed,
                .native_apps_ready = _native_apps_ready.load(),
                .mutation_in_flight = mutationInFlight(),
            })) {
            _ble_requested.store(true);
        }
    } else if (_transport.load() == ReceiverTransport::Ble) {
        _transport_unhealthy_tracking = false;
        // Advertising with no peer connected yet is a waiting state, not a
        // failure: only an unusable controller sends the device back to Wi-Fi.
        if (shouldRestoreWifi(preference, _ble_start_failed, mutationInFlight())) {
            _wifi_requested.store(true);
        }
    }
#else
    (void)healthy;
#endif
}

bool WatchBridgeReceiver::advanceTransportLifecycle()
{
#if !VIBECODING_BLE_RUNTIME
    return true;
#else
    LocalTransportEvent event;
    if (_transport_state == LocalTransportState::WifiActive) {
        if (!_ble_requested.exchange(false)) return true;
        event = LocalTransportEvent::RequestBleFallback;
    } else if (_transport_state == LocalTransportState::BleActive) {
        if (!_wifi_requested.exchange(false)) return true;
        event = LocalTransportEvent::RequestWifi;
    } else if (_transport_state == LocalTransportState::QuiescingWifi ||
               _transport_state == LocalTransportState::QuiescingBle) {
        event = LocalTransportEvent::OutboundDrained;
    } else if (_transport_state == LocalTransportState::DeinitializingWifi) {
        event = LocalTransportEvent::WifiDriverDeinitialized;
    } else if (_transport_state == LocalTransportState::EvaluatingBleMemory) {
        const BleRuntimeMemorySnapshot memory = {
            .native_apps_ready = _native_apps_ready.load(), .wifi_started = false,
            .largest_internal_block = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
            .free_internal_bytes = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT),
        };
        // The gate used to reject in complete silence: no advertising log, no
        // error, the Watch simply returned to Wi-Fi. That made an unreachable
        // Bridge, a missing helper and a rejected controller allocation look
        // identical from the outside. Both outcomes are reported with the
        // measurements and the thresholds they were compared against, so one
        // capture identifies which limit was missed and by how much.
        const BleRuntimeGateStatus gate = evaluateBleRuntimeGate(memory);
        const bool ready = gate == BleRuntimeGateStatus::Ready;
        ESP_LOGW(kTag,
                 "BLE runtime gate: %s largest=%u required=%u free=%u required=%u",
                 bleRuntimeGateStatusText(gate),
                 static_cast<unsigned>(memory.largest_internal_block),
                 static_cast<unsigned>(kBleControllerObservedContiguousBytes +
                                       kBleControllerContiguousSafetyBytes),
                 static_cast<unsigned>(memory.free_internal_bytes),
                 static_cast<unsigned>(kBleRuntimeMinimumFreeInternalBytes));
        if (!ready) {
            // Free internal memory passes while the largest block does not, so
            // the blocker is fragmentation, not exhaustion. Totals cannot say
            // which allocation splits the space; the per-region breakdown can.
            multi_heap_info_t internal = {};
            heap_caps_get_info(&internal, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
            ESP_LOGW(kTag,
                     "BLE gate heap: blocks_free=%u blocks_allocated=%u total_free=%u "
                     "total_allocated=%u minimum_free_ever=%u",
                     static_cast<unsigned>(internal.free_blocks),
                     static_cast<unsigned>(internal.allocated_blocks),
                     static_cast<unsigned>(internal.total_free_bytes),
                     static_cast<unsigned>(internal.total_allocated_bytes),
                     static_cast<unsigned>(internal.minimum_free_bytes));
        }
        event = ready ? LocalTransportEvent::BleMemoryAccepted
                      : LocalTransportEvent::BleMemoryRejected;
    } else if (_transport_state == LocalTransportState::StartingBle) {
        // The controller's real contiguous appetite has never been observed on
        // this hardware - the gate always refused before start() ran. Bracketing
        // the call is the only way to replace the inherited constant with a
        // measurement instead of another guess.
        const std::size_t beforeLargest =
            heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        const std::size_t beforeFree = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
        WatchBridgeBleTransport::instance().configure(_config.auth_key);
        const bool started = WatchBridgeBleTransport::instance().start();
        ESP_LOGW(kTag, "BLE start %s: largest %u->%u free %u->%u consumed=%d",
                 started ? "ok" : "FAILED",
                 static_cast<unsigned>(beforeLargest),
                 static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
                 static_cast<unsigned>(beforeFree),
                 static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)),
                 static_cast<int>(beforeFree) -
                     static_cast<int>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT)));
        event = started ? LocalTransportEvent::BleStarted : LocalTransportEvent::BleStartFailed;
    } else if (_transport_state == LocalTransportState::StoppingBle) {
        auto& ble = WatchBridgeBleTransport::instance();
        if (!_ble_stop_tracking) {
            _ble_stop_started_ms = GetHAL().millis();
            _ble_stop_tracking = true;
            if (!ble.requestStop()) {
                _ble_stop_tracking = false;
                event = LocalTransportEvent::BleStopFailed;
            }
            else return true;
        } else if (ble.stopState() == BleStopState::Complete) {
            _ble_stop_tracking = false;
            event = LocalTransportEvent::BleStopped;
        } else if (ble.stopState() == BleStopState::Failed ||
                   GetHAL().millis() - _ble_stop_started_ms >= kBleStopSupervisorMs) {
            _ble_stop_tracking = false;
            event = LocalTransportEvent::BleStopFailed;
        } else {
            return true;
        }
    } else if (_transport_state == LocalTransportState::StartingWifi) {
        auto& wifi = WifiManager::GetInstance();
        WifiManagerConfig config;
        config.ssid_prefix = "VibeCoding";
        config.station_scan_min_interval_seconds = 5;
        config.station_scan_max_interval_seconds = 120;
        const bool initialized = wifi.Initialize(config);
        if (initialized) {
            wifi.StartStation();
            wifi.SetPowerSaveLevel(WifiPowerSaveLevel::BALANCED);
        }
        event = initialized ? LocalTransportEvent::WifiStarted : LocalTransportEvent::WifiStartFailed;
    } else return _transport_state != LocalTransportState::Faulted;

    // A refused memory gate and a failed start both leave the controller down;
    // both start the cooldown, so neither AUTO nor BLE ONLY rebuilds Wi-Fi only
    // to tear it down again on the next health observation.
    if (bleAttemptStartsCooldown(event)) {
        _ble_start_failed = true;
        _last_ble_failure_ms = GetHAL().millis();
    }

    const auto transition = advanceLocalTransport(_transport_state, event, mutationInFlight());
    if (!transition.accepted) {
        if (transition.action == LocalTransportAction::RejectWhileMutationInFlight) {
            if (_transport_state == LocalTransportState::WifiActive) _ble_requested.store(true);
            if (_transport_state == LocalTransportState::BleActive) _wifi_requested.store(true);
            return true;
        }
        return false;
    }
    _transport_state = transition.state;
    switch (transition.action) {
        case LocalTransportAction::QuiesceOutbound:
            _transport_ready.store(false); _transport.store(ReceiverTransport::Switching); break;
        case LocalTransportAction::StopAndDeinitializeWifi: {
            auto& wifi = WifiManager::GetInstance();
            if (!wifi.Deinitialize()) { _transport_state = LocalTransportState::Faulted; return false; }
            _wifi_started.store(false);
            break;
        }
        case LocalTransportAction::PublishBleAndAdvanceLease:
            _lease_epoch = beginBridgeLeaseEpoch(); _request_sequence = 0; _highest_response_sequence = 0;
            resetEnvelopeSession();
            _transport.store(ReceiverTransport::Ble); _transport_ready.store(_lease_epoch != 0);
            _ble_start_failed = false;
            _ble_waiting_since_ms = GetHAL().millis(); _ble_waiting_tracking = true;
            setStatus(ReceiverStatus::BleAdvertising); break;
        case LocalTransportAction::PublishWifiAndAdvanceLease:
            _lease_epoch = beginBridgeLeaseEpoch(); _request_sequence = 0; _highest_response_sequence = 0;
            resetEnvelopeSession();
            _transport.store(ReceiverTransport::Wifi); _wifi_started.store(true);
            _transport_unhealthy_since_ms = GetHAL().millis(); _transport_unhealthy_tracking = true;
            _transport_ready.store(_lease_epoch != 0); setStatus(ReceiverStatus::WifiConnecting); break;
        case LocalTransportAction::EnterFault:
            _transport.store(ReceiverTransport::Fault); _transport_ready.store(false); return false;
        default: break;
    }
    return true;
#endif
}

bool WatchBridgeReceiver::applyActiveHostProfile()
{
    BridgeDeviceConfig next;
    const BridgeConfigStatus configStatus = loadBridgeDeviceConfig(next);
    if (configStatus != BridgeConfigStatus::Ready) {
        _transport_ready.store(false);
        setStatus(configStatus == BridgeConfigStatus::Disabled ? ReceiverStatus::Disabled
                  : configStatus == BridgeConfigStatus::Missing ? ReceiverStatus::ConfigMissing
                                                               : ReceiverStatus::ConfigInvalid);
        return false;
    }
    _config = std::move(next);
    _lease_epoch = beginBridgeLeaseEpoch();
    resetEnvelopeSession();
#if VIBECODING_BLE_RUNTIME
    // The advertised name and the link-handshake key both follow the pairing.
    WatchBridgeBleTransport::instance().configure(_config.auth_key);
#endif
    _transport_ready.store(_lease_epoch != 0);
    _request_sequence = 0;
    _highest_response_sequence = 0;
    _snapshot_wire_revision.clear();
    _negotiated_ble_poll_interval_ms = 0;
    {
        std::lock_guard<std::mutex> lock(_command_mutex);
        _command_head = 0;
        _command_count = 0;
        // A dropped answer was never delivered; say so instead of "sending" forever.
        if (_question_answer_outcome == CommandOutcome::Queued) _question_answer_outcome = CommandOutcome::Failed;
        for (TrackedCommand& tracked : _tracked_commands) {
            if (tracked.outcome == CommandOutcome::Queued) tracked.outcome = CommandOutcome::Failed;
        }
    }
    {
        std::lock_guard<std::mutex> lock(_snapshot_mutex);
        initializeOfflineWatchBridgeState(_snapshot);
        ++_snapshot_revision;
        if (_snapshot_revision == 0) ++_snapshot_revision;
        _published_revision.store(_snapshot_revision);
    }
    setStatus(ReceiverStatus::BridgeConnecting);
    return true;
}

void WatchBridgeReceiver::resetEnvelopeSession()
{
    // Called with every new transport lease and host profile: the Bridge pins a
    // session to the lease it was opened in, and the MAC key follows the pairing.
    _envelope_session.nonce.clear();
    _bridge_time_seconds = 0;
    if (!deriveWatchKey(_config.auth_key, kKeyLabelEnvelopeMac, _envelope_session.mac_key)) {
        ESP_LOGE(kTag, "envelope key derivation failed");
    }
}

bool WatchBridgeReceiver::envelopeTimestamp(char* output, std::size_t size) const
{
    // Inside a session the timestamp is the Bridge's own clock, as given in
    // hello.ack, advanced by this device's monotonic clock. The Bridge can then
    // hold every envelope to a freshness window without trusting an RTC that
    // may never have been set. Only hello carries the local clock, and the
    // Bridge does not judge hello by it.
    std::time_t now = _envelope_session.nonce.empty()
        ? std::time(nullptr)
        : static_cast<std::time_t>(_bridge_time_seconds) +
              static_cast<std::time_t>((GetHAL().millis() - _bridge_time_reference_ms) / 1000U);
    if (now < 0) now = 0;
    std::tm utc = {};
    return gmtime_r(&now, &utc) != nullptr &&
           std::strftime(output, size, "%Y-%m-%dT%H:%M:%S.000Z", &utc) != 0;
}

bool WatchBridgeReceiver::ensureEnvelopeSession(esp_http_client_handle_t client)
{
    if (!_envelope_session.nonce.empty()) return true;
    std::array<uint8_t, 16> random = {};
    esp_fill_random(random.data(), random.size());
    std::array<unsigned char, base64EncodedCapacity(16)> encoded = {};
    std::size_t encodedLength = 0;
    if (mbedtls_base64_encode(encoded.data(), encoded.size(), &encodedLength,
                              random.data(), random.size()) != 0) return false;
    std::string watchNonce(reinterpret_cast<const char*>(encoded.data()), encodedLength);
    std::replace(watchNonce.begin(), watchNonce.end(), '+', '-');
    std::replace(watchNonce.begin(), watchNonce.end(), '/', '_');
    while (!watchNonce.empty() && watchNonce.back() == '=') watchNonce.pop_back();

    char timestamp[32] = {};
    if (!envelopeTimestamp(timestamp, sizeof(timestamp)) || ++_request_sequence == 0) return false;
    std::string requestId;
    std::string requestBody;
    if (createHelloRequestEnvelope(_config, _envelope_session, _request_sequence, _lease_epoch, timestamp,
                                   watchNonce, requestId, requestBody) != EnvelopeStatus::Ok) {
        setStatus(ReceiverStatus::AuthError);
        return false;
    }
    std::string responseBody;
    int statusCode = 0;
    const bool posted = client ? postEnvelopeWithClient(client, requestBody, responseBody, statusCode, 10000)
                               : postEnvelope(requestBody, responseBody, statusCode);
    if (!posted) {
#if VIBECODING_BLE_RUNTIME
        if (_transport.load() == ReceiverTransport::Ble) {
            WatchBridgeBleTransport::instance().requestReconnect();
        }
#endif
        if (statusCode == 401 || statusCode == 403) setStatus(ReceiverStatus::AuthError);
        return false;
    }
    std::string sessionNonce;
    uint32_t bridgeTime = 0;
    const EnvelopeStatus status = decodeHelloAckResponseEnvelope(
        _config, _envelope_session, reinterpret_cast<const uint8_t*>(responseBody.data()), responseBody.size(),
        requestId, _lease_epoch, watchNonce, _highest_response_sequence, sessionNonce, bridgeTime);
    if (status != EnvelopeStatus::Ok) {
        ESP_LOGW(kTag, "hello rejected: envelope status=%u", static_cast<unsigned>(status));
        if (status == EnvelopeStatus::AuthenticationFailed || status == EnvelopeStatus::ReplayRejected) {
            setStatus(ReceiverStatus::AuthError);
        }
        return false;
    }
    _bridge_time_seconds = bridgeTime;
    _bridge_time_reference_ms = GetHAL().millis();
    _envelope_session.nonce = std::move(sessionNonce);
    ESP_LOGI(kTag, "bridge session opened");
    return true;
}

template <typename Attempt>
bool WatchBridgeReceiver::withEnvelopeSession(esp_http_client_handle_t client, Attempt&& attempt)
{
    for (int round = 0; round < 2; ++round) {
        if (!ensureEnvelopeSession(client)) return false;
        bool sessionRequired = false;
        const bool ok = attempt(sessionRequired);
        if (!sessionRequired) return ok;
        ESP_LOGW(kTag, "bridge session expired; opening a new one");
        _envelope_session.nonce.clear();
    }
    return false;
}

bool WatchBridgeReceiver::fetchSnapshot()
{
    return withEnvelopeSession(nullptr, [this](bool& sessionRequired) {
        return fetchSnapshotInSession(sessionRequired);
    });
}

bool WatchBridgeReceiver::fetchSnapshotInSession(bool& sessionRequired)
{
    char timestamp[32] = {};
    if (!envelopeTimestamp(timestamp, sizeof(timestamp))) {
        return false;
    }

    ++_request_sequence;
    if (_request_sequence == 0) {
        return false;
    }
    std::string requestId;
    std::string requestBody;
    std::string knownRevision;
    uint32_t expectedControllerLeaseEpoch = 0;
    {
        std::lock_guard<std::mutex> lock(_snapshot_mutex);
        if (_snapshot.has_verified_snapshot) {
            knownRevision = _snapshot_wire_revision;
            expectedControllerLeaseEpoch = _snapshot.controller_lease_epoch;
        }
    }
    bool declareDoorbell = false;
#if VIBECODING_BLE_RUNTIME
    if (_transport.load() == ReceiverTransport::Ble) {
        // This request answers every doorbell rung so far.
        WatchBridgeBleTransport::instance().clearDoorbell();
        declareDoorbell = true;
    }
#endif
    if (createSnapshotRequestEnvelope(_config, _envelope_session, _request_sequence, _lease_epoch, timestamp,
                                      knownRevision,
                                      requestId, requestBody, declareDoorbell) != EnvelopeStatus::Ok) {
        setStatus(ReceiverStatus::AuthError);
        return false;
    }

    std::string responseBody;
    int statusCode = 0;
    if (!postEnvelope(requestBody, responseBody, statusCode)) {
#if VIBECODING_BLE_RUNTIME
        // Snapshot reads are idempotent. If a nominal GATT session stops
        // carrying responses, recycle it now so the Helper performs fresh
        // discovery instead of leaving the Watch in exponential backoff.
        if (_transport.load() == ReceiverTransport::Ble) {
            WatchBridgeBleTransport::instance().requestReconnect();
        }
#endif
        if (statusCode == 401 || statusCode == 403) {
            setStatus(ReceiverStatus::AuthError);
        }
        return false;
    }

    SnapshotResponseMetadata metadata;
    const EnvelopeStatus envelopeStatus = decodeSnapshotResponseEnvelope(
        _config, _envelope_session, requestBody,
        reinterpret_cast<const uint8_t*>(responseBody.data()), responseBody.size(),
        requestId, _lease_epoch, knownRevision, expectedControllerLeaseEpoch,
        _highest_response_sequence, metadata, _snapshot_staging);
    if (envelopeStatus == EnvelopeStatus::SessionRequired) {
        sessionRequired = true;
        return false;
    }
    if (envelopeStatus != EnvelopeStatus::Ok) {
        ESP_LOGW(kTag, "snapshot response rejected: envelope status=%u, bytes=%u",
                 static_cast<unsigned>(envelopeStatus),
                 static_cast<unsigned>(responseBody.size()));
        if (envelopeStatus == EnvelopeStatus::AuthenticationFailed ||
            envelopeStatus == EnvelopeStatus::ReplayRejected) {
            setStatus(ReceiverStatus::AuthError);
        }
        return false;
    }
    if (metadata.disposition == SnapshotResponseDisposition::Unchanged) {
        if (_transport.load() == ReceiverTransport::Ble && metadata.next_poll_ms >= 2000) {
            _negotiated_ble_poll_interval_ms = metadata.next_poll_ms;
        }
        // The current snapshot was re-confirmed; the reminder hysteresis counts it.
        _snapshot_confirmations.fetch_add(1);
        return true;
    }
    {
        std::lock_guard<std::mutex> lock(_snapshot_mutex);
        _snapshot = _snapshot_staging;
        _snapshot_wire_revision = metadata.revision;
        if (_snapshot_wire_revision.empty()) _negotiated_ble_poll_interval_ms = 0;
        ++_snapshot_revision;
        if (_snapshot_revision == 0) {
            ++_snapshot_revision;
        }
        _published_revision.store(_snapshot_revision);
    }
    _snapshot_confirmations.fetch_add(1);
    return true;
}

bool WatchBridgeReceiver::sendCommand(const DeviceCommand& command)
{
    // A command refused with session_required was not executed, so sending it
    // again in the new session cannot run it twice. That is the only retry:
    // any other failure stays ambiguous and is not repeated.
    return withEnvelopeSession(nullptr, [this, &command](bool& sessionRequired) {
        return sendCommandInSession(command, sessionRequired);
    });
}

bool WatchBridgeReceiver::sendCommandInSession(const DeviceCommand& command, bool& sessionRequired)
{
    char timestamp[32] = {};
    if (!envelopeTimestamp(timestamp, sizeof(timestamp))) {
        return false;
    }
    ++_request_sequence;
    if (_request_sequence == 0) {
        return false;
    }
    std::string requestId;
    std::string requestBody;
    if (createCommandRequestEnvelope(_config, _envelope_session, command, _request_sequence, _lease_epoch,
                                     timestamp, requestId, requestBody) != EnvelopeStatus::Ok) {
        return false;
    }
    std::string responseBody;
    int statusCode = 0;
    if (!postEnvelope(requestBody, responseBody, statusCode)) {
#if VIBECODING_BLE_RUNTIME
        // Do not retry this mutating command because delivery is ambiguous, but
        // ensure that the next operation starts on a fresh GATT session.
        if (_transport.load() == ReceiverTransport::Ble) {
            WatchBridgeBleTransport::instance().requestReconnect();
        }
#endif
        if (statusCode == 401 || statusCode == 403) {
            setStatus(ReceiverStatus::AuthError);
        }
        ESP_LOGW(kTag, "command delivery ambiguous; not retrying mutating command");
        return false;
    }
    bool accepted = false;
    bool appOnly = false;
    const EnvelopeStatus status = decodeCommandAckResponseEnvelope(
        _config, _envelope_session, requestBody,
        reinterpret_cast<const uint8_t*>(responseBody.data()), responseBody.size(),
        requestId, _lease_epoch, _highest_response_sequence, accepted, &appOnly);
    if (status == EnvelopeStatus::SessionRequired) {
        sessionRequired = true;
        return false;
    }
    if (status != EnvelopeStatus::Ok) {
        if (status == EnvelopeStatus::AuthenticationFailed || status == EnvelopeStatus::ReplayRejected) {
            setStatus(ReceiverStatus::AuthError);
        }
        return false;
    }
    if (command.type == DeviceCommandType::DesktopFocus) {
        _desktop_focus_outcome.store(!accepted ? DesktopFocusOutcome::Unsupported
                                     : appOnly ? DesktopFocusOutcome::AppFocused
                                               : DesktopFocusOutcome::Focused);
    } else {
        noteCommandOutcome(command, accepted ? CommandOutcome::Accepted : CommandOutcome::Rejected);
    }
    ESP_LOGI(kTag, "command acknowledged: %s", accepted ? "accepted" : "rejected");
    return true;
}

bool WatchBridgeReceiver::exchangeVoice(const VoiceRequest& request, VoiceAck& ack,
                                        esp_http_client_handle_t client)
{
    return withEnvelopeSession(client, [this, &request, &ack, client](bool& sessionRequired) {
        return exchangeVoiceInSession(request, ack, client, sessionRequired);
    });
}

bool WatchBridgeReceiver::exchangeVoiceInSession(const VoiceRequest& request, VoiceAck& ack,
                                                 esp_http_client_handle_t client, bool& sessionRequired)
{
    char timestamp[32] = {};
    if (!envelopeTimestamp(timestamp, sizeof(timestamp)) || ++_request_sequence == 0) return false;
    std::string requestId;
    std::string requestBody;
    if (createVoiceRequestEnvelope(_config, _envelope_session, request, _request_sequence, _lease_epoch,
                                   timestamp, requestId, requestBody) != EnvelopeStatus::Ok) return false;
    std::string responseBody;
    int statusCode = 0;
    const int timeoutMs = request.type == VoiceMessageType::Submit ? 15000 : 10000;
    if (!postEnvelopeWithClient(client, requestBody, responseBody, statusCode, timeoutMs)) {
#if VIBECODING_BLE_RUNTIME
        // A dead GATT path can remain nominally connected on both peers. In
        // that state Voice Start never reaches the Bridge, so its Helper-side
        // recovery cannot run and the Watch waits through the whole request
        // timeout. Force a clean reconnect from the side that observed the
        // missing response; the next attempt then starts on a fresh link.
        if (_transport.load() == ReceiverTransport::Ble) {
            WatchBridgeBleTransport::instance().requestReconnect();
        }
#endif
        return false;
    }
    const EnvelopeStatus status = decodeVoiceAckResponseEnvelope(
        _config, _envelope_session, requestBody,
        reinterpret_cast<const uint8_t*>(responseBody.data()), responseBody.size(),
        requestId, _lease_epoch, _highest_response_sequence, ack);
    sessionRequired = status == EnvelopeStatus::SessionRequired;
    return status == EnvelopeStatus::Ok && ack.accepted;
}

bool WatchBridgeReceiver::sendVoiceUpload()
{
    VoiceUploadTarget target;
    uint32_t totalBytes = 0;
    VoiceTransferAction action = VoiceTransferAction::None;
    std::string sessionId;
    bool noProgress = false;
    bool retryWaiting = false;
    // Read the HAL outside the Receiver mutex: taking the audio lock while
    // holding this one is the cross-domain nesting this file already avoids.
    const Hal::VoiceCaptureStatus captureStatus = GetHAL().getVoiceCaptureStatus();
    // Only Complete means "the recording ended". Idle is also reported in the
    // window between startVoiceCapture() and the audio task actually running,
    // and treating that as complete finished the session with an empty upload.
    const bool captureComplete = captureStatus == Hal::VoiceCaptureStatus::Complete;
    // Encoded bytes, not PCM samples: the uploader now streams Opus packets.
    const uint32_t availableBytes = static_cast<uint32_t>(GetHAL().getVoiceOpusBytes());
    {
        std::lock_guard<std::mutex> lock(_voice_mutex);
        // Sample after Queue/Retry has released this same mutex; an earlier
        // timestamp could underflow against that newer progress baseline.
        const uint32_t actionStartedMs = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
        // Upload streams alongside capture, so the budget is what has been
        // captured so far rather than a final size known only at Finish.
        _voice_upload.total_bytes = availableBytes;
        action = nextVoiceTransferAction(_voice_transfer_stage, _voice_cancel_requested,
                                         _voice_upload.sent_bytes, availableBytes, captureComplete);
        target = _voice_target;
        totalBytes = availableBytes;
        sessionId = _voice_session_id;
        if (action != VoiceTransferAction::None && action != VoiceTransferAction::Cancel &&
            action != VoiceTransferAction::Poll) {
            noProgress = voiceUploadProgressTimedOut(actionStartedMs, _voice_last_progress_ms);
        }
        if (_voice_retry_waiting && action != VoiceTransferAction::Cancel) {
            retryWaiting = static_cast<uint32_t>(actionStartedMs - _voice_retry_started_ms) < kVoiceRetryBackoffMs;
            if (!retryWaiting) _voice_retry_waiting = false;
        }
    }
    if (action == VoiceTransferAction::None) return true;
    if (noProgress) {
        markVoiceUploadFailed("session_timeout");
        return false;
    }
    if (retryWaiting) return true;
    // The encoder still owns its finishing transition. Do not classify its
    // temporarily unavailable packet read as a network failure.
    if (action == VoiceTransferAction::Chunk && captureStatus == Hal::VoiceCaptureStatus::Finishing) return true;
    if (action == VoiceTransferAction::Wait) {
        // Waiting is only legitimate while capture can still produce audio.
        // Without this a cancelled or errored capture would stall until the
        // 75s watchdog instead of failing immediately.
        const bool captureCanProduce = captureStatus == Hal::VoiceCaptureStatus::Idle ||
                                       captureStatus == Hal::VoiceCaptureStatus::Capturing ||
                                       captureStatus == Hal::VoiceCaptureStatus::Finishing;
        const uint32_t nowMs = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
        if (captureCanProduce) {
            // Capture reports Idle until the audio task picks up the start
            // notification. If it never does, waiting produced no audio, no
            // cancel and no diagnostics at all - only a 75s stall.
            std::lock_guard<std::mutex> lock(_voice_mutex);
            if (_voice_wait_started_ms == 0) _voice_wait_started_ms = nowMs;
            if (availableBytes > 0) _voice_wait_started_ms = nowMs;
            if (static_cast<uint32_t>(nowMs - _voice_wait_started_ms) < kVoiceCaptureStallMs) return true;
        }
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_capture_stalled = true;
        }
        markVoiceUploadFailed();
        return false;
    }
    if (action == VoiceTransferAction::Cancel && sessionId.empty()) {
        std::lock_guard<std::mutex> lock(_voice_mutex);
        _voice_upload_pending = false;
        _voice_cancel_requested = false;
        _voice_transfer_stage = _voice_abort_is_failure
            ? VoiceTransferStage::Failed : VoiceTransferStage::Cancelled;
        _voice_upload.status = _voice_abort_is_failure
            ? VoiceUploadStatus::Failed : VoiceUploadStatus::Cancelled;
        return true;
    }

    VoiceRequest request;
    VoiceAck ack;
    // One TLS connection per Voice session, not per chunk. This function runs
    // one action per pass, so a client scoped to the call re-handshook for
    // every 8 KiB chunk and made keep_alive_enable meaningless: measured at
    // 2058 ms per chunk, which alone exhausted the session budget.
    if (_voice_http_client == nullptr) {
        esp_http_client_config_t voiceHttpConfig = {};
        voiceHttpConfig.url = _config.bridge_url.c_str();
        voiceHttpConfig.cert_pem = _config.ca_pem.c_str();
        voiceHttpConfig.cert_len = _config.ca_pem.size() + 1;
        voiceHttpConfig.method = HTTP_METHOD_POST;
        voiceHttpConfig.timeout_ms = 10000;
        voiceHttpConfig.disable_auto_redirect = true;
        voiceHttpConfig.event_handler = httpEventHandler;
        voiceHttpConfig.buffer_size = 4096;
        voiceHttpConfig.buffer_size_tx = 4096;
        voiceHttpConfig.keep_alive_enable = true;
        voiceHttpConfig.skip_cert_common_name_check = false;
        voiceHttpConfig.common_name = kBridgeCertificateName;
        _voice_http_client = esp_http_client_init(&voiceHttpConfig);
        if (_voice_http_client == nullptr) goto failed;
        esp_http_client_set_header(_voice_http_client, "Content-Type", "application/json");
        esp_http_client_set_header(_voice_http_client, "Accept", "application/json");
    }

    if (action == VoiceTransferAction::Start) {
        if (sessionId.empty()) {
            std::array<uint32_t, 4> nonce = {};
            char generated[64] = {};
            esp_fill_random(nonce.data(), sizeof(nonce));
            nonce[1] = (nonce[1] & 0xffff0fffU) | 0x00004000U;
            nonce[2] = (nonce[2] & 0x3fffffffU) | 0x80000000U;
            std::snprintf(generated, sizeof(generated), "%08x-%04x-%04x-%04x-%08x%04x",
                          static_cast<unsigned>(nonce[0]), static_cast<unsigned>(nonce[1] >> 16),
                          static_cast<unsigned>(nonce[1] & 0xffff),
                          static_cast<unsigned>(nonce[2] >> 16), static_cast<unsigned>(nonce[3]),
                          static_cast<unsigned>(nonce[2] & 0xffff));
            sessionId = generated;
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_session_id = sessionId;
        }
        request.type = VoiceMessageType::Start;
        request.opus = true;
        request.opus_frame_ms = 20;
        request.opus_pre_skip = kVoiceOpusPreSkip;
        request.voice_session_id = sessionId;
        request.provider = target.provider;
        request.active_window = target.active_window;
        request.controller_lease_epoch = target.controller_lease_epoch;
        request.host_id = target.host_id;
        request.session_id = target.session_id;
        request.conversation_id = target.conversation_id;
        std::size_t localOffset = 0;
        uint32_t localSequence = 0;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            localOffset = _voice_offset_samples;
            localSequence = _voice_chunk_sequence;
        }
        constexpr uint32_t kResumeChunkBytes = 8 * 1024;
        if (!exchangeVoice(request, ack, _voice_http_client)) goto failed;
        const VoiceResumeAckDisposition resumeDisposition = classifyVoiceResumeAck(
            localSequence, static_cast<uint32_t>(localOffset), ack.next_sequence,
            ack.accepted_bytes, availableBytes, kResumeChunkBytes);
        if (resumeDisposition == VoiceResumeAckDisposition::Invalid) {
            ESP_LOGW(kTag, "voice resume progress mismatch: local=%lu/%lu remote=%lu/%lu available=%lu",
                     static_cast<unsigned long>(localSequence), static_cast<unsigned long>(localOffset),
                     static_cast<unsigned long>(ack.next_sequence), static_cast<unsigned long>(ack.accepted_bytes),
                     static_cast<unsigned long>(availableBytes));
            ack.error_code = "invalid_request";
            goto failed;
        }
        if (!_voice_sha_active) {
            if (localOffset != 0 || localSequence != 0 || ack.accepted_bytes != 0) {
                ack.error_code = "invalid_request";
                goto failed;
            }
            mbedtls_sha256_init(&_voice_sha);
            if (mbedtls_sha256_starts(&_voice_sha, 0) != 0) goto failed;
            _voice_sha_active = true;
        }
        if (resumeDisposition == VoiceResumeAckDisposition::OneChunkAhead) {
            auto* resumed = static_cast<uint8_t*>(
                heap_caps_malloc(kResumeChunkBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
            if (resumed == nullptr) goto failed;
            std::size_t resumedBytes = 0;
            std::size_t resumedPackets = 0;
            const std::size_t committedBytes = ack.accepted_bytes - localOffset;
            // New packets can arrive after the lost ACK. Replay only the exact
            // committed prefix, not the newer tail that also fits in 8 KiB.
            const bool resumedOk = committedBytes <= kResumeChunkBytes &&
                GetHAL().readVoiceOpus(localOffset, resumed, committedBytes,
                                       resumedBytes, resumedPackets) &&
                resumedBytes == committedBytes && resumedPackets > 0 &&
                mbedtls_sha256_update(&_voice_sha, resumed, resumedBytes) == 0 &&
                GetHAL().discardVoiceOpusThrough(ack.accepted_bytes);
            heap_caps_free(resumed);
            if (!resumedOk) {
                ack.error_code = "invalid_request";
                goto failed;
            }
        }
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_offset_samples = ack.accepted_bytes;
            _voice_chunk_sequence = ack.next_sequence;
            _voice_upload.sent_bytes = ack.accepted_bytes;
            _voice_transfer_stage = VoiceTransferStage::Streaming;
            _voice_upload.status = VoiceUploadStatus::Uploading;
            if (ack.accepted_bytes > localOffset) {
                _voice_consecutive_failures = 0;
                _voice_last_progress_ms = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
            }
        }
        return true;
    }

    if (action == VoiceTransferAction::Chunk) {
        constexpr std::size_t kChunkBytes = 8 * 1024;
        auto* samples = static_cast<uint8_t*>(heap_caps_malloc(kChunkBytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (!samples) goto failed;
        std::size_t offsetBytes = 0;
        uint32_t sequence = 0;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            offsetBytes = _voice_offset_samples;
            sequence = _voice_chunk_sequence;
        }
        std::size_t byteCount = 0;
        std::size_t packetCount = 0;
        // Reads whole packets only; a fragment would make the desktop build an
        // undecodable Ogg page.
        if (!GetHAL().readVoiceOpus(offsetBytes, samples, kChunkBytes, byteCount, packetCount)) {
            heap_caps_free(samples);
            goto failed;
        }
        if (byteCount == 0) {
            // The encoder has not completed a frame yet. Under streaming upload
            // this is an ordinary race with the recorder, not a failure, and
            // treating it as one previously aborted the whole session.
            heap_caps_free(samples);
            return true;
        }
        // mbedTLS needs room for the NUL it appends; a buffer sized to exactly
        // the encoded length is rejected outright, not truncated.
        std::string encoded(base64EncodedCapacity(byteCount), '\0');
        std::size_t encodedLength = 0;
        if (mbedtls_base64_encode(reinterpret_cast<unsigned char*>(encoded.data()), encoded.size(),
                                  &encodedLength, reinterpret_cast<const unsigned char*>(samples),
                                  byteCount) != 0) { heap_caps_free(samples); goto failed; }
        encoded.resize(encodedLength);
        request.type = VoiceMessageType::Chunk;
        request.voice_session_id = sessionId;
        request.chunk_sequence = sequence;
        request.pcm_base64 = std::move(encoded);
        if (!exchangeVoice(request, ack, _voice_http_client) || ack.next_sequence != sequence + 1 ||
            ack.accepted_bytes != offsetBytes + byteCount) {
            heap_caps_free(samples);
            goto failed;
        }
        if (!_voice_sha_active ||
            mbedtls_sha256_update(&_voice_sha, reinterpret_cast<const unsigned char*>(samples), byteCount) != 0) {
            heap_caps_free(samples);
            goto failed;
        }
        // The Bridge has durably accepted this exact cumulative prefix into the
        // live ASR session. Retain only the unacknowledged tail on the Watch so
        // recording duration is no longer bounded by the 192 KiB retry buffer.
        if (!GetHAL().discardVoiceOpusThrough(ack.accepted_bytes)) {
            heap_caps_free(samples);
            goto failed;
        }
        heap_caps_free(samples);
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_offset_samples = ack.accepted_bytes;
            ++_voice_chunk_sequence;
            _voice_upload.sent_bytes = static_cast<uint32_t>(_voice_offset_samples);
            _voice_consecutive_failures = 0;
            _voice_last_progress_ms = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
            // Only ever grows during a recording: the Bridge sends the tail it has
            // settled, and an ack that carries none must not blank what is on
            // screen - the service settles a sentence at a time, so most acks
            // legitimately carry nothing new.
            if (!ack.partial_text.empty()) _voice_upload.partial_text = ack.partial_text;
        }
        return true;
    }

    if (action == VoiceTransferAction::Finish) {
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_transfer_stage = VoiceTransferStage::Finishing;
        }
        if (_voice_audio_sha256.empty()) {
            std::array<unsigned char, 32> digest = {};
            if (!_voice_sha_active || mbedtls_sha256_finish(&_voice_sha, digest.data()) != 0) goto failed;
            mbedtls_sha256_free(&_voice_sha);
            _voice_sha_active = false;
            char shaHex[65] = {};
            for (std::size_t i = 0; i < digest.size(); ++i) {
                std::snprintf(shaHex + i * 2, 3, "%02x", digest[i]);
            }
            _voice_audio_sha256 = shaHex;
        }
        request.type = VoiceMessageType::Finish;
        request.voice_session_id = sessionId;
        request.total_chunks = _voice_chunk_sequence;
        request.total_bytes = totalBytes;
        request.audio_sha256 = _voice_audio_sha256;
        if (!exchangeVoice(request, ack, _voice_http_client) || (!ack.processing && !ack.completed) ||
            ack.accepted_bytes != totalBytes || ack.next_sequence != _voice_chunk_sequence) goto failed;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_transfer_stage = ack.completed ? VoiceTransferStage::Complete : VoiceTransferStage::Processing;
            _voice_upload.status = ack.completed ? VoiceUploadStatus::Complete : VoiceUploadStatus::Processing;
            _voice_processing_started_ms = ack.completed ? 0 :
                static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
            _voice_consecutive_failures = 0;
            _voice_retry_waiting = false;
            _voice_upload.error_code.clear();
            if (!ack.partial_text.empty()) _voice_upload.partial_text = ack.partial_text;
            if (ack.completed) {
                _voice_upload_pending = false;
                _voice_upload.raw_text = std::move(ack.raw_text);
                _voice_upload.refined_text = std::move(ack.refined_text);
            }
        }
        return true;
    }

    if (action == VoiceTransferAction::Poll) {
        const uint32_t nowMs = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
        if (voiceProcessingTimedOut(nowMs, _voice_processing_started_ms)) goto failed;
        request.type = VoiceMessageType::Status;
        request.voice_session_id = sessionId;
        if (!exchangeVoice(request, ack, _voice_http_client) || (!ack.processing && !ack.completed)) goto failed;
        bool completed = false;
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_consecutive_failures = 0;
            _voice_upload.error_code.clear();
            if (ack.processing) _voice_upload.status = VoiceUploadStatus::Processing;
            if (!ack.partial_text.empty()) _voice_upload.partial_text = ack.partial_text;
            if (ack.completed) {
                _voice_transfer_stage = VoiceTransferStage::Complete;
                _voice_upload.status = VoiceUploadStatus::Complete;
                _voice_upload_pending = false;
                _voice_upload.raw_text = std::move(ack.raw_text);
                _voice_upload.refined_text = std::move(ack.refined_text);
                completed = true;
            }
        }
        if (completed) releaseVoiceHttpClient();
        return true;
    }

    if (action == VoiceTransferAction::Cancel) {
        bool accepted = sessionId.empty();
        if (!sessionId.empty()) {
            request.type = VoiceMessageType::Cancel;
            request.voice_session_id = sessionId;
            request.cancel_reason = _voice_capture_stalled ? "capture_error"
                                  : _voice_abort_is_failure ? "disconnect" : "user";
            request.device_capture_status = static_cast<uint32_t>(captureStatus);
            request.device_captured_bytes = availableBytes;
            accepted = exchangeVoice(request, ack, _voice_http_client);
        }
        {
            std::lock_guard<std::mutex> lock(_voice_mutex);
            _voice_upload_pending = false;
            _voice_cancel_requested = false;
            _voice_transfer_stage = _voice_abort_is_failure || !accepted
                ? VoiceTransferStage::Failed : VoiceTransferStage::Cancelled;
            _voice_upload.status = _voice_transfer_stage == VoiceTransferStage::Failed
                ? VoiceUploadStatus::Failed : VoiceUploadStatus::Cancelled;
            if (!ack.error_code.empty()) _voice_upload.error_code = ack.error_code;
        }
        releaseVoiceHttpClient();
        return accepted;
    }

    return true;
failed:
    markVoiceUploadFailed(ack.error_code);
    return false;
}

void WatchBridgeReceiver::markVoiceUploadFailed(const std::string& errorCode)
{
    const Hal::VoiceCaptureStatus captureStatus = GetHAL().getVoiceCaptureStatus();
    const bool captureCanContinue = captureStatus == Hal::VoiceCaptureStatus::Idle ||
                                    captureStatus == Hal::VoiceCaptureStatus::Capturing ||
                                    captureStatus == Hal::VoiceCaptureStatus::Finishing ||
                                    captureStatus == Hal::VoiceCaptureStatus::Complete;
    const bool retryable = errorCode.empty() || errorCode == "asr_transport" ||
                           errorCode == "session_timeout";
    const uint32_t nowMs = static_cast<uint32_t>(xTaskGetTickCount() * portTICK_PERIOD_MS);
    {
        std::lock_guard<std::mutex> lock(_voice_mutex);
        _voice_recovery_stage = voiceRecoveryStage(_voice_transfer_stage, !_voice_audio_sha256.empty());
        ++_voice_consecutive_failures;
        const bool noProgress = _voice_recovery_stage != VoiceTransferStage::Processing &&
            voiceUploadProgressTimedOut(nowMs, _voice_last_progress_ms);
        const bool mayRetry = voiceCanRetryWithoutProgress(_voice_consecutive_failures) && !noProgress;
        // Kept even while the failure is still settling: the screen is rendered
        // from this snapshot, and losing the code here is what made every
        // failure look identical.
        if (!errorCode.empty()) _voice_upload.error_code = errorCode;
        else if (!mayRetry) _voice_upload.error_code = "session_timeout";
        // Rolling audio may already have released a Bridge-acknowledged prefix.
        // Never cancel and delete that remote spool merely because one exchange
        // failed. Transient failures reopen the same session automatically;
        // permanent failures retain its identity for the explicit Retry action.
        _voice_cancel_requested = false;
        _voice_abort_is_failure = false;
        if (!_voice_session_id.empty() && retryable && captureCanContinue && mayRetry) {
            _voice_transfer_stage = _voice_recovery_stage;
            _voice_upload.status = VoiceUploadStatus::Queued;
            _voice_upload_pending = true;
            _voice_retry_started_ms = nowMs;
            _voice_retry_waiting = true;
        } else {
            _voice_transfer_stage = VoiceTransferStage::Failed;
            _voice_upload.status = VoiceUploadStatus::Failed;
            _voice_upload_pending = false;
            _voice_retry_waiting = false;
        }
        ESP_LOGW(kTag, "voice transfer failed: recovery=%u failures=%lu code=%s chunks=%lu bytes=%lu retry=%u",
                 static_cast<unsigned>(_voice_recovery_stage),
                 static_cast<unsigned long>(_voice_consecutive_failures), _voice_upload.error_code.c_str(),
                 static_cast<unsigned long>(_voice_chunk_sequence), static_cast<unsigned long>(_voice_offset_samples),
                 static_cast<unsigned>(_voice_upload_pending));
    }
    // A failed exchange may have left the connection unusable; the next pass
    // establishes a fresh one rather than reusing a half-broken socket.
    releaseVoiceHttpClient();
}

void WatchBridgeReceiver::releaseVoiceHttpClient()
{
    if (_voice_http_client == nullptr) return;
    esp_http_client_cleanup(_voice_http_client);
    _voice_http_client = nullptr;
}

bool WatchBridgeReceiver::sendVoiceSubmit()
{
    VoiceUploadTarget target;
    std::string voiceSessionId;
    {
        std::lock_guard<std::mutex> lock(_voice_mutex);
        _voice_submit_pending = false;
        _voice_upload.status = VoiceUploadStatus::Submitting;
        // A re-Send must not inherit the previous attempt's reason.
        _voice_upload.error_code.clear();
        target = _voice_target;
        voiceSessionId = _voice_session_id;
    }
    VoiceRequest request;
    request.type = VoiceMessageType::Submit;
    request.voice_session_id = voiceSessionId;
    request.provider = target.provider;
    request.active_window = target.active_window;
    request.controller_lease_epoch = target.controller_lease_epoch;
    request.host_id = target.host_id;
    request.session_id = target.session_id;

    esp_http_client_config_t httpConfig = {};
    httpConfig.url = _config.bridge_url.c_str();
    httpConfig.cert_pem = _config.ca_pem.c_str();
    httpConfig.cert_len = _config.ca_pem.size() + 1;
    httpConfig.method = HTTP_METHOD_POST;
    httpConfig.timeout_ms = 10000;
    httpConfig.disable_auto_redirect = true;
    httpConfig.event_handler = httpEventHandler;
    httpConfig.buffer_size = 4096;
    httpConfig.buffer_size_tx = 2048;
    httpConfig.keep_alive_enable = true;
    httpConfig.skip_cert_common_name_check = false;
    httpConfig.common_name = kBridgeCertificateName;
    HttpClientGuard client{esp_http_client_init(&httpConfig)};
    VoiceAck ack;
    const bool submitted = client.handle &&
        esp_http_client_set_header(client.handle, "Content-Type", "application/json") == ESP_OK &&
        esp_http_client_set_header(client.handle, "Accept", "application/json") == ESP_OK &&
        exchangeVoice(request, ack, client.handle) && ack.submitted;
    std::lock_guard<std::mutex> lock(_voice_mutex);
    _voice_upload.status = submitted ? VoiceUploadStatus::Submitted : VoiceUploadStatus::SubmitFailed;
    // Kept for the same reason as the upload path: dropping the code here made
    // every submit failure render as the generic "VOICE FAILED", so a refused
    // target and a denied Accessibility grant looked identical on the wrist.
    if (!ack.error_code.empty()) _voice_upload.error_code = ack.error_code;
    return submitted;
}

bool WatchBridgeReceiver::postEnvelope(const std::string& requestBody, std::string& responseBody,
                                       int& statusCode, int timeoutMs)
{
    esp_http_client_config_t httpConfig = {};
    httpConfig.url = _config.bridge_url.c_str();
    httpConfig.cert_pem = _config.ca_pem.c_str();
    httpConfig.cert_len = _config.ca_pem.size() + 1;
    httpConfig.method = HTTP_METHOD_POST;
    httpConfig.timeout_ms = timeoutMs;
    httpConfig.disable_auto_redirect = true;
    httpConfig.event_handler = httpEventHandler;
    httpConfig.buffer_size = 4096;
    httpConfig.buffer_size_tx = 2048;
    httpConfig.keep_alive_enable = true;
    httpConfig.skip_cert_common_name_check = false;
    httpConfig.common_name = kBridgeCertificateName;

    esp_http_client_handle_t client = esp_http_client_init(&httpConfig);
    if (!client) {
        return false;
    }
    esp_http_client_set_header(client, "Content-Type", "application/json");
    esp_http_client_set_header(client, "Accept", "application/json");
    const bool ok = postEnvelopeWithClient(client, requestBody, responseBody, statusCode, timeoutMs);
    esp_http_client_cleanup(client);
    return ok;
}

bool WatchBridgeReceiver::postEnvelopeWithClient(esp_http_client_handle_t client,
                                                 const std::string& requestBody,
                                                 std::string& responseBody,
                                                 int& statusCode, int timeoutMs)
{
#if VIBECODING_BLE_RUNTIME
    if (_transport.load() == ReceiverTransport::Ble) {
        std::vector<uint8_t> response;
        if (!WatchBridgeBleTransport::instance().exchange(
                reinterpret_cast<const uint8_t*>(requestBody.data()), requestBody.size(),
                response, timeoutMs)) {
            statusCode = 0;
            return false;
        }
        responseBody.assign(reinterpret_cast<const char*>(response.data()), response.size());
        statusCode = 200;
        return true;
    }
#endif
    if (!client) return false;
    HttpResponseBuffer response;
    response.bytes.reserve(8192);
    esp_http_client_set_user_data(client, &response);
    esp_http_client_set_timeout_ms(client, timeoutMs);
    esp_http_client_set_post_field(client, requestBody.data(), static_cast<int>(requestBody.size()));
    const esp_err_t result = esp_http_client_perform(client);
    // response is stack-owned; never retain its address on a reused HTTP client.
    esp_http_client_set_user_data(client, nullptr);
    statusCode = result == ESP_OK ? esp_http_client_get_status_code(client) : 0;
    if (result != ESP_OK || response.overflow || statusCode != 200 || response.bytes.empty()) {
        // TLS setup failing with -0x7F00 is an allocation failure, so the heap
        // state at that moment is the only way to tell which pool ran out.
        ESP_LOGW(kTag, "HTTPS_MEM internal_free=%u internal_largest=%u psram_free=%u",
                 static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_INTERNAL)),
                 static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL)),
                 static_cast<unsigned>(heap_caps_get_free_size(MALLOC_CAP_SPIRAM)));
        ESP_LOGW(kTag, "HTTPS exchange failed: error=%s, http=%d, bytes=%u, overflow=%s",
                 esp_err_to_name(result), statusCode,
                 static_cast<unsigned>(response.bytes.size()), response.overflow ? "yes" : "no");
        return false;
    }
    responseBody = std::move(response.bytes);
    return true;
}

bool WatchBridgeReceiver::popCommand(DeviceCommand& output)
{
    std::lock_guard<std::mutex> lock(_command_mutex);
    if (_command_count == 0) {
        return false;
    }
    output = _command_queue[_command_head];
    _command_head = (_command_head + 1) % _command_queue.size();
    --_command_count;
    return true;
}

void WatchBridgeReceiver::setStatus(ReceiverStatus status)
{
    const ReceiverStatus previous = _status.exchange(status);
    if (previous != status) {
        ESP_LOGI(kTag, "connection state: %s -> %s", receiverStatusText(previous),
                 receiverStatusText(status));
    }
}

}  // namespace vibecoding
