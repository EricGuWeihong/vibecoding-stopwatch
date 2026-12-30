/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_envelope.h"
#include "watch_voice_queue_policy.h"
#include "watch_voice_transfer_state.h"
#include "watch_bridge_transport_lifecycle.h"
#include "watch_bridge_transport_policy.h"
#include "watch_desktop_focus_state.h"

#include <esp_http_client.h>
#include <mbedtls/sha256.h>
#include <atomic>
#include <array>
#include <cstdint>
#include <mutex>

namespace vibecoding {

enum class ReceiverStatus : uint8_t {
    Disabled,
    ConfigMissing,
    ConfigInvalid,
    WifiMissing,
    WifiConnecting,
    BridgeConnecting,
    Online,
    Backoff,
    AuthError,
    BleAdvertising,
    BleConnecting,
    TransportFault,
};

enum class ReceiverTransport : uint8_t { Wifi, Ble, Switching, Fault };

enum class VoiceUploadStatus : uint8_t {
    Idle, Queued, Uploading, Processing, Complete, Cancelled, Failed,
    SubmitQueued, Submitting, Submitted, SubmitFailed,
};

struct VoiceUploadTarget {
    ProviderId provider = ProviderId::Codex;
    /** Focused-window delivery; `session_id` then carries the window bundle id. */
    bool active_window = false;
    uint32_t controller_lease_epoch = 0;
    std::string host_id;
    std::string session_id;
    /**
     * The task the wearer has selected, kept even when `session_id` has been
     * replaced by a window bundle id. Delivery still goes to the window; this
     * is what lets the desktop open the right conversation when recording
     * starts, which the bundle id alone can never say.
     */
    std::string conversation_id;
};

struct VoiceUploadSnapshot {
    VoiceUploadStatus status = VoiceUploadStatus::Idle;
    uint32_t sent_bytes = 0;
    uint32_t total_bytes = 0;
    std::string raw_text;
    std::string refined_text;
    /** Recognised so far while recording; progress only, never delivered. */
    std::string partial_text;
    /** Bridge's bounded failure code; rendered via voiceErrorText(), never shown raw. */
    std::string error_code;
};

class WatchBridgeReceiver {
public:
    WatchBridgeReceiver();
    void start();
    bool reloadAfterPairing();
    bool selectHostProfile(std::size_t index);
    ReceiverStatus status() const;
    bool wifiStarted() const;
    ReceiverTransport transport() const;
    void setNativeAppsReady();
    bool requestBleFallback();
    bool requestWifiTransport();
    bool copySnapshotIfNew(uint32_t knownRevision, WatchBridgeState& output,
                           uint32_t& newRevision) const;
    bool queueCommand(const DeviceCommand& command);
    DesktopFocusOutcome desktopFocusOutcome() const;
    /** Outcome of the answer queued with `localSeq`; Idle for any older submission. */
    CommandOutcome questionAnswerOutcome(uint32_t localSeq) const;
    /**
     * Outcome of another mutation (a read mark, an approval decision) queued
     * with a non-zero `local_seq`; Idle once it has dropped out of the last few.
     */
    CommandOutcome commandOutcome(uint32_t localSeq) const;
    /** Counts every accepted snapshot exchange, "unchanged" answers included. */
    uint32_t snapshotConfirmations() const { return _snapshot_confirmations.load(); }
    /**
     * Revision of the latest stored snapshot, lock-free. The UI compares it
     * every frame and copies the snapshot only when it moved.
     */
    uint32_t snapshotRevision() const { return _published_revision.load(); }
    /**
     * A new recording has started capturing. An upload that failed for an
     * earlier recording must not be resumed with this one's audio.
     */
    void noteVoiceCaptureStarted();
    VoiceQueueResult queueVoiceUpload(const VoiceUploadTarget& target);
    bool queueVoiceSubmit(const VoiceUploadTarget& target);
    void cancelVoiceUpload();
    VoiceUploadSnapshot voiceUploadSnapshot() const;
    void clearVoiceUpload();

private:
    static void taskEntry(void* context);
    static esp_err_t httpEventHandler(esp_http_client_event_t* event);
    void run();
    // Every request runs inside a Bridge-issued envelope session. The public
    // entry point opens one with hello when none exists; if the Bridge then
    // answers session_required - it restarted, or the time base drifted - the
    // request was provably not executed, so a new session is opened and the
    // request is built and sent once more.
    template <typename Attempt>
    bool withEnvelopeSession(esp_http_client_handle_t client, Attempt&& attempt);
    bool ensureEnvelopeSession(esp_http_client_handle_t client);
    void resetEnvelopeSession();
    bool envelopeTimestamp(char* output, std::size_t size) const;
    bool fetchSnapshot();
    bool fetchSnapshotInSession(bool& sessionRequired);
    bool sendCommand(const DeviceCommand& command);
    bool sendCommandInSession(const DeviceCommand& command, bool& sessionRequired);
    bool exchangeVoiceInSession(const VoiceRequest& request, VoiceAck& ack, esp_http_client_handle_t client,
                                bool& sessionRequired);
    bool sendVoiceUpload();
    bool sendVoiceSubmit();
    bool exchangeVoice(const VoiceRequest& request, VoiceAck& ack, esp_http_client_handle_t client);
    void releaseVoiceHttpClient();
    void markVoiceUploadFailed(const std::string& errorCode = std::string());
    bool postEnvelope(const std::string& requestBody, std::string& responseBody, int& statusCode,
                      int timeoutMs = 10000);
    bool postEnvelopeWithClient(esp_http_client_handle_t client, const std::string& requestBody,
                                std::string& responseBody, int& statusCode, int timeoutMs);
    bool popCommand(DeviceCommand& output);
    bool applyActiveHostProfile();
    bool advanceTransportLifecycle();
    void noteTransportHealth(bool healthy);
    bool mutationInFlight() const;
    bool waitForWorkOrTransportChange(uint32_t milliseconds, bool wakeOnDoorbell = false);

public:
    TransportPreference transportPreference() const { return _transport_preference.load(); }
    void setTransportPreference(TransportPreference preference);
    /** A refused or failed BLE attempt is still holding off the next one. */
    bool bleCooldownActive() const;

private:
    // Factory default for a watch with no stored preference. AUTO does not
    // return to Wi-Fi by itself once it is on BLE, so it is not a safe default
    // for someone who has not set up the desktop BLE helper.
    std::atomic<TransportPreference> _transport_preference{TransportPreference::WifiOnly};
    /**
     * Set when the controller could not be brought up at all (memory gate
     * refused or start() failed), not when no peer connected. Atomic because
     * Settings reads the cooldown from the UI task.
     */
    std::atomic<bool> _ble_start_failed{false};
    std::atomic<uint32_t> _last_ble_failure_ms{0};
    bool activeTransportConnected() const;
    void setStatus(ReceiverStatus status);

    BridgeDeviceConfig _config;
    EnvelopeSession _envelope_session;
    // The Bridge clock (seconds since the epoch) at hello.ack, and this device's
    // monotonic clock at that moment. Envelopes are stamped from the pair, so
    // freshness on the Bridge never depends on this device's RTC being set.
    uint32_t _bridge_time_seconds = 0;
    uint32_t _bridge_time_reference_ms = 0;
    uint32_t _lease_epoch = 0;
    uint32_t _request_sequence = 0;
    uint32_t _highest_response_sequence = 0;
    std::atomic<ReceiverStatus> _status = ReceiverStatus::Disabled;
    std::atomic<bool> _started = false;
    std::atomic<bool> _task_running = false;
    std::atomic<bool> _reload_requested = false;
    std::atomic<bool> _wifi_started = false;
    std::atomic<bool> _transport_ready = false;
    std::atomic<bool> _native_apps_ready = false;
    std::atomic<bool> _ble_requested = false;
    std::atomic<bool> _wifi_requested = false;
    std::atomic<ReceiverTransport> _transport = ReceiverTransport::Wifi;
    LocalTransportState _transport_state = LocalTransportState::WifiActive;
    mutable std::mutex _snapshot_mutex;
    // Two whole snapshots are many kilobytes each. They live in PSRAM: kept
    // inline, the receiver (a function-local static, so in .bss) took internal
    // RAM the BLE runtime gate needs, and once the question prompt grew them the
    // largest free internal block fell below the gate and BLE never started.
    WatchBridgeState& _snapshot;
    WatchBridgeState& _snapshot_staging;
    uint32_t _snapshot_revision = 0;
    std::string _snapshot_wire_revision;
    uint32_t _negotiated_ble_poll_interval_ms = 0;
    mutable std::mutex _command_mutex;
    std::array<DeviceCommand, 4> _command_queue = {};
    std::size_t _command_head = 0;
    std::size_t _command_count = 0;
    std::atomic<DesktopFocusOutcome> _desktop_focus_outcome = DesktopFocusOutcome::Idle;
    // Both guarded by _command_mutex.
    CommandOutcome _question_answer_outcome = CommandOutcome::Idle;
    uint32_t _question_answer_seq = 0;
    void noteQuestionAnswerOutcome(uint32_t localSeq, CommandOutcome outcome);
    struct TrackedCommand {
        uint32_t seq = 0;
        CommandOutcome outcome = CommandOutcome::Idle;
    };
    // Guarded by _command_mutex. Other commands than question answers.
    std::array<TrackedCommand, 4> _tracked_commands = {};
    std::size_t _tracked_next = 0;
    void noteCommandOutcome(const DeviceCommand& command, CommandOutcome outcome);
    std::atomic<uint32_t> _snapshot_confirmations{0};
    std::atomic<uint32_t> _published_revision{0};
    mutable std::mutex _voice_mutex;
    VoiceUploadTarget _voice_target;
    VoiceUploadSnapshot _voice_upload;
    bool _voice_upload_pending = false;
    bool _voice_submit_pending = false;
    bool _voice_cancel_requested = false;
    std::string _voice_session_id;
    /** Bumped by noteVoiceCaptureStarted(); both guarded by _voice_mutex. */
    uint32_t _voice_capture_generation = 0;
    /** The capture generation the current upload session streams. */
    uint32_t _voice_upload_capture = 0;
    VoiceTransferStage _voice_transfer_stage = VoiceTransferStage::Idle;
    VoiceTransferStage _voice_recovery_stage = VoiceTransferStage::Queued;
    uint32_t _voice_consecutive_failures = 0;
    uint32_t _voice_last_progress_ms = 0;
    uint32_t _voice_retry_started_ms = 0;
    bool _voice_retry_waiting = false;
    std::size_t _voice_offset_samples = 0;
    uint32_t _voice_chunk_sequence = 0;
    mbedtls_sha256_context _voice_sha = {};
    bool _voice_sha_active = false;
    std::string _voice_audio_sha256;
    // Reused for every action of one Voice session; a per-chunk client forced a
    // TLS handshake per 8 KiB and dominated upload time. Owned by the receiver
    // task only, and released on every terminal transition.
    esp_http_client_handle_t _voice_http_client = nullptr;
    bool _voice_abort_is_failure = false;
    uint32_t _voice_processing_started_ms = 0;
    uint32_t _voice_wait_started_ms = 0;
    bool _voice_capture_stalled = false;
    uint32_t _ble_stop_started_ms = 0;
    bool _ble_stop_tracking = false;
    uint32_t _transport_unhealthy_since_ms = 0;
    uint32_t _last_automatic_ble_attempt_ms = 0;
    uint32_t _ble_waiting_since_ms = 0;
    bool _transport_unhealthy_tracking = false;
    bool _automatic_ble_attempted = false;
    bool _ble_waiting_tracking = false;
};

WatchBridgeReceiver& GetWatchBridgeReceiver();
const char* receiverStatusText(ReceiverStatus status);

}  // namespace vibecoding
