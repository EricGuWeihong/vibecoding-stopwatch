/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_ble.h"

#if CONFIG_BT_NIMBLE_ENABLED
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <esp_log.h>
#include <esp_random.h>
#include <host/ble_att.h>
#include <host/ble_gap.h>
#include <host/ble_gatt.h>
#include <host/ble_hs.h>
#include <host/ble_store.h>
#include <host/ble_uuid.h>
#include <nimble/nimble_port.h>
#include <nimble/nimble_port_freertos.h>
#include <os/os_mbuf.h>
#include <services/gap/ble_svc_gap.h>
#include <services/gatt/ble_svc_gatt.h>
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>

extern "C" void ble_store_config_init(void);
#endif

namespace vibecoding {
namespace {

constexpr const char* kTag = "VibeBLE";
constexpr std::size_t kMaxFrameBytes = 512;
constexpr uint16_t kNoConnection = 0xffff;
// A peer gets this long from connecting to finishing the link handshake.
constexpr uint32_t kLinkAuthenticationDeadlineMs = 15000;
constexpr uint32_t kHandshakeTimeoutMs = 5000;

#if CONFIG_BT_NIMBLE_ENABLED
// UUID byte order follows NimBLE's BLE_UUID128_INIT little-endian convention.
static const ble_uuid128_t kServiceUuid = BLE_UUID128_INIT(
    0x3e, 0xe9, 0xcf, 0x6e, 0xad, 0x92, 0x9d, 0xbd,
    0x5a, 0x48, 0xbd, 0xf7, 0x8a, 0xa2, 0x2e, 0x7d);
static const ble_uuid128_t kRequestUuid = BLE_UUID128_INIT(
    0x3e, 0xe9, 0xcf, 0x6e, 0xad, 0x92, 0x9d, 0xbd,
    0x5a, 0x48, 0xbd, 0xf7, 0x8b, 0xa2, 0x2e, 0x7d);
static const ble_uuid128_t kResponseUuid = BLE_UUID128_INIT(
    0x3e, 0xe9, 0xcf, 0x6e, 0xad, 0x92, 0x9d, 0xbd,
    0x5a, 0x48, 0xbd, 0xf7, 0x8c, 0xa2, 0x2e, 0x7d);

uint16_t s_request_handle = 0;

ble_gatt_chr_def kCharacteristics[] = {
    {
        .uuid = &kRequestUuid.u,
        // NimBLE requires an access callback even for a notify-only value.
        .access_cb = WatchBridgeBleTransport::requestAccess,
        .arg = nullptr,
        .descriptors = nullptr,
        .flags = BLE_GATT_CHR_F_NOTIFY,
        .min_key_size = 0,
        .val_handle = &s_request_handle,
        .cpfd = nullptr,
    },
    {
        .uuid = &kResponseUuid.u,
        .access_cb = WatchBridgeBleTransport::responseAccess,
        .arg = nullptr,
        .descriptors = nullptr,
        // Deliberately not BLE_GATT_CHR_F_WRITE_ENC.
        //
        // Requiring an encrypted link made every write demand BLE pairing: macOS
        // prompted to allow the connection and, until that completed, dropped the
        // link with HCI authentication failure (0x05, seen as reason=517), which
        // killed voice uploads mid-transfer.
        //
        // Link-layer encryption is not what protects this characteristic. Trust
        // is rooted in the authKey written over USB during pairing, and it is
        // enforced above GATT: a connection must complete the mutual handshake
        // in watch_bridge_ble_session.h, and after that every message is an
        // AES-256-GCM record under keys that exist only for that link.
        //
        // That record layer is also what keeps the content private. This link
        // does carry sensitive data - Opus audio up, and recognised and refined
        // transcript text, task titles and approval details down - and all of
        // it travels inside those records, never in the clear.
        .flags = BLE_GATT_CHR_F_WRITE,
        .min_key_size = 0,
        .val_handle = nullptr,
        .cpfd = nullptr,
    },
    {},
};

const ble_gatt_svc_def kServices[] = {
    {
        .type = BLE_GATT_SVC_TYPE_PRIMARY,
        .uuid = &kServiceUuid.u,
        .includes = nullptr,
        .characteristics = kCharacteristics,
    },
    {},
};
#endif

}  // namespace

WatchBridgeBleTransport& WatchBridgeBleTransport::instance()
{
    static WatchBridgeBleTransport transport;
    return transport;
}

bool WatchBridgeBleTransport::start()
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    bool expected = false;
    if (!_started.compare_exchange_strong(expected, true)) return true;
    _stop_state.store(BleStopState::Idle);
    const esp_err_t result = nimble_port_init();
    if (result != ESP_OK) {
        ESP_LOGE(kTag, "NimBLE init failed: %s", esp_err_to_name(result));
        _started.store(false);
        return false;
    }
    ble_hs_cfg.reset_cb = onReset;
    ble_hs_cfg.sync_cb = onSync;
    ble_hs_cfg.store_status_cb = ble_store_util_status_rr;
    ble_hs_cfg.sm_bonding = 1;
    ble_hs_cfg.sm_mitm = 0;
    ble_hs_cfg.sm_sc = 1;
    ble_hs_cfg.sm_our_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_hs_cfg.sm_their_key_dist = BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID;
    ble_svc_gap_init();
    ble_svc_gatt_init();
    int rc = ble_gatts_count_cfg(kServices);
    if (rc == 0) rc = ble_gatts_add_svcs(kServices);
    if (rc == 0) {
        // Set by configure() from the pairing key. It used to be the last three
        // bytes of the Wi-Fi MAC, which identified the hardware to anyone in
        // range; without a pairing the name carries no identifier at all.
        std::lock_guard<std::mutex> lock(_identity_mutex);
        rc = ble_svc_gap_device_name_set(_device_name.data());
    }
    if (rc != 0) {
        ESP_LOGE(kTag, "GATT setup failed: rc=%d", rc);
        nimble_port_deinit();
        _started.store(false);
        return false;
    }
    ble_store_config_init();
    _host_stopped.store(false);
    nimble_port_freertos_init(hostTask);
    return true;
#endif
}

bool WatchBridgeBleTransport::requestStop()
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return true;
#else
    if (!_started.load()) {
        _stop_state.store(BleStopState::Complete);
        return true;
    }
    BleStopState expected = BleStopState::Idle;
    if (!_stop_state.compare_exchange_strong(expected, BleStopState::InProgress)) {
        return expected == BleStopState::InProgress || expected == BleStopState::Complete;
    }
    _connected.store(false); _subscribed.store(false);
    if (xTaskCreate(stopTask, "vibe_ble_stop", 4096, this, 4, nullptr) != pdPASS) {
        _stop_state.store(BleStopState::Failed);
        return false;
    }
    return true;
#endif
}

void WatchBridgeBleTransport::configure(const std::array<uint8_t, 32>& authKey)
{
    WatchKey handshakeKey = {};
    std::array<char, 20> name = {};
    const bool paired = bleAdvertisedName(authKey, name) &&
                        deriveWatchKey(authKey, kKeyLabelBleHandshake, handshakeKey);
    if (!paired) std::snprintf(name.data(), name.size(), "%s", kBleUnpairedDeviceName);
    bool changed = false;
    {
        std::lock_guard<std::mutex> lock(_identity_mutex);
        changed = handshakeKey != _handshake_key || paired != _identity_configured;
        _handshake_key = handshakeKey;
        _identity_configured = paired;
        _device_name = name;
    }
    handshakeKey.fill(0);
#if CONFIG_BT_NIMBLE_ENABLED
    if (!changed || !_started.load()) return;
    ble_svc_gap_device_name_set(name.data());
    // A link made under the previous pairing is dropped (the disconnect handler
    // advertises again); otherwise restart advertising to publish the new name.
    if (!requestReconnect() && ble_gap_adv_active()) {
        ble_gap_adv_stop();
        advertise();
    }
#else
    (void)changed;
#endif
}

bool WatchBridgeBleTransport::linkAuthenticated() const
{
    return connected() && _session_generation.load() == _link_generation.load();
}

void WatchBridgeBleTransport::enforceAuthenticationDeadline()
{
#if CONFIG_BT_NIMBLE_ENABLED
    if (!_connected.load() || _session_generation.load() == _link_generation.load()) return;
    const uint32_t elapsedMs = (xTaskGetTickCount() - _connected_at_ticks.load()) * portTICK_PERIOD_MS;
    if (elapsedMs < kLinkAuthenticationDeadlineMs) return;
    ESP_LOGW(kTag, "dropping link: not authenticated within %ums",
             static_cast<unsigned>(kLinkAuthenticationDeadlineMs));
    requestReconnect();
#endif
}

void WatchBridgeBleTransport::beginUnauthenticatedLink()
{
    // Invalidates the record keys of the previous link and shrinks reassembly
    // back to handshake size before the new peer can write anything.
    _link_generation.fetch_add(1);
    _doorbell.store(false);
    std::lock_guard<std::mutex> lock(_response_mutex);
    _response.clear();
    _response_ready = false;
    _response_reassembler.setMaximumMessageBytes(kBleHandshakeMaximumBytes);
}

bool WatchBridgeBleTransport::requestReconnect()
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    if (!_connected.exchange(false)) return false;
    _subscribed.store(false);
    _notify_pending.store(false);
    const uint16_t connectionHandle = _connection_handle;
    if (connectionHandle == kNoConnection) return false;
    const int rc = ble_gap_terminate(connectionHandle, BLE_ERR_REM_USER_CONN_TERM);
    if (rc != 0 && rc != BLE_HS_ENOTCONN) {
        ESP_LOGW(kTag, "BLE reconnect request failed: rc=%d", rc);
        return false;
    }
    ESP_LOGW(kTag, "BLE reconnect requested after transport failure");
    return true;
#endif
}

BleStopState WatchBridgeBleTransport::stopState() const
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return BleStopState::Complete;
#else
    return _stop_state.load();
#endif
}

void WatchBridgeBleTransport::stopTask(void* context)
{
#if CONFIG_BT_NIMBLE_ENABLED
    auto* self = static_cast<WatchBridgeBleTransport*>(context);
    const int stopped = nimble_port_stop();
    const TickType_t hostWaitStarted = xTaskGetTickCount();
    while (stopped == 0 && !self->_host_stopped.load() &&
           (xTaskGetTickCount() - hostWaitStarted) * portTICK_PERIOD_MS < 500) {
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    const bool hostStopped = self->_host_stopped.load();
    const esp_err_t deinitialized = stopped == 0 && hostStopped ? nimble_port_deinit() : ESP_FAIL;
    if (stopped != 0 || !hostStopped || deinitialized != ESP_OK) {
        ESP_LOGE(kTag, "NimBLE stop failed: stop=%d host=%d deinit=%s", stopped,
                 hostStopped, esp_err_to_name(deinitialized));
        self->_stop_state.store(BleStopState::Failed);
        vTaskDelete(nullptr);
        return;
    }
    self->beginUnauthenticatedLink();
    self->_connection_handle = kNoConnection; self->_att_mtu = 23; self->_request_handle = 0;
    self->_notify_pending.store(false); self->_started.store(false);
    self->_stop_state.store(BleStopState::Complete);
#endif
    vTaskDelete(nullptr);
}

bool WatchBridgeBleTransport::connected() const
{
    return _connected.load() && _subscribed.load();
}

bool WatchBridgeBleTransport::takeResponse(std::vector<uint8_t>& output)
{
    std::lock_guard<std::mutex> lock(_response_mutex);
    if (!_response_ready) return false;
    output = std::move(_response);
    _response.clear();
    _response_ready = false;
    return true;
}

bool WatchBridgeBleTransport::sendMessage(const std::vector<uint8_t>& message, uint32_t startTicks,
                                          uint32_t timeoutMs)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    const std::size_t frameLimit = std::min<std::size_t>(kMaxFrameBytes, _att_mtu > 3 ? _att_mtu - 3 : 0);
    if (frameLimit <= kBleFragmentHeaderBytes) return false;
    const std::size_t payloadLimit = frameLimit - kBleFragmentHeaderBytes;
    uint32_t messageId = 0;
    do { esp_fill_random(&messageId, sizeof(messageId)); } while (messageId == 0);
    for (std::size_t offset = 0; offset < message.size();) {
        const std::size_t count = std::min(payloadLimit, message.size() - offset);
        std::vector<uint8_t> frame;
        if (!encodeBleFragment(messageId, offset, message.size(), offset == 0,
                               offset + count == message.size(), message.data() + offset, count, frame) ||
            !sendRequest(frame.data(), frame.size())) return false;
        while (_notify_pending.load()) {
            if ((xTaskGetTickCount() - startTicks) * portTICK_PERIOD_MS >= timeoutMs) return false;
            vTaskDelay(pdMS_TO_TICKS(2));
        }
        if (_notify_status.load() != 0) return false;
        offset += count;
    }
    ESP_LOGI(kTag, "message sent: bytes=%u frames<=%u", static_cast<unsigned>(message.size()),
             static_cast<unsigned>(payloadLimit));
    return true;
#endif
}

bool WatchBridgeBleTransport::awaitMessage(std::vector<uint8_t>& message, uint32_t startTicks,
                                           uint32_t timeoutMs)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    // timeoutMs bounds the wait for the first fragment (the Bridge's own work)
    // and then each gap between fragments, not the whole transfer. A 6 KB
    // snapshot is ~30 fragments, and on a link Windows has slowed to one write
    // every ~600 ms it takes ~20 s; a fixed 10 s deadline then dropped every
    // snapshot part-way and reconnected, forever. kMaxExchangeMs still caps a
    // transfer that trickles without end.
    constexpr uint32_t kMaxExchangeMs = 60000;
    uint32_t seenProgress = _response_progress.load();
    TickType_t lastProgress = xTaskGetTickCount();
    while (!takeResponse(message)) {
        if (!connected()) { ESP_LOGW(kTag, "exchange aborted: link dropped while awaiting response"); return false; }
        const uint32_t progress = _response_progress.load();
        if (progress != seenProgress) {
            seenProgress = progress;
            lastProgress = xTaskGetTickCount();
        }
        const uint32_t idleMs = (xTaskGetTickCount() - lastProgress) * portTICK_PERIOD_MS;
        const uint32_t totalMs = (xTaskGetTickCount() - startTicks) * portTICK_PERIOD_MS;
        if (idleMs >= timeoutMs || totalMs >= kMaxExchangeMs) {
            ESP_LOGW(kTag, "exchange timeout: idle %ums, total %ums", static_cast<unsigned>(idleMs),
                     static_cast<unsigned>(totalMs));
            return false;
        }
        vTaskDelay(pdMS_TO_TICKS(5));
    }
    return true;
#endif
}

bool WatchBridgeBleTransport::authenticateLink(uint32_t generation)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    WatchKey handshakeKey = {};
    {
        std::lock_guard<std::mutex> lock(_identity_mutex);
        if (!_identity_configured) return false;
        handshakeKey = _handshake_key;
    }
    BleWatchHandshake handshake;
    std::vector<uint8_t> hello;
    std::vector<uint8_t> bridgeHello;
    std::vector<uint8_t> finished;
    BleSessionKeys keys;
    const bool begun = handshake.begin(
        handshakeKey, [](uint8_t* output, std::size_t length) { esp_fill_random(output, length); }, hello);
    handshakeKey.fill(0);
    const uint32_t startTicks = xTaskGetTickCount();
    // Anything already waiting was written before this handshake began.
    std::vector<uint8_t> stale;
    takeResponse(stale);
    if (!begun || !sendMessage(hello, startTicks, kHandshakeTimeoutMs) ||
        !awaitMessage(bridgeHello, startTicks, kHandshakeTimeoutMs)) {
        ESP_LOGW(kTag, "link handshake did not complete");
        return false;
    }
    if (!handshake.finish(bridgeHello.data(), bridgeHello.size(), finished, keys)) {
        ESP_LOGW(kTag, "link handshake rejected: peer did not prove the pairing key");
        return false;
    }
    if (!sendMessage(finished, startTicks, kHandshakeTimeoutMs)) return false;
    {
        // Only now may the peer make this device reassemble a full-size record,
        // and only if this is still the connection the handshake ran on.
        std::lock_guard<std::mutex> lock(_response_mutex);
        if (_link_generation.load() != generation) return false;
        _response_reassembler.setMaximumMessageBytes(kBleMaximumRecordBytes);
    }
    _session_keys = keys;
    _send_counter = 0;
    _receive_counter = 0;
    _session_generation.store(generation);
    ESP_LOGI(kTag, "link authenticated");
    return true;
#endif
}

bool WatchBridgeBleTransport::exchange(const uint8_t* request, std::size_t requestLength,
                                       std::vector<uint8_t>& response, uint32_t timeoutMs)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    if (!connected() || !request || requestLength == 0 || timeoutMs == 0) return false;
    const uint32_t generation = _link_generation.load();
    if (_session_generation.load() != generation && !authenticateLink(generation)) {
        // Whoever is connected could not authenticate; free the slot for the
        // real Bridge instead of waiting out the deadline.
        _session_keys = {};
        requestReconnect();
        return false;
    }
    std::vector<uint8_t> record;
    if (encodeBleSecureRecord(request, requestLength, _session_keys.watch_to_bridge,
                              BleRecordDirection::WatchToBridge, ++_send_counter, record) != BleRecordStatus::Ok) {
        return false;
    }
    {
        // A response that completes after its exchange timed out stays parked
        // here. Left in place, the next exchange took it the instant its request
        // was sent, the envelope failed the request-id check, and the real
        // response landed after that exchange had already failed - so every
        // later poll read the previous one's answer and the Watch never accepted
        // another snapshot until the link dropped. Nothing completed before this
        // request was sent can answer it. A response still arriving is left to
        // finish: cutting its reassembly would reject the Bridge's remaining
        // writes and recycle the link. If it completes during this exchange it
        // fails the request-id check once and is discarded by the next one.
        // Dropping a record unread only skips its counter; the receiver requires
        // counters to increase, not to be consecutive.
        std::lock_guard<std::mutex> lock(_response_mutex);
        if (_response_ready) {
            ESP_LOGW(kTag, "discarding stale response: bytes=%u", static_cast<unsigned>(_response.size()));
        }
        _response.clear();
        _response_ready = false;
    }
    const uint32_t startTicks = xTaskGetTickCount();
    std::vector<uint8_t> securedResponse;
    if (!sendMessage(record, startTicks, timeoutMs) || !awaitMessage(securedResponse, startTicks, timeoutMs)) {
        return false;
    }
    uint64_t counter = 0;
    const BleRecordStatus status = decodeBleSecureRecord(
        securedResponse.data(), securedResponse.size(), _session_keys.bridge_to_watch,
        BleRecordDirection::BridgeToWatch, _receive_counter, counter, response);
    if (status != BleRecordStatus::Ok || _link_generation.load() != generation) {
        ESP_LOGW(kTag, "response rejected: secure record did not verify (status=%u)",
                 static_cast<unsigned>(status));
        return false;
    }
    _receive_counter = counter;
    return true;
#endif
}

bool WatchBridgeBleTransport::sendRequest(const uint8_t* bytes, std::size_t length)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return false;
#else
    const std::size_t maximumPayload = _att_mtu > 3 ? _att_mtu - 3 : 0;
    if (!bytes || length == 0 || length > kMaxFrameBytes || length > maximumPayload || !connected() ||
        _notify_pending.exchange(true)) {
        return false;
    }
    // Out of mbufs is back-pressure, not failure.
    //
    // A snapshot response is ten 512-byte writes and takes over two seconds; the
    // pool is still draining when it ends, so the next audio chunk hit
    // BLE_HS_ENOMEM (rc=6) about 80 ms later and, being treated as fatal, took
    // the whole voice session with it - measured right after five chunks had
    // uploaded cleanly. The pool refills as the controller drains, so wait and
    // retry. A null mbuf is the same condition reached one call earlier; it used
    // to return silently, which is why the first capture showed the upload
    // stopping with no reason logged at all.
    constexpr int kNotifyAttempts = 10;
    constexpr uint32_t kNotifyBackoffMs = 20;
    int rc = BLE_HS_ENOMEM;
    for (int attempt = 0; attempt < kNotifyAttempts && rc == BLE_HS_ENOMEM; ++attempt) {
        if (attempt != 0) {
            vTaskDelay(pdMS_TO_TICKS(kNotifyBackoffMs));
            if (!connected()) { rc = BLE_HS_ENOTCONN; break; }
        }
        os_mbuf* buffer = ble_hs_mbuf_from_flat(bytes, length);
        if (!buffer) { rc = BLE_HS_ENOMEM; continue; }
        rc = ble_gatts_notify_custom(_connection_handle, _request_handle, buffer);
    }
    _notify_status.store(rc);
    if (rc != 0) _notify_pending.store(false);
    if (rc != 0) ESP_LOGW(kTag, "notify failed: rc=%d", rc);
    return rc == 0;
#endif
}

void WatchBridgeBleTransport::hostTask(void*)
{
#if CONFIG_BT_NIMBLE_ENABLED
    nimble_port_run();
    nimble_port_freertos_deinit();
    instance()._host_stopped.store(true);
#endif
}

void WatchBridgeBleTransport::onSync()
{
#if CONFIG_BT_NIMBLE_ENABLED
    instance()._request_handle = s_request_handle;
    // A fresh non-resolvable private address on every boot.
    //
    // macOS caches a peripheral's GATT attribute permissions per device identity,
    // and that cache is NOT cleared by "forget this device" or by toggling
    // Bluetooth - both were tried. This Mac still held the permissions from an
    // earlier build whose write characteristic carried BLE_GATT_CHR_F_WRITE_ENC,
    // so it kept demanding encryption for a write the firmware now accepts in the
    // clear: every write stalled waiting for a key the watch does not hold, and
    // the host gave up and dropped the link. Rotating the identity makes the
    // watch a device the host has never seen, with no bond and no stale cache.
    // The helper matches on the advertised name, so the changing address is
    // invisible to it.
    uint8_t address[6] = {};
    esp_fill_random(address, sizeof(address));
    address[5] &= 0x3f;  // top two bits clear marks a non-resolvable private address
    if (ble_hs_id_set_rnd(address) != 0) {
        ESP_LOGE(kTag, "cannot set BLE random address");
        return;
    }
    advertise();
#endif
}

void WatchBridgeBleTransport::onReset(int reason)
{
    ESP_LOGW(kTag, "NimBLE reset: reason=%d", reason);
    auto& self = instance();
    self._connected.store(false);
    self._subscribed.store(false);
    self._connection_handle = kNoConnection;
    self.beginUnauthenticatedLink();
}

void WatchBridgeBleTransport::advertise()
{
#if CONFIG_BT_NIMBLE_ENABLED
    uint8_t addressType = 0;
    addressType = BLE_OWN_ADDR_RANDOM;  // the non-resolvable address set in onSync()
    ble_hs_adv_fields fields = {};
    fields.flags = BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP;
    fields.uuids128 = const_cast<ble_uuid128_t*>(&kServiceUuid);
    fields.num_uuids128 = 1;
    fields.uuids128_is_complete = 1;
    int rc = ble_gap_adv_set_fields(&fields);
    if (rc != 0) {
        ESP_LOGE(kTag, "advertising fields failed: rc=%d", rc);
        return;
    }
    const char* name = ble_svc_gap_device_name();
    ble_hs_adv_fields scanResponse = {};
    scanResponse.name = reinterpret_cast<uint8_t*>(const_cast<char*>(name));
    scanResponse.name_len = std::strlen(name);
    scanResponse.name_is_complete = 1;
    rc = ble_gap_adv_rsp_set_fields(&scanResponse);
    if (rc != 0) {
        ESP_LOGE(kTag, "scan response fields failed: rc=%d", rc);
        return;
    }
    ble_gap_adv_params params = {};
    params.conn_mode = BLE_GAP_CONN_MODE_UND;
    params.disc_mode = BLE_GAP_DISC_MODE_GEN;
    // Left at zero these are meant to pick a default, but the controller
    // rejected the parameters outright (rc=530, "invalid HCI parameters"), so
    // they are stated explicitly: 100 ms to 150 ms, fast enough to be found
    // promptly without the power cost of the minimum interval.
    params.itvl_min = BLE_GAP_ADV_ITVL_MS(100);
    params.itvl_max = BLE_GAP_ADV_ITVL_MS(150);
    rc = ble_gap_adv_start(addressType, nullptr, BLE_HS_FOREVER, &params, gapEvent, nullptr);
    if (rc != 0) {
        // The address type is inferred, and an inferred type with no matching
        // address configured fails exactly this way; report both so the next
        // capture separates the two causes instead of leaving them guessed at.
        ESP_LOGE(kTag, "advertising start failed: rc=%d addrType=%u itvl=%u..%u",
                 rc, static_cast<unsigned>(addressType),
                 static_cast<unsigned>(params.itvl_min), static_cast<unsigned>(params.itvl_max));
        // Diagnostic only: a non-connectable advertisement uses the same radio
        // and the same data, so if it succeeds where the connectable one failed
        // the controller lacks peripheral connection capacity rather than the
        // ability to advertise. One reflash then answers both questions.
        ble_gap_adv_params probe = params;
        probe.conn_mode = BLE_GAP_CONN_MODE_NON;
        const int probeRc =
            ble_gap_adv_start(addressType, nullptr, BLE_HS_FOREVER, &probe, gapEvent, nullptr);
        ESP_LOGE(kTag, "non-connectable probe: rc=%d", probeRc);
        if (probeRc == 0) ble_gap_adv_stop();
    }
    else ESP_LOGI(kTag, "advertising as %s", name);
#endif
}

int WatchBridgeBleTransport::gapEvent(ble_gap_event* event, void*)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return 0;
#else
    auto& self = instance();
    switch (event->type) {
        case BLE_GAP_EVENT_CONNECT:
            if (event->connect.status == 0) {
                if (self._connection_handle != kNoConnection &&
                    self._connection_handle != event->connect.conn_handle) {
                    ble_gap_terminate(event->connect.conn_handle, BLE_ERR_REM_USER_CONN_TERM);
                    return 0;
                }
                self._connection_handle = event->connect.conn_handle;
                self._att_mtu = ble_att_mtu(event->connect.conn_handle);
                // A connection is only a candidate. Nothing but the link
                // handshake is accepted from it, and it is dropped if that has
                // not completed by the deadline (enforceAuthenticationDeadline).
                self.beginUnauthenticatedLink();
                self._connected_at_ticks.store(xTaskGetTickCount());
                // Deliberately no ble_gap_security_initiate() here. The peer is
                // authenticated by the application handshake and every record
                // is sealed under its keys, so the link layer is not this
                // project's trust boundary. Asking to encrypt on connect made the
                // watch demand a bond it could not hold - bonds were RAM-only - and
                // the peer answered PIN-or-Key-Missing, dropping the link with HCI
                // 0x05, seen as the reason=517 connect/disconnect loop.
                self._connected.store(true);
                ESP_LOGI(kTag, "connected: handle=%u mtu=%u", self._connection_handle, self._att_mtu);
            } else {
                advertise();
            }
            return 0;
        case BLE_GAP_EVENT_DISCONNECT:
            self._connected.store(false);
            self._subscribed.store(false);
            self._connection_handle = kNoConnection;
            self._notify_pending.store(false);
            self._doorbell.store(false);
            self.beginUnauthenticatedLink();
            ESP_LOGI(kTag, "disconnected: reason=%d", event->disconnect.reason);
            advertise();
            return 0;
        case BLE_GAP_EVENT_SUBSCRIBE:
            if (event->subscribe.conn_handle == self._connection_handle &&
                event->subscribe.attr_handle == self._request_handle) {
                self._subscribed.store(event->subscribe.cur_notify != 0);
                ESP_LOGI(kTag, "request subscription: %s", self._subscribed.load() ? "on" : "off");
            }
            return 0;
        case BLE_GAP_EVENT_ENC_CHANGE:
            // A peer may bring encryption on its own; that is welcome. Requiring it
            // would reject a link the handshake and record layer already protect,
            // so the outcome is recorded and the connection left alone either way.
            ESP_LOGI(kTag, "encryption change: status=%d", event->enc_change.status);
            return 0;
        case BLE_GAP_EVENT_REPEAT_PAIRING: {
            // The peer holds a bond this device no longer recognises. Drop the stale
            // record and let pairing proceed rather than failing the connection.
            ble_gap_conn_desc descriptor = {};
            if (ble_gap_conn_find(event->repeat_pairing.conn_handle, &descriptor) != 0 ||
                ble_store_util_delete_peer(&descriptor.peer_id_addr) != 0) {
                // Retrying without having removed the record would hand NimBLE the
                // same bond again and raise this event forever; refuse instead and
                // let the peer decide what to do.
                return BLE_GAP_REPEAT_PAIRING_IGNORE;
            }
            return BLE_GAP_REPEAT_PAIRING_RETRY;
        }
        case BLE_GAP_EVENT_MTU:
            self._att_mtu = event->mtu.value;
            ESP_LOGI(kTag, "MTU updated: %u", self._att_mtu);
            return 0;
        case BLE_GAP_EVENT_NOTIFY_TX:
            if (event->notify_tx.attr_handle == self._request_handle) {
                self._notify_status.store(event->notify_tx.status);
                self._notify_pending.store(false);
            }
            return 0;
        case BLE_GAP_EVENT_ADV_COMPLETE:
            advertise();
            return 0;
        default:
            return 0;
    }
#endif
}

int WatchBridgeBleTransport::responseAccess(uint16_t connectionHandle, uint16_t,
                                            ble_gatt_access_ctxt* context, void*)
{
#if !CONFIG_BT_NIMBLE_ENABLED
    return BLE_ATT_ERR_UNLIKELY;
#else
    auto& self = instance();
    if (context->op != BLE_GATT_ACCESS_OP_WRITE_CHR ||
        connectionHandle != self._connection_handle) return BLE_ATT_ERR_WRITE_NOT_PERMITTED;
    // Deliberately no encrypted/bonded check.
    //
    // This was the fourth and last site still demanding link-layer security after
    // the trust root moved to the authKey, and the only one whose rejection path
    // logged nothing: the characteristic flag, ble_gap_security_initiate() and the
    // ENC_CHANGE gate were all removed, but this one kept answering every write
    // with ATT 0x05. The watch no longer initiates encryption, so
    // sec_state.encrypted stayed zero permanently and no downlink frame could
    // reach the reassembler - the Bridge saw its writes time out while the Watch
    // logged nothing at all. macOS reacting to that 0x05 by trying to raise
    // security is also what produced the repeated pairing prompts.
    //
    // What a peer may write is bounded instead by what this connection has
    // proved. Until the link handshake completes the reassembler holds at most
    // a handshake message (kBleHandshakeMaximumBytes), so an unauthenticated
    // peer cannot make the device allocate a record buffer; afterwards every
    // reassembled message must open as a record under this link's keys in
    // exchange(). A peer without the USB-paired key gets nothing accepted no
    // matter what it writes, and is disconnected at the deadline.
    const uint16_t length = OS_MBUF_PKTLEN(context->om);
    if (length == 0 || length > kMaxFrameBytes) return BLE_ATT_ERR_INVALID_ATTR_VALUE_LEN;
    std::array<uint8_t, kMaxFrameBytes> staging = {};
    uint16_t copied = 0;
    if (ble_hs_mbuf_to_flat(context->om, staging.data(), staging.size(), &copied) != 0 || copied != length) {
        return BLE_ATT_ERR_UNLIKELY;
    }
    std::lock_guard<std::mutex> lock(self._response_mutex);
    // Checked before everything else and always acknowledged: a GATT error here
    // would make the desktop helper recycle the whole link over a lost "poll now".
    // The doorbell carries no data and only prompts an ordinary sealed snapshot
    // request, but it is honoured only once this link has authenticated, so a
    // peer without the pairing key cannot make the Watch poll.
    if (isBleDoorbellFrame(staging.data(), copied)) {
        if (self._session_generation.load() == self._link_generation.load() &&
            bleDoorbellWakes(self._response_reassembler.receivedBytes() != 0)) {
            self._doorbell.store(true);
        }
        return 0;
    }
    if (self._response_ready) {
        ESP_LOGW(kTag, "response write rejected: previous response still unread len=%u", copied);
        return BLE_ATT_ERR_INSUFFICIENT_RES;
    }
    std::vector<uint8_t> completed;
    const auto status = self._response_reassembler.push(staging.data(), copied, completed);
    if (status == BleFragmentStatus::Complete || status == BleFragmentStatus::Incomplete) {
        self._response_progress.fetch_add(1);
    }
    if (status == BleFragmentStatus::Complete) {
        ESP_LOGI(kTag, "response complete: frame=%u total=%u", copied,
                 static_cast<unsigned>(completed.size()));
        self._response = std::move(completed);
        self._response_ready = true;
    } else if (status != BleFragmentStatus::Incomplete) {
        ESP_LOGW(kTag, "response fragment rejected: len=%u status=%d", copied,
                 static_cast<int>(status));
        self._response_reassembler.clear();
        return BLE_ATT_ERR_UNLIKELY;
    } else {
        ESP_LOGI(kTag, "response fragment: len=%u", copied);
    }
    return 0;
#endif
}

int WatchBridgeBleTransport::requestAccess(uint16_t, uint16_t, ble_gatt_access_ctxt*, void*)
{
    // The value is emitted only with ble_gatts_notify_custom(); it is neither
    // readable nor writable through the ATT database.
    return BLE_ATT_ERR_READ_NOT_PERMITTED;
}

}  // namespace vibecoding
