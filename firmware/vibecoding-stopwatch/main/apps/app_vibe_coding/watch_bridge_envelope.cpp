/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_envelope.h"

#include "watch_bridge_canonical.h"
#include "watch_bridge_command_payload.h"
#include "watch_voice_transfer_state.h"

#include <ArduinoJson.h>
#include <mbedtls/base64.h>
#include <mbedtls/md.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>

namespace vibecoding {
namespace {

/**
 * Upper bound on chunks in one Voice session, matching VOICE_PCM_MAX_CHUNKS.
 *
 * 256 was dimensioned for PCM, where a chunk fills the whole 8 KiB window and
 * 256 of them cover the 1,920,000 byte budget. Opus streams while the wearer is
 * still speaking, so a chunk carries whatever the encoder has finished - around
 * 200 bytes measured - and the count ran out after roughly 20 seconds while the
 * byte budget was barely touched. The byte cap is the duration limit; this only
 * has to stop the sequence growing without bound.
 */
// Rolling Voice has no product-level duration cap. Keep only uint32 wire bounds;
// one value remains reserved so nextSequence can still be represented.
constexpr uint32_t kMaxVoiceChunks = 0xfffffffeU;

bool safeText(JsonVariantConst value, std::size_t maxLength, const char** output)
{
    if (!value.is<const char*>()) {
        return false;
    }
    const char* text = value.as<const char*>();
    if (!text) {
        return false;
    }
    const std::size_t length = std::strlen(text);
    if (length == 0 || length > maxLength || std::strpbrk(text, "\r\n") != nullptr) {
        return false;
    }
    *output = text;
    return true;
}

bool validSnapshotRevision(const char* value)
{
    if (!value || std::strlen(value) != 43) return false;
    for (const char* cursor = value; *cursor != '\0'; ++cursor) {
        const char ch = *cursor;
        if (!((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
              (ch >= '0' && ch <= '9') || ch == '_' || ch == '-')) return false;
    }
    return true;
}

bool validSessionNonce(const char* value)
{
    if (!value || std::strlen(value) != kSessionNonceLength) return false;
    for (const char* cursor = value; *cursor != '\0'; ++cursor) {
        const char ch = *cursor;
        if (!((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') ||
              (ch >= '0' && ch <= '9') || ch == '_' || ch == '-')) return false;
    }
    return true;
}

// `sessionNonce` is always a line of the signed text - empty outside a session -
// so the binding cannot be added to or stripped from an envelope in transit.
std::string signingText(const char* messageType, const char* requestId, const char* sessionId,
                        const char* sessionNonce,
                        uint32_t sequence, uint32_t leaseEpoch, const char* timestamp,
                        std::size_t payloadLength, const std::string& canonicalPayload)
{
    std::string text;
    text.reserve(canonicalPayload.size() + 256);
    text += kBridgeEnvelopeVersion;
    text += '\n';
    text += messageType;
    text += '\n';
    text += requestId;
    text += '\n';
    text += sessionId;
    text += '\n';
    text += sessionNonce;
    text += '\n';
    text += std::to_string(sequence);
    text += '\n';
    text += std::to_string(leaseEpoch);
    text += '\n';
    text += timestamp;
    text += '\n';
    text += std::to_string(payloadLength);
    text += '\n';
    text += canonicalPayload;
    return text;
}

bool createAuthTag(const std::string& signing, const std::array<uint8_t, 32>& key,
                   std::string& output)
{
    const mbedtls_md_info_t* info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
    if (!info) {
        return false;
    }
    std::array<unsigned char, 32> digest = {};
    if (mbedtls_md_hmac(info, key.data(), key.size(),
                        reinterpret_cast<const unsigned char*>(signing.data()), signing.size(),
                        digest.data()) != 0) {
        return false;
    }
    std::array<unsigned char, 48> encoded = {};
    std::size_t encodedLength = 0;
    if (mbedtls_base64_encode(encoded.data(), encoded.size(), &encodedLength,
                              digest.data(), digest.size()) != 0 || encodedLength == 0) {
        return false;
    }
    output.assign(reinterpret_cast<const char*>(encoded.data()), encodedLength);
    std::replace(output.begin(), output.end(), '+', '-');
    std::replace(output.begin(), output.end(), '/', '_');
    while (!output.empty() && output.back() == '=') {
        output.pop_back();
    }
    return output.size() == 43;
}

bool constantTimeEqual(const char* received, const std::string& expected)
{
    if (!received || std::strlen(received) != expected.size()) {
        return false;
    }
    unsigned char difference = 0;
    for (std::size_t index = 0; index < expected.size(); ++index) {
        difference |= static_cast<unsigned char>(received[index]) ^
                      static_cast<unsigned char>(expected[index]);
    }
    return difference == 0;
}

enum class SessionBinding : uint8_t {
    Unbound,  // hello and hello.ack: no session exists yet
    Bound,    // everything else: carries and is signed for the session nonce
};

EnvelopeStatus encodeEnvelope(const BridgeDeviceConfig& config, const EnvelopeSession& session,
                              SessionBinding binding, const char* messageType,
                              const std::string& requestId, uint32_t sequence, uint32_t leaseEpoch,
                              const std::string& timestamp, JsonVariantConst payload, std::string& output)
{
    // A bound request without a session would be an unbound one in disguise.
    if (binding == SessionBinding::Bound && !validSessionNonce(session.nonce.c_str())) {
        return EnvelopeStatus::InvalidArgument;
    }
    const char* sessionNonce = binding == SessionBinding::Bound ? session.nonce.c_str() : "";
    std::string canonicalPayload;
    if (!canonicalizeBridgeJson(payload, canonicalPayload) || canonicalPayload.size() > kMaxSnapshotBytes) {
        return EnvelopeStatus::InvalidArgument;
    }
    const std::string signing = signingText(messageType, requestId.c_str(), config.session_id.c_str(),
                                            sessionNonce, sequence, leaseEpoch, timestamp.c_str(),
                                            canonicalPayload.size(), canonicalPayload);
    std::string authTag;
    if (!createAuthTag(signing, session.mac_key, authTag)) {
        return EnvelopeStatus::AuthenticationFailed;
    }
    JsonDocument envelope;
    envelope["protocolVersion"] = kBridgeEnvelopeVersion;
    envelope["messageType"] = messageType;
    envelope["requestId"] = requestId;
    envelope["sessionId"] = config.session_id;
    if (binding == SessionBinding::Bound) envelope["sessionNonce"] = sessionNonce;
    envelope["sequence"] = sequence;
    envelope["leaseEpoch"] = leaseEpoch;
    envelope["timestamp"] = timestamp;
    envelope["payloadLength"] = canonicalPayload.size();
    envelope["payload"].set(payload);
    envelope["authTag"] = authTag;
    output.clear();
    serializeJson(envelope, output);
    return output.empty() || output.size() > kMaxEnvelopeBytes ? EnvelopeStatus::TooLarge
                                                               : EnvelopeStatus::Ok;
}

struct VerifiedResponse {
    uint32_t sequence = 0;
    std::string canonical_payload;
};

// The tag of an envelope serialised by encodeEnvelope(), where authTag is the
// last member: ..."authTag":"<43 characters>"}. Empty if `envelope` is not one.
std::string sentAuthTag(const std::string& envelope)
{
    constexpr char kMember[] = "\"authTag\":\"";
    constexpr std::size_t kMemberLength = sizeof(kMember) - 1;
    constexpr std::size_t kTagLength = 43;
    if (envelope.size() < kMemberLength + kTagLength + 2 ||
        envelope.compare(envelope.size() - 2, 2, "\"}") != 0 ||
        envelope.compare(envelope.size() - 2 - kTagLength - kMemberLength, kMemberLength, kMember) != 0) {
        return {};
    }
    return envelope.substr(envelope.size() - 2 - kTagLength, kTagLength);
}

EnvelopeStatus verifyResponseEnvelope(const BridgeDeviceConfig& config, const EnvelopeSession& session,
                                      SessionBinding binding, const std::string& sentRequest,
                                      const uint8_t* bytes,
                                      std::size_t length, const std::string& expectedRequestId,
                                      const char* expectedMessageType, uint32_t expectedLeaseEpoch,
                                      uint32_t highestResponseSequence, VerifiedResponse& output)
{
    if (!bytes || length == 0) {
        return EnvelopeStatus::InvalidArgument;
    }
    if (length > kMaxEnvelopeBytes) {
        return EnvelopeStatus::TooLarge;
    }
    JsonDocument document;
    const DeserializationError parseError = deserializeJson(document, bytes, length);
    if (parseError || document.overflowed() || !document.is<JsonObjectConst>()) {
        return EnvelopeStatus::InvalidJson;
    }
    const JsonObjectConst root = document.as<JsonObjectConst>();
    const char* protocolVersion = nullptr;
    const char* messageType = nullptr;
    const char* requestId = nullptr;
    const char* sessionId = nullptr;
    const char* timestamp = nullptr;
    const char* receivedTag = nullptr;
    if (!safeText(root["protocolVersion"], 16, &protocolVersion) ||
        std::strcmp(protocolVersion, kBridgeEnvelopeVersion) != 0 ||
        !safeText(root["messageType"], 24, &messageType) ||
        !safeText(root["requestId"], 160, &requestId) || expectedRequestId != requestId ||
        !safeText(root["sessionId"], 160, &sessionId) || config.session_id != sessionId ||
        !safeText(root["timestamp"], 40, &timestamp) ||
        !safeText(root["authTag"], 64, &receivedTag) ||
        !root["sequence"].is<uint32_t>() || !root["leaseEpoch"].is<uint32_t>() ||
        !root["payloadLength"].is<uint32_t>()) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    // The Bridge answers a request it authenticated but has no session for with
    // an unbound `error`. Any other message type must be the expected one, and
    // must name exactly the session this request was sent in.
    const bool sessionError = binding == SessionBinding::Bound && std::strcmp(messageType, "error") == 0;
    if (!sessionError && std::strcmp(messageType, expectedMessageType) != 0) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    const char* sessionNonce = "";
    if (!root["sessionNonce"].isNull()) {
        if (!root["sessionNonce"].is<const char*>() ||
            !validSessionNonce(root["sessionNonce"].as<const char*>())) {
            return EnvelopeStatus::InvalidEnvelope;
        }
        sessionNonce = root["sessionNonce"].as<const char*>();
    }
    const bool expectBound = binding == SessionBinding::Bound && !sessionError;
    if (expectBound ? (session.nonce.empty() || session.nonce != sessionNonce) : sessionNonce[0] != '\0') {
        return EnvelopeStatus::InvalidEnvelope;
    }
    const uint32_t sequence = root["sequence"].as<uint32_t>();
    const uint32_t leaseEpoch = root["leaseEpoch"].as<uint32_t>();
    const uint32_t payloadLength = root["payloadLength"].as<uint32_t>();
    if (sequence == 0 || leaseEpoch != expectedLeaseEpoch || payloadLength > kMaxSnapshotBytes) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    output.canonical_payload.clear();
    output.canonical_payload.reserve(payloadLength);
    if (!canonicalizeBridgeJson(root["payload"], output.canonical_payload) ||
        output.canonical_payload.size() != payloadLength) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    const std::string signing = signingText(messageType, requestId, sessionId, sessionNonce, sequence,
                                            leaseEpoch, timestamp, payloadLength, output.canonical_payload);
    std::string expectedTag;
    if (!createAuthTag(signing, session.mac_key, expectedTag) ||
        !constantTimeEqual(receivedTag, expectedTag)) {
        return EnvelopeStatus::AuthenticationFailed;
    }
    output.sequence = sequence;
    if (sessionError) {
        // Authentic and addressed to this very request, so the request was
        // provably not executed. Only this one code is understood.
        //
        // Not held to the response sequence: a restarted Bridge may count from
        // below what this device last saw, and refusing its "open a new session"
        // would leave the device locked out until its own reboot. Request ids
        // are never reused, so an old copy of this error cannot fit a new
        // request, and all it can ever cause is a fresh hello.
        //
        // It must also name the request it refuses by that request's own tag.
        // The request id alone would be enough only for as long as ids are
        // never reused, which rests on the lease epoch always advancing.
        const std::string requestTag = sentAuthTag(sentRequest);
        return !requestTag.empty() &&
                       output.canonical_payload ==
                           "{\"code\":\"session_required\",\"request\":\"" + requestTag + "\"}"
                   ? EnvelopeStatus::SessionRequired : EnvelopeStatus::InvalidEnvelope;
    }
    if (sequence <= highestResponseSequence) {
        return EnvelopeStatus::ReplayRejected;
    }
    return EnvelopeStatus::Ok;
}

}  // namespace

EnvelopeStatus createHelloRequestEnvelope(const BridgeDeviceConfig& config,
                                          const EnvelopeSession& session,
                                          uint32_t sequence,
                                          uint32_t leaseEpoch,
                                          const std::string& timestamp,
                                          const std::string& watchNonce,
                                          std::string& requestId,
                                          std::string& output)
{
    if (validateBridgeDeviceConfig(config) != BridgeConfigStatus::Ready || sequence == 0 ||
        leaseEpoch == 0 || timestamp.empty() || timestamp.size() > 40 ||
        !validSessionNonce(watchNonce.c_str())) {
        return EnvelopeStatus::InvalidArgument;
    }
    requestId = "hello-" + std::to_string(leaseEpoch) + "-" + std::to_string(sequence);
    JsonDocument payload;
    payload["watchNonce"] = watchNonce;
    return encodeEnvelope(config, session, SessionBinding::Unbound, "hello", requestId, sequence,
                          leaseEpoch, timestamp, payload.as<JsonVariantConst>(), output);
}

EnvelopeStatus decodeHelloAckResponseEnvelope(const BridgeDeviceConfig& config,
                                              const EnvelopeSession& session,
                                              const uint8_t* bytes,
                                              std::size_t length,
                                              const std::string& expectedRequestId,
                                              uint32_t expectedLeaseEpoch,
                                              const std::string& expectedWatchNonce,
                                              uint32_t& highestResponseSequence,
                                              std::string& sessionNonce,
                                              uint32_t& bridgeTime)
{
    sessionNonce.clear();
    bridgeTime = 0;
    VerifiedResponse verified;
    // hello.ack is not held to the previous response sequence either. Its
    // freshness comes from echoing the nonce of the hello just sent, and it
    // starts the sequence baseline of the session it opens - which is what
    // lets a device recover from a Bridge that restarted with a lower count.
    const EnvelopeStatus status = verifyResponseEnvelope(
        config, session, SessionBinding::Unbound, std::string(), bytes, length, expectedRequestId,
        "hello.ack", expectedLeaseEpoch, 0, verified);
    if (status != EnvelopeStatus::Ok) {
        return status;
    }
    JsonDocument payload;
    if (deserializeJson(payload, verified.canonical_payload) != DeserializationError::Ok ||
        payload.overflowed() || !payload.is<JsonObjectConst>() ||
        !payload["watchNonce"].is<const char*>() || !payload["sessionNonce"].is<const char*>() ||
        !payload["bridgeTime"].is<uint32_t>()) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    // The echo is what makes this answer fresh: it was signed after, and for,
    // the hello that carried a nonce nobody could have predicted.
    if (expectedWatchNonce.empty() || expectedWatchNonce != payload["watchNonce"].as<const char*>() ||
        !validSessionNonce(payload["sessionNonce"].as<const char*>())) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    sessionNonce = payload["sessionNonce"].as<const char*>();
    bridgeTime = payload["bridgeTime"].as<uint32_t>();
    highestResponseSequence = verified.sequence;
    return EnvelopeStatus::Ok;
}

EnvelopeStatus createSnapshotRequestEnvelope(const BridgeDeviceConfig& config,
                                             const EnvelopeSession& session,
                                             uint32_t sequence,
                                             uint32_t leaseEpoch,
                                             const std::string& timestamp,
                                             const std::string& knownRevision,
                                             std::string& requestId,
                                             std::string& output,
                                             bool declareDoorbell)
{
    if (validateBridgeDeviceConfig(config) != BridgeConfigStatus::Ready || sequence == 0 ||
        leaseEpoch == 0 || timestamp.empty() || timestamp.size() > 40 ||
        (!knownRevision.empty() && !validSnapshotRevision(knownRevision.c_str()))) {
        return EnvelopeStatus::InvalidArgument;
    }
    requestId = "snapshot-" + std::to_string(leaseEpoch) + "-" + std::to_string(sequence);
    JsonDocument payload;
    payload.to<JsonObject>();
    if (!knownRevision.empty()) payload["knownRevision"] = knownRevision;
    if (declareDoorbell) payload["capabilities"].to<JsonArray>().add("doorbell");
    return encodeEnvelope(config, session, SessionBinding::Bound, "snapshot.request", requestId, sequence,
                          leaseEpoch, timestamp, payload.as<JsonVariantConst>(), output);
}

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
                                              WatchBridgeState& output)
{
    metadata = {};
    VerifiedResponse verified;
    const EnvelopeStatus status = verifyResponseEnvelope(
        config, session, SessionBinding::Bound, sentRequest, bytes, length, expectedRequestId, "snapshot",
        expectedLeaseEpoch, highestResponseSequence, verified);
    if (status != EnvelopeStatus::Ok) {
        return status;
    }
    JsonDocument payloadDocument;
    if (deserializeJson(payloadDocument, verified.canonical_payload) ||
        payloadDocument.overflowed() || !payloadDocument.is<JsonObjectConst>()) {
        return EnvelopeStatus::InvalidSnapshot;
    }
    const JsonObjectConst payload = payloadDocument.as<JsonObjectConst>();
    if (!payload["status"].isNull()) {
        const char* responseStatus = nullptr;
        const char* revision = nullptr;
        if (!safeText(payload["status"], 16, &responseStatus) ||
            std::strcmp(responseStatus, "unchanged") != 0 ||
            !safeText(payload["revision"], 43, &revision) ||
            !validSnapshotRevision(revision) || expectedKnownRevision.empty() ||
            expectedKnownRevision != revision ||
            !payload["controllerLeaseEpoch"].is<uint32_t>() ||
            payload["controllerLeaseEpoch"].as<uint32_t>() != expectedControllerLeaseEpoch) {
            return EnvelopeStatus::InvalidSnapshot;
        }
        uint32_t nextPollMs = 0;
        if (!payload["nextPollMs"].isNull()) {
            if (!payload["nextPollMs"].is<uint32_t>()) return EnvelopeStatus::InvalidSnapshot;
            nextPollMs = payload["nextPollMs"].as<uint32_t>();
            if (nextPollMs < 2000 || nextPollMs > 60000) return EnvelopeStatus::InvalidSnapshot;
        }
        metadata.disposition = SnapshotResponseDisposition::Unchanged;
        metadata.revision = revision;
        metadata.next_poll_ms = nextPollMs;
        highestResponseSequence = verified.sequence;
        return EnvelopeStatus::Ok;
    }
    if (decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(verified.canonical_payload.data()),
                                verified.canonical_payload.size(), output) != SnapshotDecodeError::None) {
        return EnvelopeStatus::InvalidSnapshot;
    }
    if (!payload["revision"].isNull()) {
        const char* revision = nullptr;
        if (!safeText(payload["revision"], 43, &revision) || !validSnapshotRevision(revision)) {
            return EnvelopeStatus::InvalidSnapshot;
        }
        metadata.revision = revision;
    }
    highestResponseSequence = verified.sequence;
    return EnvelopeStatus::Ok;
}

EnvelopeStatus createCommandRequestEnvelope(const BridgeDeviceConfig& config,
                                            const EnvelopeSession& session,
                                            const DeviceCommand& command,
                                            uint32_t sequence,
                                            uint32_t leaseEpoch,
                                            const std::string& timestamp,
                                            std::string& requestId,
                                            std::string& output)
{
    const auto validText = [](const std::string& value, std::size_t maxLength) {
        return !value.empty() && value.size() <= maxLength &&
               value.find_first_of("\r\n") == std::string::npos && value.find('\0') == std::string::npos;
    };
    if (validateBridgeDeviceConfig(config) != BridgeConfigStatus::Ready || sequence == 0 ||
        leaseEpoch == 0 || command.controller_lease_epoch == 0 ||
        !validText(timestamp, 40) || !validText(command.host_id, 96) ||
        !validText(command.session_id, 256)) {
        return EnvelopeStatus::InvalidArgument;
    }
    const char* provider = providerIdName(command.provider);
    if (provider == nullptr) return EnvelopeStatus::InvalidArgument;

    requestId = "command-" + std::to_string(leaseEpoch) + "-" + std::to_string(sequence);
    JsonDocument payload;
    if (!buildDeviceCommandPayload(command, requestId, timestamp, payload)) {
        return EnvelopeStatus::InvalidArgument;
    }
    return encodeEnvelope(config, session, SessionBinding::Bound, "command", requestId, sequence,
                          leaseEpoch, timestamp, payload.as<JsonVariantConst>(), output);
}

EnvelopeStatus decodeCommandAckResponseEnvelope(const BridgeDeviceConfig& config,
                                                const EnvelopeSession& session,
                                                const std::string& sentRequest,
                                                const uint8_t* bytes,
                                                std::size_t length,
                                                const std::string& expectedRequestId,
                                                uint32_t expectedLeaseEpoch,
                                                uint32_t& highestResponseSequence,
                                                bool& accepted,
                                                bool* appOnly)
{
    if (appOnly) *appOnly = false;
    VerifiedResponse verified;
    const EnvelopeStatus status = verifyResponseEnvelope(
        config, session, SessionBinding::Bound, sentRequest, bytes, length, expectedRequestId,
        "command.ack", expectedLeaseEpoch, highestResponseSequence, verified);
    if (status != EnvelopeStatus::Ok) {
        return status;
    }
    JsonDocument payload;
    if (deserializeJson(payload, verified.canonical_payload) != DeserializationError::Ok ||
        payload.overflowed() ||
        !payload.is<JsonObjectConst>() || !payload["status"].is<const char*>()) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    const char* ackStatus = payload["status"].as<const char*>();
    if (std::strcmp(ackStatus, "accepted") == 0) {
        accepted = true;
        if (appOnly && payload["outcome"].is<const char*>()) {
            *appOnly = std::strcmp(payload["outcome"].as<const char*>(), "app_focused") == 0;
        }
    } else if (std::strcmp(ackStatus, "rejected") == 0) {
        accepted = false;
    } else {
        return EnvelopeStatus::InvalidEnvelope;
    }
    highestResponseSequence = verified.sequence;
    return EnvelopeStatus::Ok;
}

EnvelopeStatus createVoiceRequestEnvelope(const BridgeDeviceConfig& config,
                                          const EnvelopeSession& session,
                                          const VoiceRequest& request,
                                          uint32_t sequence,
                                          uint32_t transportLeaseEpoch,
                                          const std::string& timestamp,
                                          std::string& requestId,
                                          std::string& output)
{
    const auto validText = [](const std::string& value, std::size_t maxLength) {
        return !value.empty() && value.size() <= maxLength &&
               value.find_first_of("\r\n") == std::string::npos &&
               value.find('\0') == std::string::npos;
    };
    if (validateBridgeDeviceConfig(config) != BridgeConfigStatus::Ready || sequence == 0 ||
        transportLeaseEpoch == 0 || !validText(timestamp, 40) ||
        !validText(request.voice_session_id, 64)) {
        return EnvelopeStatus::InvalidArgument;
    }
    if (request.type == VoiceMessageType::Start && !request.active_window &&
        providerIdName(request.provider) == nullptr) {
        return EnvelopeStatus::InvalidArgument;
    }
    requestId = "voice-" + std::to_string(transportLeaseEpoch) + "-" + std::to_string(sequence);
    JsonDocument payload;
    const char* messageType = nullptr;
    switch (request.type) {
        case VoiceMessageType::Start: {
            messageType = "voice.start";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            // Opus carries ~8x more audio per byte; the desktop needs the frame
            // duration and encoder pre-skip to build the Ogg container.
            payload["format"] = request.opus ? "opus" : "pcm_s16le";
            payload["sampleRate"] = 16000;
            payload["channels"] = 1;
            if (request.opus) {
                payload["frameDurationMs"] = request.opus_frame_ms;
                payload["preSkip"] = request.opus_pre_skip;
            }
            // Naming the destination here is what lets the desktop bring the
            // conversation forward while the wearer is still speaking. Start
            // carried no target at all, so the switch could only happen once
            // the text already existed - the wearer waited for it twice.
            //
            // An incomplete target omits the block rather than failing the
            // Start: dictation with no resolved destination is still valid and
            // is delivered to whatever window has focus.
            if (request.controller_lease_epoch != 0 && validText(request.host_id, 96) &&
                validText(request.session_id, 256)) {
                const char* provider = request.active_window ? "window" : providerIdName(request.provider);
                if (provider == nullptr) return EnvelopeStatus::InvalidArgument;
                JsonObject target = payload["target"].to<JsonObject>();
                target["hostId"] = request.host_id;
                target["provider"] = provider;
                target["sessionId"] = request.session_id;
                target["leaseEpoch"] = request.controller_lease_epoch;
                // Only on Start. Submit addresses a window and has no use for
                // it, and an unselected provider sends none at all.
                if (validText(request.conversation_id, 256)) {
                    target["conversationId"] = request.conversation_id;
                }
            }
            break;
        }
        case VoiceMessageType::Chunk:
            // base64 of one 8 KiB transfer window, whether it holds PCM or
            // length-prefixed Opus packets.
            if (request.pcm_base64.empty() || request.pcm_base64.size() > 10924) {
                return EnvelopeStatus::InvalidArgument;
            }
            messageType = "voice.chunk";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            payload["sequence"] = request.chunk_sequence;
            payload["pcmBase64"] = request.pcm_base64;
            break;
        case VoiceMessageType::Finish:
            if (!voiceEncodedPayloadHasMinimum(request.total_bytes) ||
                request.total_chunks == 0 || request.total_chunks > kMaxVoiceChunks ||
                request.audio_sha256.size() != 64) return EnvelopeStatus::InvalidArgument;
            messageType = "voice.finish";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            payload["totalChunks"] = request.total_chunks;
            payload["totalBytes"] = request.total_bytes;
            payload["audioSha256"] = request.audio_sha256;
            break;
        case VoiceMessageType::Status:
            messageType = "voice.status";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            break;
        case VoiceMessageType::Cancel:
            if (request.cancel_reason != "user" && request.cancel_reason != "disconnect" &&
                request.cancel_reason != "timeout" && request.cancel_reason != "capture_error") {
                return EnvelopeStatus::InvalidArgument;
            }
            messageType = "voice.cancel";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            payload["reason"] = request.cancel_reason;
            // Additive diagnostic: the desktop cannot otherwise tell why a
            // device stopped uploading, and a stalled capture looks identical
            // to a healthy one from there. Older Bridges ignore unknown keys.
            payload["deviceCaptureStatus"] = request.device_capture_status;
            payload["deviceCapturedBytes"] = request.device_captured_bytes;
            break;
        case VoiceMessageType::Submit: {
            if (request.controller_lease_epoch == 0 || !validText(request.host_id, 96) ||
                !validText(request.session_id, 256)) return EnvelopeStatus::InvalidArgument;
            const char* provider = request.active_window ? "window" : providerIdName(request.provider);
            if (provider == nullptr) return EnvelopeStatus::InvalidArgument;
            messageType = "voice.submit";
            payload["type"] = messageType;
            payload["voiceSessionId"] = request.voice_session_id;
            JsonObject target = payload["target"].to<JsonObject>();
            target["hostId"] = request.host_id;
            target["provider"] = provider;
            target["sessionId"] = request.session_id;
            target["leaseEpoch"] = request.controller_lease_epoch;
            break;
        }
    }
    return encodeEnvelope(config, session, SessionBinding::Bound, messageType, requestId, sequence,
                          transportLeaseEpoch, timestamp, payload.as<JsonVariantConst>(), output);
}

EnvelopeStatus decodeVoiceAckResponseEnvelope(const BridgeDeviceConfig& config,
                                              const EnvelopeSession& session,
                                              const std::string& sentRequest,
                                              const uint8_t* bytes,
                                              std::size_t length,
                                              const std::string& expectedRequestId,
                                              uint32_t expectedTransportLeaseEpoch,
                                              uint32_t& highestResponseSequence,
                                              VoiceAck& output)
{
    VerifiedResponse verified;
    const EnvelopeStatus status = verifyResponseEnvelope(
        config, session, SessionBinding::Bound, sentRequest, bytes, length, expectedRequestId, "voice.ack",
        expectedTransportLeaseEpoch, highestResponseSequence, verified);
    if (status != EnvelopeStatus::Ok) return status;
    JsonDocument payload;
    if (deserializeJson(payload, verified.canonical_payload) != DeserializationError::Ok ||
        payload.overflowed() ||
        !payload.is<JsonObjectConst>() || !payload["status"].is<const char*>()) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    const char* ackStatus = payload["status"].as<const char*>();
    if (std::strcmp(ackStatus, "rejected") == 0) {
        output = {};
        // Previously the whole rejection was discarded, so a denied Accessibility
        // grant, a focus change and a dead microphone all reached the screen as
        // one blank failure. The code is bounded and additive: an older Bridge
        // simply sends none.
        if (payload["errorCode"].is<const char*>()) {
            const char* code = payload["errorCode"].as<const char*>();
            const std::size_t codeLength = code ? std::strlen(code) : 0;
            bool bounded = codeLength > 0 && codeLength <= 32;
            for (std::size_t i = 0; bounded && i < codeLength; ++i) {
                const char c = code[i];
                bounded = (c >= 'a' && c <= 'z') || c == '_';
            }
            if (bounded) output.error_code.assign(code, codeLength);
        }
        highestResponseSequence = verified.sequence;
        return EnvelopeStatus::Ok;
    }
    if (std::strcmp(ackStatus, "recording") != 0 && std::strcmp(ackStatus, "processing") != 0 &&
        std::strcmp(ackStatus, "completed") != 0 &&
        std::strcmp(ackStatus, "cancelled") != 0 && std::strcmp(ackStatus, "submitted") != 0) {
        return EnvelopeStatus::InvalidEnvelope;
    }
    if (!payload["nextSequence"].is<uint32_t>() || !payload["acceptedBytes"].is<uint32_t>() ||
        !payload["creditBytes"].is<uint32_t>()) return EnvelopeStatus::InvalidEnvelope;
    VoiceAck next;
    next.accepted = true;
    next.processing = std::strcmp(ackStatus, "processing") == 0;
    next.completed = std::strcmp(ackStatus, "completed") == 0;
    next.submitted = std::strcmp(ackStatus, "submitted") == 0;
    next.next_sequence = payload["nextSequence"].as<uint32_t>();
    next.accepted_bytes = payload["acceptedBytes"].as<uint32_t>();
    next.credit_bytes = payload["creditBytes"].as<uint32_t>();
    if (next.credit_bytes == 0 || next.credit_bytes > 16384 ||
        next.next_sequence > kMaxVoiceChunks + 1U) return EnvelopeStatus::InvalidEnvelope;
    // Progress text, present only while recording. Bounded to what one screen
    // holds: the Bridge already trims to the same limit, and a device that
    // trusted the wire here would render an unbounded string.
    if (payload["partialText"].is<const char*>()) {
        const char* partial = payload["partialText"].as<const char*>();
        const std::size_t partialLength = partial ? std::strlen(partial) : 0;
        if (partialLength == 0 || partialLength > 240 || std::strpbrk(partial, "\r\n") != nullptr) {
            return EnvelopeStatus::InvalidEnvelope;
        }
        next.partial_text.assign(partial, partialLength);
    }
    if (next.completed) {
        if (!payload["review"].is<JsonObjectConst>() ||
            !payload["review"]["rawText"].is<const char*>() ||
            !payload["review"]["refinedText"].is<const char*>()) return EnvelopeStatus::InvalidEnvelope;
        next.raw_text = payload["review"]["rawText"].as<const char*>();
        next.refined_text = payload["review"]["refinedText"].as<const char*>();
        if (next.raw_text.empty() || next.raw_text.size() > 4000 ||
            next.refined_text.empty() || next.refined_text.size() > 4000) return EnvelopeStatus::InvalidEnvelope;
    }
    output = std::move(next);
    highestResponseSequence = verified.sequence;
    return EnvelopeStatus::Ok;
}

}  // namespace vibecoding
