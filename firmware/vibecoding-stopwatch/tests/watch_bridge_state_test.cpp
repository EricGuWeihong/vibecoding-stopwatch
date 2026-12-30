/*
 * Host-side contract test for the ESP32 snapshot decoder.
 * SPDX-License-Identifier: MIT
 */
#include "apps/app_vibe_coding/watch_bridge_state.h"

#include <cassert>
#include <cstring>
#include <string>

namespace {

std::string validSnapshot()
{
    return R"JSON({
      "protocolVersion":"0.2.0",
      "generatedAt":"2026-08-11T12:00:00.000Z",
      "controllerLeaseEpoch":7,
      "providers":{
        "codex":{"id":"codex","attentionCount":2,"activeCount":3,
          "leftQuota":{"mode":"remaining","label":"WEEK","remainingRatio":0.42,"valueText":"42% LEFT","sampledAt":"2026-08-11T12:00:00.000Z","resetsAt":"2026-08-17T04:00:00.000Z","resetText":"RESETS AUG 17"},
          "rightQuota":{"mode":"counter","label":"MONTH","valueText":"88M TOKENS","sampledAt":"2026-08-11T12:00:00.000Z"},
          "pet":{"assetId":"codex.pet.redpanda","interactionPhrases":["HELLO!","LET'S BUILD!"]}},
        "claude":{"id":"claude","attentionCount":1,"activeCount":1,
          "leftQuota":{"mode":"unavailable","label":"WEEK","valueText":"N/A","sampledAt":null},
          "rightQuota":{"mode":"unavailable","label":"MONTH","valueText":"N/A","sampledAt":null},
          "pet":{"assetId":"claude.buddy.default","interactionPhrases":["READY!"]}},
        "dsh":{"id":"dsh","attentionCount":0,"activeCount":1,
          "leftQuota":{"mode":"unavailable","label":"WEEK","valueText":"N/A","sampledAt":null},
          "rightQuota":{"mode":"unavailable","label":"MONTH","valueText":"N/A","sampledAt":null},
          "pet":{"assetId":"codex.pet.default","interactionPhrases":["DSH READY!"]}}
      },
      "tasks":[{"id":"task-1","hostId":"mac","provider":"codex","sessionId":"thread-1","title":"Live snapshot","status":"running","updatedAt":"2026-08-11T12:00:00.000Z"},{"id":"dsh:session-5e551011-0000-4000-8000-000000000001","hostId":"pc","provider":"dsh","sessionId":"session-5e551011-0000-4000-8000-000000000001","title":"DSH task","status":"done","updatedAt":"2026-08-11T11:58:00.000Z"}],
      "notifications":[{"id":"notice-1","hostId":"pc","provider":"claude","sessionId":"session-1","title":"Network access","action":"rejected","occurredAt":"2026-08-11T11:59:00.000Z","timeText":"19:59"}],
      "approval":{"requestId":"approval-1","provider":"codex","hostId":"mac","sessionId":"thread-1","turnId":"turn-1","title":"Run tests","detail":"Execute test suite","allowApproveAll":true},
      "inputTargets":["window","dsh"]
    })JSON";
}

std::string legacySnapshot()
{
    std::string legacy = validSnapshot();
    legacy.replace(legacy.find("\"protocolVersion\":\"0.2.0\""),
                   std::strlen("\"protocolVersion\":\"0.2.0\""),
                   "\"protocolVersion\":\"0.1.0\"");
    const std::size_t dshProviderStart = legacy.find(",\n        \"dsh\":");
    const std::size_t dshProviderEnd = legacy.find("\n      },", dshProviderStart);
    legacy.erase(dshProviderStart, dshProviderEnd - dshProviderStart);
    const std::string dshTask = ",{\"id\":\"dsh:session-5e551011-0000-4000-8000-000000000001\",\"hostId\":\"pc\",\"provider\":\"dsh\",\"sessionId\":\"session-5e551011-0000-4000-8000-000000000001\",\"title\":\"DSH task\",\"status\":\"done\",\"updatedAt\":\"2026-08-11T11:58:00.000Z\"}";
    legacy.erase(legacy.find(dshTask), dshTask.size());
    legacy.replace(legacy.find("\"inputTargets\":[\"window\",\"dsh\"]"),
                   std::strlen("\"inputTargets\":[\"window\",\"dsh\"]"),
                   "\"inputTargets\":[\"window\"]");
    return legacy;
}

}  // namespace

int main()
{
    using namespace vibecoding;

    // This DTO is intentionally larger than both firmware task stacks. The firmware
    // must keep instances in long-lived storage rather than automatic stack frames.
    static_assert(sizeof(WatchBridgeState) > 16 * 1024);
    WatchBridgeState state;
    WatchBridgeState candidate;
    initializeOfflineWatchBridgeState(state);
    initializeOfflineWatchBridgeState(candidate);
    const std::string valid = validSnapshot();
    assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(valid.data()), valid.size(), candidate) ==
           SnapshotDecodeError::None);
    state = candidate;
    assert(state.has_verified_snapshot);
    assert(state.controller_lease_epoch == 7);
    assert(state.providers[0].attention_count == 2);
    assert(state.providers[0].active_count == 3);
    assert(state.providers[0].left_quota.mode == QuotaMode::Remaining);
    assert(state.providers[0].right_quota.mode == QuotaMode::Counter);
    // A provider that reports a reset renders it verbatim; one that does not
    // stays empty so the device never invents a date.
    assert(std::strcmp(state.providers[0].left_quota.reset_text.data(), "RESETS AUG 17") == 0);
    assert(state.providers[0].right_quota.reset_text[0] == '\0');
    assert(state.providers[1].left_quota.reset_text[0] == '\0');
    assert(state.providers[2].id == ProviderId::Dsh);
    assert(state.providers[2].active_count == 1);
    assert(state.input_target_dsh);
    assert(state.task_count == 2);
    assert(std::strcmp(state.tasks[0].session_id.data(), "thread-1") == 0);
    assert(state.tasks[1].provider == ProviderId::Dsh);
    assert(state.notification_count == 1);
    assert(state.notifications[0].provider == ProviderId::Claude);
    assert(state.approval.present);
    assert(std::strcmp(state.approval.host_id.data(), "mac") == 0);
    assert(std::strcmp(state.approval.session_id.data(), "thread-1") == 0);
    assert(state.approval.has_turn_id);
    assert(state.approval.allow_approve_all);

    {
        const std::string legacy = legacySnapshot();
        WatchBridgeState legacyState;
        initializeOfflineWatchBridgeState(legacyState);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(legacy.data()),
                                       legacy.size(), legacyState) == SnapshotDecodeError::None);
        assert(legacyState.providers[2].id == ProviderId::Dsh);
        assert(!legacyState.input_target_dsh);
    }
    {
        std::string legacyWithDshProvider = legacySnapshot();
        const std::string dshProvider = R"JSON(,
        "dsh":{"id":"dsh","attentionCount":0,"activeCount":1,
          "leftQuota":{"mode":"unavailable","label":"WEEK","valueText":"N/A","sampledAt":null},
          "rightQuota":{"mode":"unavailable","label":"MONTH","valueText":"N/A","sampledAt":null},
          "pet":{"assetId":"codex.pet.default","interactionPhrases":["DSH READY!"]}})JSON";
        legacyWithDshProvider.insert(legacyWithDshProvider.find("\n      },\n      \"tasks\""), dshProvider);
        WatchBridgeState rejected;
        initializeOfflineWatchBridgeState(rejected);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(legacyWithDshProvider.data()),
                                       legacyWithDshProvider.size(), rejected) == SnapshotDecodeError::InvalidField);
    }
    {
        std::string legacyWithDshInput = legacySnapshot();
        legacyWithDshInput.replace(legacyWithDshInput.find("\"inputTargets\":[\"window\"]"),
                                   std::strlen("\"inputTargets\":[\"window\"]"),
                                   "\"inputTargets\":[\"window\",\"dsh\"]");
        WatchBridgeState rejected;
        initializeOfflineWatchBridgeState(rejected);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(legacyWithDshInput.data()),
                                       legacyWithDshInput.size(), rejected) == SnapshotDecodeError::InvalidField);
    }

    const WatchBridgeState verified = state;
    for (const char* corruption : {"\"resetText\":\"\"", "\"resetText\":7", "\"resetText\":\"A\\r\\nB\""}) {
        std::string corrupted = valid;
        corrupted.replace(corrupted.find("\"resetText\":\"RESETS AUG 17\""),
                          std::strlen("\"resetText\":\"RESETS AUG 17\""), corruption);
        WatchBridgeState rejected;
        initializeOfflineWatchBridgeState(rejected);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(corrupted.data()),
                                       corrupted.size(), rejected) != SnapshotDecodeError::None);
    }
    {
        // Firmware flashed before resetText existed must keep decoding, and a
        // snapshot without the key must decode to an empty reset line.
        std::string withoutReset = valid;
        const std::string key = ",\"resetsAt\":\"2026-08-17T04:00:00.000Z\",\"resetText\":\"RESETS AUG 17\"";
        withoutReset.replace(withoutReset.find(key), key.size(), "");
        WatchBridgeState legacy;
        initializeOfflineWatchBridgeState(legacy);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(withoutReset.data()),
                                       withoutReset.size(), legacy) == SnapshotDecodeError::None);
        assert(legacy.providers[0].left_quota.reset_text[0] == '\0');
        assert(legacy.providers[0].left_quota.mode == QuotaMode::Remaining);
    }
    {
        // Spend rails add an optional tone (1..3). Absent means the provider colour.
        assert(state.providers[0].left_quota.tone == 0);
        const std::string anchor = "\"resetText\":\"RESETS AUG 17\"";
        std::string toned = valid;
        toned.replace(toned.find(anchor), anchor.size(), anchor + ",\"tone\":3");
        WatchBridgeState decoded;
        initializeOfflineWatchBridgeState(decoded);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(toned.data()),
                                       toned.size(), decoded) == SnapshotDecodeError::None);
        assert(decoded.providers[0].left_quota.tone == 3);
        for (const char* bad : {",\"tone\":0", ",\"tone\":4", ",\"tone\":\"red\"", ",\"tone\":1.5"}) {
            std::string corrupted = valid;
            corrupted.replace(corrupted.find(anchor), anchor.size(), anchor + bad);
            WatchBridgeState rejected;
            initializeOfflineWatchBridgeState(rejected);
            assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(corrupted.data()),
                                           corrupted.size(), rejected) != SnapshotDecodeError::None);
        }
    }
    std::string invalidRatio = valid;
    invalidRatio.replace(invalidRatio.find("0.42"), 4, "1.42");
    assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(invalidRatio.data()),
                                   invalidRatio.size(), candidate) == SnapshotDecodeError::InvalidField);
    assert(std::strcmp(state.generated_at.data(), verified.generated_at.data()) == 0);
    assert(state.providers[0].active_count == verified.providers[0].active_count);

    std::string oversized(kMaxSnapshotBytes + 1, 'x');
    assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(oversized.data()),
                                   oversized.size(), candidate) == SnapshotDecodeError::TooLarge);
    assert(state.task_count == verified.task_count);

    // ---- Additive attention fields --------------------------------------------
    // A snapshot from a Bridge that predates them decodes with none set.
    assert(state.tasks[0].attention_kind == AttentionKind::None);
    assert(state.tasks[1].attention_kind == AttentionKind::None);
    assert(!state.question.present);
    // updatedAt is kept as Unix seconds for the inbox's "5m" age.
    assert(state.tasks[0].updated_s == 1786449600U);
    assert(state.tasks[1].updated_s == 1786449480U);
    {
        const std::string taskAnchor = "\"title\":\"Live snapshot\",\"status\":\"running\"";
        const auto withKind = [&](const char* replacement) {
            std::string text = valid;
            text.replace(text.find(taskAnchor), taskAnchor.size(), replacement);
            WatchBridgeState decoded;
            initializeOfflineWatchBridgeState(decoded);
            assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(text.data()), text.size(), decoded) ==
                   SnapshotDecodeError::None);
            return decoded.tasks[0].attention_kind;
        };
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"approval\"") ==
               AttentionKind::Approval);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"question\"") ==
               AttentionKind::Question);
        // An older Bridge's "reply" reads as input.
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"reply\"") ==
               AttentionKind::Input);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"input\"") ==
               AttentionKind::Input);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"completed\"") ==
               AttentionKind::Completed);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"error\"") ==
               AttentionKind::Error);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"done\",\"attentionKind\":\"completed\"") ==
               AttentionKind::None);
        // Unknown, mistyped, or on a non-attention row: treated as absent, never rejected.
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":\"later\"") ==
               AttentionKind::None);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\",\"attentionKind\":7") ==
               AttentionKind::None);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"running\",\"attentionKind\":\"reply\"") ==
               AttentionKind::None);
        assert(withKind("\"title\":\"Live snapshot\",\"status\":\"attention\"") == AttentionKind::None);
    }
    const std::string inputAnchor = ",\n      \"inputTargets\"";
    const auto withQuestion = [&](const std::string& question, WatchBridgeState& decoded) {
        std::string text = valid;
        text.insert(text.find(inputAnchor), ",\n      \"question\":" + question);
        initializeOfflineWatchBridgeState(decoded);
        return decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(text.data()), text.size(), decoded);
    };
    const std::string goodQuestion = R"JSON({"requestId":"q-req-1","provider":"dsh","hostId":"pc","sessionId":"session-9","title":"会话标题","answerable":true,"items":[{"id":"q1","text":"选哪个？","header":"方案","multi":false,"options":["选项A","选项B"],"defaults":[1]},{"id":"q2","text":"多选","multi":true,"options":["一","二","三","四"],"defaults":[0,2]}]})JSON";
    {
        WatchBridgeState decoded;
        assert(withQuestion(goodQuestion, decoded) == SnapshotDecodeError::None);
        const QuestionPrompt& q = decoded.question;
        assert(q.present && q.answerable);
        assert(q.provider == ProviderId::Dsh);
        assert(std::strcmp(q.request_id.data(), "q-req-1") == 0);
        assert(std::strcmp(q.host_id.data(), "pc") == 0);
        assert(std::strcmp(q.session_id.data(), "session-9") == 0);
        assert(std::strcmp(q.title.data(), "会话标题") == 0);
        assert(q.item_count == 2);
        assert(std::strcmp(q.items[0].text.data(), "选哪个？") == 0);
        assert(std::strcmp(q.items[0].header.data(), "方案") == 0);
        assert(!q.items[0].multi && q.items[0].option_count == 2 && q.items[0].default_mask == 0x2);
        assert(std::strcmp(q.items[0].options[1].data(), "选项B") == 0);
        assert(q.items[1].multi && q.items[1].option_count == 4 && q.items[1].default_mask == 0x5);
        assert(q.items[1].header[0] == '\0');
        // Everything else decodes exactly as without the field.
        assert(decoded.task_count == state.task_count && decoded.approval.present);
    }
    {
        WatchBridgeState decoded;
        assert(withQuestion(R"JSON({"requestId":"q-req-2","provider":"codex","hostId":"mac","sessionId":"thread-1","title":"T","answerable":false})JSON",
                            decoded) == SnapshotDecodeError::None);
        assert(decoded.question.present && !decoded.question.answerable && decoded.question.item_count == 0);
    }
    {
        // Lenient extras: bad defaults are ignored, a single choice keeps its
        // first default, and an unusable header is dropped on its own.
        WatchBridgeState decoded;
        assert(withQuestion(R"JSON({"requestId":"r","provider":"codex","hostId":"mac","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","header":"","options":["a","b","c"],"defaults":[9,"x",2,0]}]})JSON",
                            decoded) == SnapshotDecodeError::None);
        assert(decoded.question.present && decoded.question.items[0].default_mask == 0x4);
        assert(decoded.question.items[0].header[0] == '\0');
        assert(decoded.question.items[0].detail[0] == '\0');
    }
    {
        // The widened limits: text and detail up to 480 bytes, header 48,
        // options 96 - all exactly at the limit decode whole.
        const std::string text480(480, 't');
        const std::string detail480(480, 'd');
        const std::string header48(48, 'h');
        const std::string option96(96, 'o');
        const std::string atLimit = R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":")JSON" +
            text480 + R"JSON(","detail":")JSON" + detail480 + R"JSON(","header":")JSON" + header48 +
            R"JSON(","options":[")JSON" + option96 + R"JSON(","b"]}]})JSON";
        WatchBridgeState decoded;
        assert(withQuestion(atLimit, decoded) == SnapshotDecodeError::None);
        const QuestionItem& item = decoded.question.items[0];
        assert(decoded.question.present && decoded.question.item_count == 1);
        assert(std::strlen(item.text.data()) == 480 && std::strlen(item.detail.data()) == 480);
        assert(std::strlen(item.header.data()) == 48 && std::strlen(item.options[0].data()) == 96);
        assert(std::strcmp(item.options[1].data(), "b") == 0 && item.option_count == 2);

        // An over-long or mistyped detail/header is dropped on its own; the
        // question itself still stands.
        const std::string tooLong = R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","detail":")JSON" +
            std::string(481, 'd') + R"JSON(","header":")JSON" + std::string(49, 'h') +
            R"JSON(","options":["a"]},{"text":"Q2","detail":7,"options":["a"]},{"text":"Q3","detail":"","options":["a"]},{"text":"Q4","detail":"计划：先改 A 再改 B","options":["a"]}]})JSON";
        assert(withQuestion(tooLong, decoded) == SnapshotDecodeError::None);
        assert(decoded.question.present && decoded.question.item_count == 4);
        assert(decoded.question.items[0].detail[0] == '\0' && decoded.question.items[0].header[0] == '\0');
        assert(std::strcmp(decoded.question.items[0].text.data(), "Q") == 0);
        assert(decoded.question.items[1].detail[0] == '\0');
        assert(decoded.question.items[2].detail[0] == '\0');
        assert(std::strcmp(decoded.question.items[3].detail.data(), "计划：先改 A 再改 B") == 0);
    }
    {
        // A malformed question is skipped: the snapshot still decodes, byte for
        // byte the same as one that never carried the field.
        WatchBridgeState baseline;
        initializeOfflineWatchBridgeState(baseline);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(valid.data()), valid.size(), baseline) ==
               SnapshotDecodeError::None);
        const char* malformed[] = {
            "7",
            "\"text\"",
            "[]",
            "null",
            R"JSON({"provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":false})JSON",
            R"JSON({"requestId":"r","provider":"nope","hostId":"pc","sessionId":"s","title":"T","answerable":false})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T"})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","options":[]}]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","options":["a","b","c","d","e"]}]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"","options":["a"]}]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","multi":"yes","options":["a"]}]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","options":["a",3]}]})JSON",
            R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","options":["a"]},{"text":"Q","options":["a"]},{"text":"Q","options":["a"]},{"text":"Q","options":["a"]},{"text":"Q","options":["a"]}]})JSON",
        };
        for (const char* question : malformed) {
            WatchBridgeState decoded;
            assert(withQuestion(question, decoded) == SnapshotDecodeError::None);
            assert(!decoded.question.present);
            assert(std::memcmp(&decoded, &baseline, sizeof(baseline)) == 0);
        }
        // Over-long option (97 bytes) or question text (481 bytes) is malformed too.
        std::string longOption = R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":"Q","options":[")JSON";
        longOption += std::string(97, 'x') + "\"]}]}";
        WatchBridgeState decoded;
        assert(withQuestion(longOption, decoded) == SnapshotDecodeError::None);
        assert(!decoded.question.present);
        std::string longText = R"JSON({"requestId":"r","provider":"dsh","hostId":"pc","sessionId":"s","title":"T","answerable":true,"items":[{"text":")JSON";
        longText += std::string(481, 'x') + R"JSON(","options":["a"]}]})JSON";
        assert(withQuestion(longText, decoded) == SnapshotDecodeError::None);
        assert(!decoded.question.present);
        // A legacy (0.1.0) snapshot cannot name DSH; the question alone is dropped.
        std::string legacy = legacySnapshot();
        legacy.insert(legacy.find(",\n      \"inputTargets\""), ",\n      \"question\":" + goodQuestion);
        WatchBridgeState legacyState;
        initializeOfflineWatchBridgeState(legacyState);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(legacy.data()), legacy.size(),
                                       legacyState) == SnapshotDecodeError::None);
        assert(!legacyState.question.present);
    }

    std::string missingApprovalHost = valid;
    missingApprovalHost.replace(missingApprovalHost.find("\"hostId\":\"mac\",\"sessionId\":\"thread-1\",\"turnId\""),
                                std::strlen("\"hostId\":\"mac\","), "");
    assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(missingApprovalHost.data()),
                                   missingApprovalHost.size(), candidate) == SnapshotDecodeError::InvalidField);
    assert(std::strcmp(state.approval.host_id.data(), verified.approval.host_id.data()) == 0);

    // Pet phrases. parsePet used to append to the phrase_count the offline state
    // starts with (1): a full list of eight wrote its last phrase one slot past
    // the array - over phrase_count and into the next provider - and every
    // shorter list kept the offline phrase at index 0.
    {
        const std::string twoPhrases = "\"interactionPhrases\":[\"HELLO!\",\"LET'S BUILD!\"]";
        const auto withCodexPhrases = [&](const std::string& phrases) {
            std::string snapshot = valid;
            snapshot.replace(snapshot.find(twoPhrases), twoPhrases.size(), "\"interactionPhrases\":" + phrases);
            return snapshot;
        };
        WatchBridgeState decoded;
        initializeOfflineWatchBridgeState(decoded);
        assert(decoded.providers[0].pet.phrase_count == 1);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(valid.data()), valid.size(), decoded) ==
               SnapshotDecodeError::None);
        assert(decoded.providers[0].pet.phrase_count == 2);
        assert(std::strcmp(decoded.providers[0].pet.phrases[0].data(), "HELLO!") == 0);
        assert(std::strcmp(decoded.providers[0].pet.phrases[1].data(), "LET'S BUILD!") == 0);
        assert(decoded.providers[0].pet.phrases[2][0] == '\0');
        assert(decoded.providers[1].pet.phrase_count == 1);
        assert(std::strcmp(decoded.providers[1].pet.phrases[0].data(), "READY!") == 0);

        const std::string eight = withCodexPhrases(
            "[\"P1\",\"P2\",\"P3\",\"P4\",\"P5\",\"P6\",\"P7\",\"P8\"]");
        initializeOfflineWatchBridgeState(decoded);
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(eight.data()), eight.size(), decoded) ==
               SnapshotDecodeError::None);
        const PetProfile& pet = decoded.providers[0].pet;
        assert(pet.phrase_count == kMaxPetPhrases);
        for (std::size_t index = 0; index < kMaxPetPhrases; ++index) {
            const std::string expected = "P" + std::to_string(index + 1);
            assert(expected == pet.phrases[index].data());
        }
        // Nothing beyond the array was touched: the next provider is intact.
        assert(decoded.providers[1].id == ProviderId::Claude);
        assert(decoded.providers[1].pet.phrase_count == 1);
        assert(std::strcmp(decoded.providers[1].pet.asset_id.data(), "claude.buddy.default") == 0);

        // Decoding a shorter list into storage that held a longer one leaves no
        // stale phrase behind for `index % phrase_count` to reach later.
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(valid.data()), valid.size(), decoded) ==
               SnapshotDecodeError::None);
        assert(decoded.providers[0].pet.phrase_count == 2);

        const std::string nine = withCodexPhrases(
            "[\"P1\",\"P2\",\"P3\",\"P4\",\"P5\",\"P6\",\"P7\",\"P8\",\"P9\"]");
        const std::string none = withCodexPhrases("[]");
        const std::string notText = withCodexPhrases("[\"P1\",2]");
        for (const std::string* rejected : {&nine, &none, &notText}) {
            initializeOfflineWatchBridgeState(decoded);
            assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(rejected->data()), rejected->size(),
                                           decoded) == SnapshotDecodeError::InvalidField);
            assert(decoded.providers[0].pet.phrase_count <= kMaxPetPhrases);
        }
    }

    {
        // Bridge capabilities: additive and lenient; only a listed "notice.read" counts.
        WatchBridgeState decoded;
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(valid.data()), valid.size(), decoded) ==
               SnapshotDecodeError::None);
        assert(!decoded.bridge_notice_read);
        std::string withCapabilities = valid;
        withCapabilities.insert(withCapabilities.find("\"protocolVersion\""),
                                "\"bridgeCapabilities\":[42,\"doorbell\",\"notice.read\"],");
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(withCapabilities.data()),
                                       withCapabilities.size(), decoded) == SnapshotDecodeError::None);
        assert(decoded.bridge_notice_read);
        std::string malformed = valid;
        malformed.insert(malformed.find("\"protocolVersion\""), "\"bridgeCapabilities\":\"notice.read\",");
        assert(decodeWatchDataSnapshot(reinterpret_cast<const uint8_t*>(malformed.data()), malformed.size(),
                                       decoded) == SnapshotDecodeError::None);
        assert(!decoded.bridge_notice_read);
    }

    return 0;
}
