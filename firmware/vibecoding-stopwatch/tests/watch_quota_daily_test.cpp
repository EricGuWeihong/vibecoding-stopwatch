/*
 * Host-side contract test for the seven-day usage rail.
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_state.h"

#include <cassert>
#include <cstdio>
#include <cstring>
#include <string>

namespace {

std::string snapshotWithRightQuota(const std::string& rightQuota)
{
    return std::string(R"JSON({
      "protocolVersion":"0.1.0",
      "generatedAt":"2026-08-21T09:00:00.000Z",
      "controllerLeaseEpoch":7,
      "providers":{
        "codex":{"id":"codex","attentionCount":0,"activeCount":0,
          "leftQuota":{"mode":"remaining","label":"WEEK","remainingRatio":0.99,"valueText":"99% LEFT","sampledAt":"2026-08-21T09:00:00.000Z"},
          "rightQuota":)JSON") + rightQuota + R"JSON(,
          "pet":{"assetId":"codex.pet.redpanda","interactionPhrases":["HELLO!"]}},
        "claude":{"id":"claude","attentionCount":0,"activeCount":0,
          "leftQuota":{"mode":"unavailable","label":"WEEK","valueText":"N/A","sampledAt":null},
          "rightQuota":{"mode":"unavailable","label":"MONTH","valueText":"N/A","sampledAt":null},
          "pet":{"assetId":"claude.pet.buddy.default","interactionPhrases":["HI!"]}}},
      "tasks":[],"notifications":[],"approval":null})JSON";
}

bool decodes(const std::string& json, vibecoding::WatchBridgeState& state)
{
    return vibecoding::decodeWatchDataSnapshot(
        reinterpret_cast<const uint8_t*>(json.data()), json.size(), state) ==
        vibecoding::SnapshotDecodeError::None;
}

}  // namespace

int main()
{
    using vibecoding::QuotaMode;
    using vibecoding::WatchBridgeState;

    // The rail the desktop now sends: seven shades, a month total and the reset
    // credits. A zero keeps the plain rail showing for a day with no usage.
    {
        WatchBridgeState state = {};
        assert(decodes(snapshotWithRightQuota(
            R"JSON({"mode":"daily","label":"7 DAYS","levels":[5,0,4,4,4,4,3],)JSON"
            R"JSON("valueText":"696M TOKENS","detailText":"0 RESETS",)JSON"
            R"JSON("sampledAt":"2026-08-21T09:00:00.000Z"})JSON"), state));
        const auto& right = state.providers[0].right_quota;
        assert(right.mode == QuotaMode::Daily);
        assert(right.daily_levels[0] == 5);
        assert(right.daily_levels[1] == 0);
        assert(right.daily_levels[6] == 3);
        assert(std::strcmp(right.value_text.data(), "696M TOKENS") == 0);
        assert(std::strcmp(right.detail_text.data(), "0 RESETS") == 0);
    }

    // A short, long or non-numeric level array must be refused rather than drawn
    // from uninitialised memory.
    for (const char* bad : {
        R"JSON({"mode":"daily","label":"7 DAYS","levels":[1,2,3],"valueText":"1 TOKENS","detailText":"0 RESETS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON",
        R"JSON({"mode":"daily","label":"7 DAYS","levels":[1,2,3,4,5,6,7,8],"valueText":"1 TOKENS","detailText":"0 RESETS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON",
        R"JSON({"mode":"daily","label":"7 DAYS","levels":[1,2,3,4,5,6,"x"],"valueText":"1 TOKENS","detailText":"0 RESETS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON",
        R"JSON({"mode":"daily","label":"7 DAYS","levels":[1,2,3,4,5,6,99],"valueText":"1 TOKENS","detailText":"0 RESETS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON",
        R"JSON({"mode":"daily","label":"7 DAYS","levels":[1,2,3,4,5,6,7],"valueText":"1 TOKENS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON",
    }) {
        WatchBridgeState state = {};
        assert(!decodes(snapshotWithRightQuota(bad), state));
    }

    // The modes that shipped before must keep decoding untouched.
    {
        WatchBridgeState state = {};
        assert(decodes(snapshotWithRightQuota(
            R"JSON({"mode":"counter","label":"MONTH","valueText":"88M TOKENS","sampledAt":"2026-08-21T09:00:00.000Z"})JSON"), state));
        assert(state.providers[0].right_quota.mode == QuotaMode::Counter);
    }

    std::printf("watch_quota_daily_test OK\n");
    return 0;
}
