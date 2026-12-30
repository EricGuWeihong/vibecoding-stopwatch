/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_command.h"
#include "watch_bridge_config.h"
#include "watch_bridge_kdf.h"
#include "watch_bridge_state.h"

#include <cstddef>
#include <cstdint>
#include <string>

namespace vibecoding {

// 2.0.0: the tag is computed under HKDF(authKey, "vibecoding/v2/envelope-mac")
// instead of under the pairing key, and the signed text carries the session
// nonce the Bridge issued in hello.ack. Mirrors bridge/src/protocol/bridge-envelope.ts.
inline constexpr const char* kBridgeEnvelopeVersion = "2.0.0";
inline constexpr std::size_t kMaxEnvelopeBytes = 64 * 1024;
inline constexpr std::size_t kSessionNonceLength = 22;  // 16 bytes, base64url

// What every envelope after pairing is signed with and bound to.
//
// `nonce` is empty until the Bridge answers `hello`. It is random per hello and
// the Bridge keeps it only in memory, so nothing signed for one session - a
// captured command, say - is accepted in another, including after a Bridge
// restart. `mac_key` is derived once per host profile.
struct EnvelopeSession {
    WatchKey mac_key = {};
    std::string nonce;
};

enum class EnvelopeStatus : uint8_t {
    Ok,
    InvalidArgument,
    TooLarge,
    InvalidJson,
    InvalidEnvelope,
    AuthenticationFailed,
    ReplayRejected,
    InvalidSnapshot,
    // The Bridge authenticated the request but holds no session for its nonce
    // (it restarted, or the time base drifted), and says so for exactly the
    // request that was sent. Nothing was executed; open a new session with
    // hello and send the request again.
    SessionRequired,
};

enum class VoiceMessageType : uint8_t { Start, Chunk, Finish, Status, Cancel, Submit };

struct VoiceRequest {
    VoiceMessageType type = VoiceMessageType::Start;
    std::string voice_session_id;
    ProviderId provider = ProviderId::Codex;
    /**
     * Addresses the focused desktop window instead of a provider session. A flag
     * rather than a third ProviderId because every other use of ProviderId is a
     * provider, and widening that enum would ripple through unrelated switches.
     * When set, `session_id` carries the target window's bundle id.
     */
    bool active_window = false;
    uint32_t controller_lease_epoch = 0;
    std::string host_id;
    std::string session_id;
    /** Selected conversation, sent with Start so the desktop can open it. */
    std::string conversation_id;
    uint32_t chunk_sequence = 0;
    std::string pcm_base64;
    uint32_t total_chunks = 0;
    uint32_t total_bytes = 0;
    std::string audio_sha256;
    std::string cancel_reason;
    /** Opus session: raw packets are sent, the desktop builds the Ogg container. */
    bool opus = false;
    uint32_t opus_frame_ms = 20;
    uint32_t opus_pre_skip = 0;
    /** Diagnostic only: HAL capture status and captured bytes at cancel time. */
    uint32_t device_capture_status = 0;
    uint32_t device_captured_bytes = 0;
};

struct VoiceAck {
    bool accepted = false;
    bool completed = false;
    bool processing = false;
    bool submitted = false;
    uint32_t next_sequence = 0;
    uint32_t accepted_bytes = 0;
    uint32_t credit_bytes = 0;
    std::string raw_text;
    std::string refined_text;
    /**
     * What has been recognised so far while still recording. Never the final
     * text - it carries no refinement and the sentence being spoken is missing -
     * so it is shown as progress and never delivered anywhere.
     */
    std::string partial_text;
    /**
     * Bridge's bounded failure code on a rejection, e.g. `window_focus_changed`.
     * Empty when the Bridge sent none. The device renders its own fixed text per
     * code and never displays this string, so a code it does not recognise
     * degrades to the generic failure rather than putting wire data on screen.
     */
    std::string error_code;
};

enum class SnapshotResponseDisposition : uint8_t { Updated, Unchanged };

struct SnapshotResponseMetadata {
    SnapshotResponseDisposition disposition = SnapshotResponseDisposition::Updated;
    std::string revision;
    /** Volatile transport hint. It is never persisted into a host profile. */
    uint32_t next_poll_ms = 0;
};

// `hello` opens a session. It is the only request sent without a session nonce
// and its timestamp is not checked by the Bridge, so it works with an unset
// clock; `watchNonce` (16 random bytes, base64url) is what makes the answer
// fresh.
EnvelopeStatus createHelloRequestEnvelope(const BridgeDeviceConfig& config,
                                          const EnvelopeSession& session,
                                          uint32_t sequence,
                                          uint32_t leaseEpoch,
                                          const std::string& timestamp,
                                          const std::string& watchNonce,
                                          std::string& requestId,
                                          std::string& output);

// Accepts hello.ack only if it echoes `expectedWatchNonce`. `bridgeTime` is the
// Bridge clock in seconds since the epoch; later envelopes are stamped from it.
EnvelopeStatus decodeHelloAckResponseEnvelope(const BridgeDeviceConfig& config,
                                              const EnvelopeSession& session,
                                              const uint8_t* bytes,
                                              std::size_t length,
                                              const std::string& expectedRequestId,
                                              uint32_t expectedLeaseEpoch,
                                              const std::string& expectedWatchNonce,
                                              uint32_t& highestResponseSequence,
                                              std::string& sessionNonce,
                                              uint32_t& bridgeTime);

EnvelopeStatus createSnapshotRequestEnvelope(const BridgeDeviceConfig& config,
                                             const EnvelopeSession& session,
                                             uint32_t sequence,
                                             uint32_t leaseEpoch,
                                             const std::string& timestamp,
                                             const std::string& knownRevision,
                                             std::string& requestId,
                                             std::string& output,
                                             /**
                                              * Adds `capabilities: ["doorbell"]`: this Watch
                                              * understands the BLE "poll now" frame. An older
                                              * Bridge ignores the key.
                                              */
                                             bool declareDoorbell = false);

// The response decoders take `sentRequest`, the request envelope exactly as it
// was sent: a session_required answer is accepted only if it names that
// request by its tag.
EnvelopeStatus decodeSnapshotResponseEnvelope(const BridgeDeviceConfig& config,
                                              const EnvelopeSession& session,
                                              const std::string& sentRequest,
                                              const uint8_t* bytes,
                                              std::size_t length,
                                              const std::string& expectedRequestId,
                                              uint32_t expectedLeaseEpoch,
                                              const std::string& expectedKnownRevision,
                                              uint32_t expectedControllerLeaseEpoch,
                                              uint32_t& highestResponseSequence,
                                              SnapshotResponseMetadata& metadata,
                                              // Caller-owned staging; commit only when Ok is returned.
                                              WatchBridgeState& output);

EnvelopeStatus createCommandRequestEnvelope(const BridgeDeviceConfig& config,
                                            const EnvelopeSession& session,
                                            const DeviceCommand& command,
                                            uint32_t sequence,
                                            uint32_t leaseEpoch,
                                            const std::string& timestamp,
                                            std::string& requestId,
                                            std::string& output);

EnvelopeStatus decodeCommandAckResponseEnvelope(const BridgeDeviceConfig& config,
                                                const EnvelopeSession& session,
                                                const std::string& sentRequest,
                                                const uint8_t* bytes,
                                                std::size_t length,
                                                const std::string& expectedRequestId,
                                                uint32_t expectedLeaseEpoch,
                                                uint32_t& highestResponseSequence,
                                                bool& accepted,
                                                // Additive: set when the Bridge reports that only the
                                                // application was raised. Absent on older Bridges, which
                                                // leaves it false and the outcome unchanged.
                                                bool* appOnly = nullptr);

EnvelopeStatus createVoiceRequestEnvelope(const BridgeDeviceConfig& config,
                                          const EnvelopeSession& session,
                                          const VoiceRequest& request,
                                          uint32_t sequence,
                                          uint32_t transportLeaseEpoch,
                                          const std::string& timestamp,
                                          std::string& requestId,
                                          std::string& output);

EnvelopeStatus decodeVoiceAckResponseEnvelope(const BridgeDeviceConfig& config,
                                              const EnvelopeSession& session,
                                              const std::string& sentRequest,
                                              const uint8_t* bytes,
                                              std::size_t length,
                                              const std::string& expectedRequestId,
                                              uint32_t expectedTransportLeaseEpoch,
                                              uint32_t& highestResponseSequence,
                                              VoiceAck& output);

}  // namespace vibecoding
