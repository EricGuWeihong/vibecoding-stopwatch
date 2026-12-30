/*
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_config.h"

#include <nvs.h>

#include <cassert>
#include <cstdint>
#include <iostream>
#include <map>
#include <string>
#include <vector>

namespace {

constexpr const char* kNamespace = "vibecode";

vibecoding::BridgeHostProfile makeProfile(const std::string& hostId, const std::string& displayName,
                                          uint8_t keyByte)
{
    vibecoding::BridgeDeviceConfig config;
    config.enabled = true;
    config.bridge_url = "https://bridge.local:9443/v1/watch/exchange";
    config.device_id = "stopwatch-" + hostId;
    config.session_id = "watch-" + hostId;
    config.auth_key.fill(keyByte);
    config.ca_pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n";
    config.poll_interval_ms = 5000;
    return {hostId, displayName, config};
}

std::vector<uint8_t> rawBlob(const char* key)
{
    nvs_handle_t handle = 0;
    assert(nvs_open(kNamespace, NVS_READONLY, &handle) == ESP_OK);

    std::size_t length = 0;
    assert(nvs_get_blob(handle, key, nullptr, &length) == ESP_OK);
    assert(length > 0);
    std::vector<uint8_t> value(length);
    assert(nvs_get_blob(handle, key, value.data(), &length) == ESP_OK);
    assert(length == value.size());
    nvs_close(handle);
    return value;
}

struct TwoProfileBaseline {
    vibecoding::BridgeHostProfile mac_a;
    vibecoding::BridgeHostProfile mac_b;
    std::map<std::pair<std::string, std::string>, std::vector<uint8_t>> blobs;
};

TwoProfileBaseline saveTwoProfiles()
{
    using namespace vibecoding;
    nvs_fixture::reset();
    TwoProfileBaseline baseline{
        makeProfile("mac-a", "Personal Mac A", 0xA1),
        makeProfile("mac-b", "Personal Mac B", 0xB2),
        {},
    };
    std::size_t savedIndex = kMaxBridgeHostProfiles;
    assert(upsertBridgeHostProfile(baseline.mac_a, true, &savedIndex) == ESP_OK);
    assert(savedIndex == 0);
    assert(upsertBridgeHostProfile(baseline.mac_b, true, &savedIndex) == ESP_OK);
    assert(savedIndex == 1);
    baseline.blobs = nvs_fixture::store().blobs;
    return baseline;
}

bool expect(bool condition, const char* message)
{
    if (!condition) std::cerr << "PROFILE_NVS_FAILURE: " << message << '\n';
    return condition;
}

bool reloadsOriginalTwoProfiles(const TwoProfileBaseline& baseline)
{
    using namespace vibecoding;
    nvs_fixture::reload();
    BridgeHostProfiles profiles;
    return loadBridgeHostProfiles(profiles) == BridgeConfigStatus::Ready && profiles.count == 2 &&
           profiles.profiles[0].host_id == baseline.mac_a.host_id &&
           profiles.profiles[1].host_id == baseline.mac_b.host_id;
}

}  // namespace

int main()
{
    using namespace vibecoding;
    int failures = 0;

    const TwoProfileBaseline normalBaseline = saveTwoProfiles();
    const BridgeHostProfile macA = normalBaseline.mac_a;
    const BridgeHostProfile macB = normalBaseline.mac_b;
    const BridgeHostProfile windowsC = makeProfile("windows-c", "Work Windows", 0xC3);

    std::size_t savedIndex = 0;
    const std::vector<uint8_t> macARaw = rawBlob("prof_v4_0");
    const std::vector<uint8_t> macBRaw = rawBlob("prof_v4_1");

    assert(upsertBridgeHostProfile(windowsC, true, &savedIndex) == ESP_OK);
    assert(savedIndex == 2);
    assert(rawBlob("prof_v4_0") == macARaw);
    assert(rawBlob("prof_v4_1") == macBRaw);

    BridgeHostProfiles profiles;
    assert(loadBridgeHostProfiles(profiles) == BridgeConfigStatus::Ready);
    assert(profiles.count == 3);
    assert(profiles.active_index == 2);
    assert(profiles.profiles[0].host_id == "mac-a");
    assert(profiles.profiles[1].host_id == "mac-b");
    assert(profiles.profiles[2].host_id == "windows-c");

    BridgeHostProfile updatedMacB = macB;
    updatedMacB.display_name = "Personal Mac B Updated";
    assert(upsertBridgeHostProfile(updatedMacB, false, &savedIndex) == ESP_OK);
    assert(savedIndex == 1);
    assert(rawBlob("prof_v4_0") == macARaw);

    {
        const TwoProfileBaseline baseline = saveTwoProfiles();
        nvs_fixture::failNext(nvs_fixture::Operation::SetBlob, "prof_v4_2",
                              ESP_ERR_NVS_NOT_ENOUGH_SPACE);
        if (!expect(upsertBridgeHostProfile(windowsC, true, nullptr) == ESP_ERR_NVS_NOT_ENOUGH_SPACE,
                    "out-of-space error was not returned")) ++failures;
        if (!expect(nvs_fixture::store().blobs == baseline.blobs,
                    "out-of-space changed committed profiles")) ++failures;
        if (!expect(reloadsOriginalTwoProfiles(baseline),
                    "out-of-space did not reload the original profiles")) ++failures;
    }

    {
        const TwoProfileBaseline baseline = saveTwoProfiles();
        nvs_fixture::failNext(nvs_fixture::Operation::SetBlob, "pindex_v4", ESP_FAIL);
        if (!expect(upsertBridgeHostProfile(windowsC, true, nullptr) == ESP_FAIL,
                    "index write error was not returned")) ++failures;
        if (!expect(nvs_fixture::store().blobs == baseline.blobs,
                    "index write failure changed committed profiles")) ++failures;
        if (!expect(reloadsOriginalTwoProfiles(baseline),
                    "index write failure did not reload the original profiles")) ++failures;
    }

    {
        const TwoProfileBaseline baseline = saveTwoProfiles();
        nvs_fixture::failNext(nvs_fixture::Operation::Commit, "", ESP_FAIL);
        if (!expect(upsertBridgeHostProfile(windowsC, true, nullptr) == ESP_FAIL,
                    "commit error was not returned")) ++failures;
        if (!expect(nvs_fixture::store().blobs == baseline.blobs,
                    "commit failure changed committed profiles")) ++failures;
        if (!expect(reloadsOriginalTwoProfiles(baseline),
                    "commit failure did not reload the original profiles")) ++failures;
    }

    {
        const TwoProfileBaseline baseline = saveTwoProfiles();
        nvs_fixture::failNext(nvs_fixture::Operation::GetBlob, "prof_v4_0", ESP_FAIL);
        BridgeHostProfiles transientRead;
        if (!expect(loadBridgeHostProfiles(transientRead) == BridgeConfigStatus::Invalid,
                    "transient profile read was not reported as invalid")) ++failures;
        if (!expect(nvs_fixture::store().blobs == baseline.blobs,
                    "transient profile read cleared the committed profile collection")) ++failures;
        if (!expect(reloadsOriginalTwoProfiles(baseline),
                    "profiles were not recoverable after a transient read failure")) ++failures;
    }

    // Transport lease epoch: it must advance durably or not be handed out at
    // all. A value that failed to persist would be issued again after a reset,
    // and with it every request id of that lease.
    {
        nvs_fixture::reset();
        if (!expect(beginBridgeLeaseEpoch() == 1 && beginBridgeLeaseEpoch() == 2,
                    "lease epoch did not start at 1 and advance")) ++failures;
        nvs_fixture::reload();  // a reboot: only committed state survives
        if (!expect(beginBridgeLeaseEpoch() == 3, "lease epoch did not survive a reload")) ++failures;

        const auto committed = nvs_fixture::store().blobs;
        nvs_fixture::failNext(nvs_fixture::Operation::SetBlob, "lease_epoch", ESP_ERR_NVS_NOT_ENOUGH_SPACE);
        if (!expect(beginBridgeLeaseEpoch() == 0, "a failed lease write still returned a lease")) ++failures;
        nvs_fixture::failNext(nvs_fixture::Operation::Commit, "", ESP_FAIL);
        if (!expect(beginBridgeLeaseEpoch() == 0, "a failed lease commit still returned a lease")) ++failures;
        nvs_fixture::failNext(nvs_fixture::Operation::GetBlob, "lease_epoch", ESP_FAIL);
        if (!expect(beginBridgeLeaseEpoch() == 0, "a failed lease read restarted the count")) ++failures;
        if (!expect(nvs_fixture::store().blobs == committed,
                    "a failed lease update changed committed state")) ++failures;
        nvs_fixture::reload();
        // None of the failed attempts consumed or reused a number.
        if (!expect(beginBridgeLeaseEpoch() == 4, "lease epoch did not resume after failures")) ++failures;

        // Out-of-range stored values restart the count instead of overflowing.
        for (const int32_t stored : {INT32_MAX, int32_t{-5}}) {
            nvs_handle_t handle = 0;
            assert(nvs_open(kNamespace, NVS_READWRITE, &handle) == ESP_OK);
            assert(nvs_set_i32(handle, "lease_epoch", stored) == ESP_OK);
            assert(nvs_commit(handle) == ESP_OK);
            nvs_close(handle);
            if (!expect(beginBridgeLeaseEpoch() == 1, "out-of-range lease epoch was not reset")) ++failures;
        }
    }

    return failures == 0 ? 0 : 1;
}
