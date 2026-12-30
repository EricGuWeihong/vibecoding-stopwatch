/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_pairing.h"

#include "watch_bridge_config.h"
#include "watch_bridge_kdf.h"
#include "watch_bridge_receiver.h"

#include <ArduinoJson.h>
#include <algorithm>
#include <array>
#include <cstring>
#include <memory>
#include <vector>
#include <driver/usb_serial_jtag.h>
#include <esp_log.h>
#include <esp_mac.h>
#include <esp_random.h>
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <protocomm.h>
#include <protocomm_security2.h>
#include <esp_srp.h>
#include <ssid_manager.h>
#include <mbedtls/base64.h>
#include <mbedtls/gcm.h>

// A custom transport is an ESP-IDF-supported Protocomm extension point, but the
// callback members are private in v5.5.4. CMake pins this include to the locked
// IDF version and the firmware build is the compatibility gate.
#include "protocomm_priv.h"

namespace vibecoding {
namespace {

constexpr const char* kTag = "VibePair";
constexpr const char* kVersionEndpoint = "proto-ver";
constexpr const char* kSessionEndpoint = "prov-session";
constexpr const char* kConfigEndpoint = "vibe-config";
constexpr const char* kMaintenanceInfoEndpoint = "maint-info";
constexpr const char* kMaintenanceWifiEndpoint = "maint-wifi";
// /2: the payload is sealed under HKDF(authKey, "vibecoding/v2/maintenance-aead")
// rather than under the pairing key itself. The wire layout is unchanged.
constexpr const char* kMaintenanceProtocol = "vibecoding-maintenance/2";
constexpr uint32_t kPairingWindowSeconds = 180;
// The one-time code has six digits, and every client proof (Security2 command1)
// tests exactly one guess. ESP-IDF v5.5.4 puts no limit on them: a wrong proof
// returns an error and leaves the session waiting for command1, so the host can
// submit the next proof straight away, for the whole window - bounded only by
// how fast it can compute. Three failed proofs close the window; a new code
// needs a new window, which only the wearer can open. Odds of guessing: 3 in
// 1,000,000 per window.
constexpr uint32_t kMaxFailedPairingProofs = 3;
// A failed proof is the only way to learn anything, but the count must not be
// avoidable by never finishing a handshake. A correct pairing needs exactly two
// session requests (command0, command1), so this many means the host is not
// following the protocol, whatever it is sending.
constexpr uint32_t kMaxPairingSessionRequests = 4 * kMaxFailedPairingProofs;
constexpr std::size_t kMaxEndpointBytes = 48;
constexpr std::size_t kMaxPayloadBytes = 8192;
constexpr std::size_t kHeaderBytes = 28;
constexpr std::size_t kCrcBytes = 4;
constexpr std::array<uint8_t, 4> kMagic = {'V', 'C', 'P', '1'};

uint16_t readU16(const uint8_t* bytes)
{
    return static_cast<uint16_t>((static_cast<uint16_t>(bytes[0]) << 8) | bytes[1]);
}

uint32_t readU32(const uint8_t* bytes)
{
    return (static_cast<uint32_t>(bytes[0]) << 24) |
           (static_cast<uint32_t>(bytes[1]) << 16) |
           (static_cast<uint32_t>(bytes[2]) << 8) |
           static_cast<uint32_t>(bytes[3]);
}

void writeU16(uint8_t* bytes, uint16_t value)
{
    bytes[0] = static_cast<uint8_t>(value >> 8);
    bytes[1] = static_cast<uint8_t>(value);
}

void writeU32(uint8_t* bytes, uint32_t value)
{
    bytes[0] = static_cast<uint8_t>(value >> 24);
    bytes[1] = static_cast<uint8_t>(value >> 16);
    bytes[2] = static_cast<uint8_t>(value >> 8);
    bytes[3] = static_cast<uint8_t>(value);
}

uint32_t crc32(const uint8_t* bytes, std::size_t length)
{
    uint32_t crc = 0xFFFFFFFF;
    for (std::size_t index = 0; index < length; ++index) {
        crc ^= bytes[index];
        for (int bit = 0; bit < 8; ++bit) {
            crc = (crc >> 1) ^ ((crc & 1U) ? 0xEDB88320U : 0U);
        }
    }
    return crc ^ 0xFFFFFFFF;
}

bool validEndpoint(const std::string& endpoint)
{
    if (endpoint != kVersionEndpoint && endpoint != kSessionEndpoint && endpoint != kConfigEndpoint &&
        endpoint != kMaintenanceInfoEndpoint && endpoint != kMaintenanceWifiEndpoint) {
        return false;
    }
    return true;
}

std::string base64Url(const uint8_t* bytes, std::size_t length)
{
    std::array<unsigned char, 64> encoded = {};
    std::size_t encodedLength = 0;
    if (mbedtls_base64_encode(encoded.data(), encoded.size(), &encodedLength, bytes, length) != 0) {
        return {};
    }
    std::string result(reinterpret_cast<const char*>(encoded.data()), encodedLength);
    std::replace(result.begin(), result.end(), '+', '-');
    std::replace(result.begin(), result.end(), '/', '_');
    while (!result.empty() && result.back() == '=') result.pop_back();
    return result;
}

bool decodeHexKey(const char* hex, std::array<uint8_t, 32>& output)
{
    if (!hex || std::strlen(hex) != output.size() * 2) {
        return false;
    }
    for (std::size_t index = 0; index < output.size(); ++index) {
        const char pair[3] = {hex[index * 2], hex[index * 2 + 1], '\0'};
        char* end = nullptr;
        const unsigned long value = std::strtoul(pair, &end, 16);
        if (!end || *end != '\0' || value > 0xFF) {
            return false;
        }
        output[index] = static_cast<uint8_t>(value);
    }
    return true;
}

bool validWifiCredential(const char* ssid, const char* password)
{
    if (!ssid || !password) {
        return ssid == nullptr && password == nullptr;
    }
    const std::size_t ssidLength = std::strlen(ssid);
    const std::size_t passwordLength = std::strlen(password);
    if (ssidLength == 0 || ssidLength > 32 ||
        (passwordLength != 0 && (passwordLength < 8 || passwordLength > 63))) {
        return false;
    }
    const auto safe = [](const char* value) {
        for (const unsigned char* byte = reinterpret_cast<const unsigned char*>(value); *byte; ++byte) {
            if (*byte < 0x20 || *byte == 0x7F) return false;
        }
        return true;
    };
    return safe(ssid) && safe(password);
}

bool writeAll(const uint8_t* bytes, std::size_t length)
{
    std::size_t offset = 0;
    while (offset < length) {
        const int written = usb_serial_jtag_write_bytes(
            reinterpret_cast<const char*>(bytes + offset), length - offset, pdMS_TO_TICKS(250));
        if (written <= 0) {
            return false;
        }
        offset += static_cast<std::size_t>(written);
    }
    return true;
}

bool sendFrame(uint32_t sessionId, uint32_t requestId, int32_t status,
               const std::string& endpoint, const uint8_t* payload, std::size_t payloadLength)
{
    const std::size_t totalLength = kHeaderBytes + endpoint.size() + payloadLength + kCrcBytes;
    std::vector<uint8_t> frame(totalLength, 0);
    std::copy(kMagic.begin(), kMagic.end(), frame.begin());
    frame[4] = 1;
    frame[5] = 2;
    writeU16(frame.data() + 6, static_cast<uint16_t>(endpoint.size()));
    writeU32(frame.data() + 8, sessionId);
    writeU32(frame.data() + 12, requestId);
    writeU32(frame.data() + 16, static_cast<uint32_t>(payloadLength));
    writeU32(frame.data() + 20, static_cast<uint32_t>(status));
    std::memcpy(frame.data() + kHeaderBytes, endpoint.data(), endpoint.size());
    if (payloadLength > 0) {
        std::memcpy(frame.data() + kHeaderBytes + endpoint.size(), payload, payloadLength);
    }
    writeU32(frame.data() + totalLength - kCrcBytes,
             crc32(frame.data() + 4, totalLength - 4 - kCrcBytes));
    return writeAll(frame.data(), frame.size());
}

uint32_t unbiasedCode()
{
    constexpr uint32_t range = 1000000;
    constexpr uint32_t limit = UINT32_MAX - (UINT32_MAX % range);
    uint32_t value = 0;
    do {
        value = esp_random();
    } while (value >= limit);
    return value % range;
}

}  // namespace

WatchBridgePairingService& GetWatchBridgePairingService()
{
    static WatchBridgePairingService service;
    return service;
}

const char* pairingStateText(PairingState state)
{
    switch (state) {
        case PairingState::Starting: return "STARTING";
        case PairingState::WaitingForHost: return "WAITING FOR USB";
        case PairingState::Secured: return "SECURE SESSION";
        case PairingState::Saving: return "SAVING CONFIG";
        case PairingState::Complete: return "PAIRED";
        case PairingState::TimedOut: return "TIMED OUT";
        case PairingState::Cancelled: return "CANCELLED";
        case PairingState::Failed: return "PAIRING FAILED";
        case PairingState::Idle:
        default: return "IDLE";
    }
}

bool WatchBridgePairingService::start()
{
    if (active()) {
        return false;
    }
    _cancel_requested.store(false);
    _maintenance = false;
    setState(PairingState::Starting, "Generating one-time code");
    if (!generateCredentials()) {
        setState(PairingState::Failed, "Credential generation failed");
        return false;
    }
    _deadline_us = esp_timer_get_time() + static_cast<uint64_t>(kPairingWindowSeconds) * 1000000ULL;
    if (xTaskCreate(taskEntry, "vibe_pair", 12288, this, 4, nullptr) != pdPASS) {
        setState(PairingState::Failed, "Pairing task unavailable");
        return false;
    }
    return true;
}

bool WatchBridgePairingService::startWifiMaintenance()
{
    if (active()) return false;
    BridgeDeviceConfig config;
    if (loadBridgeDeviceConfig(config) != BridgeConfigStatus::Ready) {
        setState(PairingState::Failed, "Pair a computer first");
        return false;
    }
    _cancel_requested.store(false);
    _maintenance = true;
    esp_fill_random(_maintenance_challenge.data(), _maintenance_challenge.size());
    setState(PairingState::Starting, "Opening trusted USB update");
    _deadline_us = esp_timer_get_time() + static_cast<uint64_t>(kPairingWindowSeconds) * 1000000ULL;
    if (xTaskCreate(taskEntry, "vibe_wifi", 12288, this, 4, nullptr) != pdPASS) {
        setState(PairingState::Failed, "Maintenance task unavailable");
        return false;
    }
    return true;
}

void WatchBridgePairingService::cancel()
{
    if (active()) {
        _cancel_requested.store(true);
    }
}

PairingStatus WatchBridgePairingService::status() const
{
    PairingStatus result;
    result.state = _state.load();
    std::lock_guard<std::mutex> lock(_mutex);
    result.username = _username;
    result.short_code = _short_code;
    result.detail = _detail;
    result.maintenance = _maintenance;
    const uint64_t now = esp_timer_get_time();
    if (_deadline_us > now && active()) {
        result.seconds_remaining = static_cast<uint32_t>((_deadline_us - now + 999999) / 1000000);
    }
    return result;
}

bool WatchBridgePairingService::active() const
{
    const PairingState state = _state.load();
    return state == PairingState::Starting || state == PairingState::WaitingForHost ||
           state == PairingState::Secured || state == PairingState::Saving;
}

void WatchBridgePairingService::taskEntry(void* context)
{
    static_cast<WatchBridgePairingService*>(context)->run();
}

int WatchBridgePairingService::addEndpoint(const char*, protocomm_req_handler_t, void*)
{
    return ESP_OK;
}

int WatchBridgePairingService::removeEndpoint(const char*)
{
    return ESP_OK;
}

bool WatchBridgePairingService::generateCredentials()
{
    std::array<uint8_t, 3> randomSuffix = {};
    esp_fill_random(randomSuffix.data(), randomSuffix.size());
    char username[20] = {};
    char shortCode[7] = {};
    std::snprintf(username, sizeof(username), "vibe-%02x%02x%02x",
                  randomSuffix[0], randomSuffix[1], randomSuffix[2]);
    std::snprintf(shortCode, sizeof(shortCode), "%06u", static_cast<unsigned>(unbiasedCode()));
    std::lock_guard<std::mutex> lock(_mutex);
    _username = username;
    _short_code = shortCode;
    return true;
}

void WatchBridgePairingService::setState(PairingState state, const char* detail)
{
    {
        std::lock_guard<std::mutex> lock(_mutex);
        _detail = detail ? detail : "";
    }
    _state.store(state);
}

int WatchBridgePairingService::configEndpoint(uint32_t, const uint8_t* input, ssize_t inputLength,
                                               uint8_t** output, ssize_t* outputLength, void* context)
{
    auto* service = static_cast<WatchBridgePairingService*>(context);
    if (!service || !input || inputLength <= 0 || inputLength > static_cast<ssize_t>(kMaxPayloadBytes) ||
        !output || !outputLength) {
        return ESP_ERR_INVALID_ARG;
    }
    service->setState(PairingState::Saving, "Validating encrypted config");
    JsonDocument document;
    const DeserializationError parseError = deserializeJson(document, input, static_cast<std::size_t>(inputLength));
    if (parseError || !document.is<JsonObject>() || (document.size() != 9 && document.size() != 11)) {
        service->setState(PairingState::Failed, "Invalid config payload");
        return ESP_ERR_INVALID_ARG;
    }
    const char* protocol = document["protocol"];
    const char* bridgeUrl = document["bridgeUrl"];
    const char* deviceId = document["deviceId"];
    const char* sessionId = document["sessionId"];
    const char* caPem = document["caPem"];
    const char* authKey = document["authKey"];
    const char* hostId = document["hostId"];
    const char* hostDisplayName = document["hostDisplayName"];
    const char* wifiSsid = document["wifiSsid"].is<const char*>() ? document["wifiSsid"].as<const char*>() : nullptr;
    const char* wifiPassword = document["wifiPassword"].is<const char*>() ? document["wifiPassword"].as<const char*>() : nullptr;
    const uint32_t pollIntervalMs = document["pollIntervalMs"] | 0U;
    if (!protocol || std::strcmp(protocol, "vibecoding-pairing/2") != 0 || !bridgeUrl || !deviceId ||
        !sessionId || !caPem || !authKey || !hostId || !hostDisplayName ||
        !document["pollIntervalMs"].is<uint32_t>() ||
        !validWifiCredential(wifiSsid, wifiPassword)) {
        service->setState(PairingState::Failed, "Config fields rejected");
        return ESP_ERR_INVALID_ARG;
    }
    BridgeDeviceConfig config;
    config.enabled = true;
    config.bridge_url = bridgeUrl;
    config.device_id = deviceId;
    config.session_id = sessionId;
    config.ca_pem = caPem;
    config.poll_interval_ms = pollIntervalMs;
    if (!decodeHexKey(authKey, config.auth_key) ||
        validateBridgeDeviceConfig(config) != BridgeConfigStatus::Ready) {
        service->setState(PairingState::Failed, "Config validation failed");
        return ESP_ERR_INVALID_ARG;
    }
    BridgeHostProfile profile;
    profile.host_id = hostId;
    profile.display_name = hostDisplayName;
    profile.config = std::move(config);
    const esp_err_t saveResult = upsertBridgeHostProfile(profile, true);
    if (saveResult != ESP_OK) {
        service->setState(PairingState::Failed, "NVS commit failed");
        return saveResult;
    }
    if (wifiSsid && wifiPassword) {
        SsidManager::GetInstance().AddSsid(wifiSsid, wifiPassword);
    }
    constexpr char response[] = "{\"ok\":true}";
    *outputLength = sizeof(response) - 1;
    *output = static_cast<uint8_t*>(std::malloc(*outputLength));
    if (!*output) {
        service->setState(PairingState::Failed, "Response allocation failed");
        return ESP_ERR_NO_MEM;
    }
    std::memcpy(*output, response, *outputLength);
    service->setState(PairingState::Complete, "Bridge config saved");
    return ESP_OK;
}

int WatchBridgePairingService::maintenanceWifiEndpoint(
    uint32_t, const uint8_t* input, ssize_t inputLength, uint8_t** output,
    ssize_t* outputLength, void* context)
{
    auto* service = static_cast<WatchBridgePairingService*>(context);
    constexpr std::size_t nonceBytes = 12;
    constexpr std::size_t tagBytes = 16;
    if (!service || !service->_maintenance || !input || inputLength <= 1 + nonceBytes + tagBytes ||
        inputLength > static_cast<ssize_t>(kMaxPayloadBytes) || input[0] != 1 || !output || !outputLength) {
        return ESP_ERR_INVALID_ARG;
    }
    BridgeHostProfiles profiles;
    if (loadBridgeHostProfiles(profiles) != BridgeConfigStatus::Ready ||
        profiles.active_index >= profiles.count) {
        service->setState(PairingState::Failed, "Paired profile unavailable");
        return ESP_ERR_INVALID_STATE;
    }
    BridgeHostProfile profile = profiles.profiles[profiles.active_index];
    const std::string challenge = base64Url(service->_maintenance_challenge.data(),
                                            service->_maintenance_challenge.size());
    const std::string aad = std::string(kMaintenanceProtocol) + "\n" +
                            profile.config.device_id + "\n" + profile.config.session_id + "\n" + challenge;
    const std::size_t cipherLength = static_cast<std::size_t>(inputLength) - 1 - nonceBytes - tagBytes;
    const uint8_t* nonce = input + 1;
    const uint8_t* cipher = nonce + nonceBytes;
    const uint8_t* tag = cipher + cipherLength;
    std::vector<uint8_t> plain(cipherLength + 1, 0);
    const auto wipePlain = [&plain]() { std::fill(plain.begin(), plain.end(), 0); };
    WatchKey maintenanceKey = {};
    mbedtls_gcm_context gcm;
    mbedtls_gcm_init(&gcm);
    int result = deriveWatchKey(profile.config.auth_key, kKeyLabelMaintenanceAead, maintenanceKey) ? 0 : -1;
    if (result == 0) {
        result = mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, maintenanceKey.data(), 256);
    }
    if (result == 0) {
        result = mbedtls_gcm_auth_decrypt(&gcm, cipherLength, nonce, nonceBytes,
                                          reinterpret_cast<const uint8_t*>(aad.data()), aad.size(),
                                          tag, tagBytes, cipher, plain.data());
    }
    mbedtls_gcm_free(&gcm);
    maintenanceKey.fill(0);
    if (result != 0) {
        wipePlain();
        service->setState(PairingState::Failed, "Trusted update authentication failed");
        return ESP_ERR_INVALID_CRC;
    }
    JsonDocument document;
    const DeserializationError parseError = deserializeJson(document, plain.data(), cipherLength);
    if (parseError || !document.is<JsonObject>() || document.size() != 3) {
        wipePlain();
        service->setState(PairingState::Failed, "Invalid Wi-Fi update");
        return ESP_ERR_INVALID_ARG;
    }
    const char* bridgeUrl = document["bridgeUrl"];
    const char* wifiSsid = document["wifiSsid"];
    const char* wifiPassword = document["wifiPassword"];
    BridgeDeviceConfig candidate = profile.config;
    candidate.bridge_url = bridgeUrl ? bridgeUrl : "";
    if (!bridgeUrl || !validWifiCredential(wifiSsid, wifiPassword) || !wifiSsid || !wifiPassword ||
        validateBridgeDeviceConfig(candidate) != BridgeConfigStatus::Ready) {
        wipePlain();
        service->setState(PairingState::Failed, "Wi-Fi fields rejected");
        return ESP_ERR_INVALID_ARG;
    }
    const esp_err_t routeResult = updateActiveBridgeUrl(candidate.bridge_url);
    if (routeResult != ESP_OK) {
        ESP_LOGE(kTag, "maintenance route commit failed: %s", esp_err_to_name(routeResult));
        wipePlain();
        service->setState(PairingState::Failed, "Bridge route update failed");
        return routeResult;
    }
    SsidManager::GetInstance().AddSsid(wifiSsid, wifiPassword);
    constexpr char response[] = "{\"ok\":true}";
    *outputLength = sizeof(response) - 1;
    *output = static_cast<uint8_t*>(std::malloc(*outputLength));
    if (!*output) {
        wipePlain();
        return ESP_ERR_NO_MEM;
    }
    std::memcpy(*output, response, *outputLength);
    wipePlain();
    service->setState(PairingState::Complete, "Wi-Fi and Bridge address updated");
    return ESP_OK;
}

void WatchBridgePairingService::run()
{
    usb_serial_jtag_driver_config_t usbConfig = {};
    usbConfig.rx_buffer_size = 12288;
    usbConfig.tx_buffer_size = 12288;
    if (usb_serial_jtag_driver_install(&usbConfig) != ESP_OK) {
        setState(PairingState::Failed, "USB transport unavailable");
        vTaskDelete(nullptr);
        return;
    }

    std::string username;
    std::string shortCode;
    {
        std::lock_guard<std::mutex> lock(_mutex);
        username = _username;
        shortCode = _short_code;
    }
    char* salt = nullptr;
    char* verifier = nullptr;
    int verifierLength = 0;
    std::string maintenanceInfoJson;
    const esp_err_t credentialResult = _maintenance ? ESP_OK : esp_srp_gen_salt_verifier(
        username.data(), username.size(), shortCode.data(), shortCode.size(),
        &salt, 16, &verifier, &verifierLength);
    if (!_maintenance && (credentialResult != ESP_OK || !salt || !verifier || verifierLength <= 0)) {
        std::free(salt);
        std::free(verifier);
        usb_serial_jtag_driver_uninstall();
        setState(PairingState::Failed, "Security2 setup failed");
        vTaskDelete(nullptr);
        return;
    }

    protocomm_t* pc = protocomm_new();
    esp_err_t setupResult = pc ? ESP_OK : ESP_ERR_NO_MEM;
    if (pc) {
        pc->add_endpoint = addEndpoint;
        pc->remove_endpoint = removeEndpoint;
        if (_maintenance) {
            BridgeDeviceConfig config;
            setupResult = loadBridgeDeviceConfig(config) == BridgeConfigStatus::Ready ? ESP_OK
                                                                                       : ESP_ERR_INVALID_STATE;
            if (setupResult == ESP_OK) {
                JsonDocument info;
                info["protocol"] = kMaintenanceProtocol;
                info["deviceId"] = config.device_id;
                info["sessionId"] = config.session_id;
                info["challenge"] = base64Url(_maintenance_challenge.data(), _maintenance_challenge.size());
                info["expiresIn"] = kPairingWindowSeconds;
                serializeJson(info, maintenanceInfoJson);
                setupResult = protocomm_set_version(pc, kMaintenanceInfoEndpoint,
                                                    maintenanceInfoJson.c_str());
            }
            if (setupResult == ESP_OK) {
                setupResult = protocomm_add_endpoint(pc, kMaintenanceWifiEndpoint,
                                                     maintenanceWifiEndpoint, this);
            }
        } else {
            std::array<uint8_t, 6> mac = {};
            esp_read_mac(mac.data(), ESP_MAC_WIFI_STA);
            char protocolVersion[192] = {};
            std::snprintf(protocolVersion, sizeof(protocolVersion),
                          "{\"protocol\":\"vibecoding-pairing/2\",\"security\":2,\"securityPatch\":1,"
                          "\"hardwareId\":\"stopwatch-%02x%02x%02x%02x%02x%02x\"}",
                          mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
            protocomm_security2_params_t params = {
                .salt = salt,
                .salt_len = 16,
                .verifier = verifier,
                .verifier_len = static_cast<uint16_t>(verifierLength),
            };
            setupResult = protocomm_set_version(pc, kVersionEndpoint, protocolVersion);
            if (setupResult == ESP_OK) {
                setupResult = protocomm_set_security(pc, kSessionEndpoint, &protocomm_security2, &params);
            }
            if (setupResult == ESP_OK) {
                setupResult = protocomm_add_endpoint(pc, kConfigEndpoint, configEndpoint, this);
            }
        }
    }

    if (setupResult != ESP_OK) {
        if (pc) protocomm_delete(pc);
        std::fill(shortCode.begin(), shortCode.end(), '\0');
        std::free(salt);
        std::free(verifier);
        usb_serial_jtag_driver_uninstall();
        setState(PairingState::Failed, "Protocomm setup failed");
        vTaskDelete(nullptr);
        return;
    }

    setState(PairingState::WaitingForHost,
             _maintenance ? "Run the Wi-Fi update on this paired computer"
                          : "Open VibeCoding Bridge on desktop");
    std::vector<uint8_t> input;
    input.reserve(kHeaderBytes + kMaxEndpointBytes + kMaxPayloadBytes + kCrcBytes);
    uint32_t openSession = PROTOCOMM_NO_SESSION_ID;
    uint32_t failedProofs = 0;
    uint32_t sessionRequests = 0;
    std::array<uint8_t, 256> chunk = {};

    while (!_cancel_requested.load() && esp_timer_get_time() < static_cast<int64_t>(_deadline_us) &&
           _state.load() != PairingState::Complete && _state.load() != PairingState::Failed) {
        const int received = usb_serial_jtag_read_bytes(chunk.data(), chunk.size(), pdMS_TO_TICKS(50));
        if (received > 0) {
            input.insert(input.end(), chunk.begin(), chunk.begin() + received);
        }
        while (input.size() >= kMagic.size()) {
            const auto magic = std::search(input.begin(), input.end(), kMagic.begin(), kMagic.end());
            if (magic == input.end()) {
                if (input.size() > kMagic.size() - 1) {
                    input.erase(input.begin(), input.end() - (kMagic.size() - 1));
                }
                break;
            }
            if (magic != input.begin()) input.erase(input.begin(), magic);
            if (input.size() < kHeaderBytes) break;
            const uint16_t endpointLength = readU16(input.data() + 6);
            const uint32_t payloadLength = readU32(input.data() + 16);
            if (input[4] != 1 || input[5] != 1 || endpointLength == 0 ||
                endpointLength > kMaxEndpointBytes || payloadLength > kMaxPayloadBytes) {
                input.erase(input.begin());
                continue;
            }
            const std::size_t frameLength = kHeaderBytes + endpointLength + payloadLength + kCrcBytes;
            if (input.size() < frameLength) break;
            const uint32_t expectedCrc = readU32(input.data() + frameLength - kCrcBytes);
            const uint32_t actualCrc = crc32(input.data() + 4, frameLength - 4 - kCrcBytes);
            if (expectedCrc != actualCrc) {
                input.erase(input.begin());
                continue;
            }
            const uint32_t sessionId = readU32(input.data() + 8);
            const uint32_t requestId = readU32(input.data() + 12);
            const std::string endpoint(reinterpret_cast<const char*>(input.data() + kHeaderBytes), endpointLength);
            if (!validEndpoint(endpoint)) {
                sendFrame(sessionId, requestId, ESP_ERR_NOT_FOUND, endpoint, nullptr, 0);
                input.erase(input.begin(), input.begin() + frameLength);
                continue;
            }
            esp_err_t result = ESP_OK;
            if (_maintenance) {
                // Maintenance uses the already-paired device key at the
                // endpoint and has no Protocomm Security2 session state. A
                // readiness probe may close its USB transport before the real
                // update starts, so safely allow the next frame session to
                // replace it inside the same physical Watch-authorized window.
                if (openSession != PROTOCOMM_NO_SESSION_ID && openSession != sessionId) {
                    protocomm_close_session(pc, openSession);
                    openSession = PROTOCOMM_NO_SESSION_ID;
                }
                if (openSession == PROTOCOMM_NO_SESSION_ID) {
                    result = protocomm_open_session(pc, sessionId);
                    if (result == ESP_OK) openSession = sessionId;
                }
            } else if (openSession == PROTOCOMM_NO_SESSION_ID) {
                result = protocomm_open_session(pc, sessionId);
                if (result == ESP_OK) openSession = sessionId;
            } else if (openSession != sessionId) {
                result = ESP_ERR_INVALID_STATE;
            }
            uint8_t* response = nullptr;
            ssize_t responseLength = 0;
            if (result == ESP_OK) {
                result = protocomm_req_handle(
                    pc, endpoint.c_str(), sessionId, input.data() + kHeaderBytes + endpointLength,
                    payloadLength, &response, &responseLength);
            }
            sendFrame(sessionId, requestId, result, endpoint, response,
                      result == ESP_OK && responseLength > 0 ? static_cast<std::size_t>(responseLength) : 0);
            std::free(response);
            input.erase(input.begin(), input.begin() + frameLength);
            if (!_maintenance && endpoint == kSessionEndpoint) {
                // Every request to the session endpoint is counted, and every one
                // that fails counts as a failed attempt. A wrong client proof - a
                // wrong code - is such a failure (security2.c returns ESP_FAIL and
                // keeps the session in its command1 state, ready for another
                // proof). A request the state machine refuses fails as well, so
                // nothing the host sends here is free.
                ++sessionRequests;
                if (result != ESP_OK) ++failedProofs;
                if (failedProofs >= kMaxFailedPairingProofs || sessionRequests > kMaxPairingSessionRequests) {
                    ESP_LOGW(kTag, "pairing window closed after repeated failed attempts");
                    setState(PairingState::Failed, "Too many wrong codes. Start pairing again.");
                }
            }
        }
    }

    if (openSession != PROTOCOMM_NO_SESSION_ID) {
        protocomm_close_session(pc, openSession);
    }
    protocomm_delete(pc);
    std::fill(shortCode.begin(), shortCode.end(), '\0');
    if (salt) {
        std::memset(salt, 0, 16);
        std::free(salt);
    }
    if (verifier) {
        std::memset(verifier, 0, verifierLength);
        std::free(verifier);
    }
    usb_serial_jtag_driver_uninstall();

    if (_cancel_requested.load()) {
        setState(PairingState::Cancelled, "Pairing cancelled");
    } else if (_state.load() != PairingState::Complete && _state.load() != PairingState::Failed) {
        setState(PairingState::TimedOut, "Start again from Settings");
    } else if (_state.load() == PairingState::Complete) {
        GetWatchBridgeReceiver().reloadAfterPairing();
    }
    {
        std::lock_guard<std::mutex> lock(_mutex);
        std::fill(_short_code.begin(), _short_code.end(), '\0');
        _short_code.clear();
    }
    vTaskDelete(nullptr);
}

}  // namespace vibecoding
