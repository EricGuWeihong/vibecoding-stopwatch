/*
 * SPDX-License-Identifier: MIT
 */
#include "watch_bridge_state.h"
#include "watch_iso_time.h"

#include <ArduinoJson.h>
#include <algorithm>
#include <cmath>
#include <cstring>
#include <type_traits>

namespace vibecoding {
namespace {

template <std::size_t N>
bool copyRequiredText(JsonVariantConst value, std::array<char, N>& destination)
{
    if (!value.is<const char*>()) {
        return false;
    }
    const char* source = value.as<const char*>();
    if (!source) {
        return false;
    }
    const std::size_t length = std::strlen(source);
    if (length == 0 || length >= N || std::strpbrk(source, "\r\n") != nullptr) {
        return false;
    }
    std::copy_n(source, length + 1, destination.begin());
    return true;
}

bool parseProviderId(JsonVariantConst value, ProviderId& output)
{
    if (!value.is<const char*>()) {
        return false;
    }
    const char* text = value.as<const char*>();
    if (std::strcmp(text, "codex") == 0) {
        output = ProviderId::Codex;
        return true;
    }
    if (std::strcmp(text, "claude") == 0) {
        output = ProviderId::Claude;
        return true;
    }
    if (std::strcmp(text, "dsh") == 0) {
        output = ProviderId::Dsh;
        return true;
    }
    return false;
}

bool parseCount(JsonVariantConst value, uint16_t& output)
{
    if (!value.is<uint32_t>()) {
        return false;
    }
    const uint32_t count = value.as<uint32_t>();
    if (count > UINT16_MAX) {
        return false;
    }
    output = static_cast<uint16_t>(count);
    return true;
}

// An absent key is the documented "provider reported no reset" case and stays
// empty. A present but malformed key is a protocol violation and is rejected.
template <std::size_t N>
bool copyOptionalText(JsonVariantConst value, std::array<char, N>& destination)
{
    if (value.isNull()) {
        return true;
    }
    return copyRequiredText(value, destination);
}

bool parseQuota(JsonVariantConst value, QuotaArc& output)
{
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["label"], output.label) ||
        !copyRequiredText(object["valueText"], output.value_text) ||
        !copyOptionalText(object["resetText"], output.reset_text) ||
        !object["mode"].is<const char*>()) {
        return false;
    }
    output.tone = 0;
    if (!object["tone"].isNull()) {
        if (!object["tone"].is<uint32_t>() || object["tone"].as<uint32_t>() < 1 || object["tone"].as<uint32_t>() > 3) {
            return false;
        }
        output.tone = static_cast<uint8_t>(object["tone"].as<uint32_t>());
    }

    const char* mode = object["mode"].as<const char*>();
    std::array<char, 65> sampled_at = {};
    if (std::strcmp(mode, "remaining") == 0) {
        if (!object["remainingRatio"].is<float>()) {
            return false;
        }
        const float ratio = object["remainingRatio"].as<float>();
        if (!std::isfinite(ratio) || ratio < 0.0F || ratio > 1.0F ||
            !copyRequiredText(object["sampledAt"], sampled_at)) {
            return false;
        }
        output.mode = QuotaMode::Remaining;
        output.remaining_ratio = ratio;
        return true;
    }
    if (std::strcmp(mode, "counter") == 0) {
        if (!copyRequiredText(object["sampledAt"], sampled_at)) {
            return false;
        }
        output.mode = QuotaMode::Counter;
        output.remaining_ratio = 0.0F;
        return true;
    }
    if (std::strcmp(mode, "daily") == 0) {
        JsonArrayConst levels = object["levels"].as<JsonArrayConst>();
        if (levels.isNull() || levels.size() != kQuotaDailyLevels ||
            !copyRequiredText(object["detailText"], output.detail_text) ||
            !copyRequiredText(object["sampledAt"], sampled_at)) {
            return false;
        }
        std::size_t index = 0;
        for (JsonVariantConst level : levels) {
            if (!level.is<uint32_t>()) {
                return false;
            }
            const uint32_t shade = level.as<uint32_t>();
            if (shade > 9) {
                return false;
            }
            output.daily_levels[index++] = static_cast<uint8_t>(shade);
        }
        output.mode = QuotaMode::Daily;
        output.remaining_ratio = 0.0F;
        return true;
    }
    if (std::strcmp(mode, "unavailable") == 0) {
        if (!object["sampledAt"].isNull()) {
            return false;
        }
        output.mode = QuotaMode::Unavailable;
        output.remaining_ratio = 0.0F;
        return true;
    }
    return false;
}

bool parsePet(JsonVariantConst value, PetProfile& output)
{
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["assetId"], output.asset_id) ||
        !object["interactionPhrases"].is<JsonArrayConst>()) {
        return false;
    }
    const JsonArrayConst phrases = object["interactionPhrases"].as<JsonArrayConst>();
    if (phrases.size() == 0 || phrases.size() > kMaxPetPhrases) {
        return false;
    }
    // The output arrives pre-filled with one offline phrase and phrase_count 1
    // (initializeOfflineWatchBridgeState). Appending to that count wrote a full
    // list of eight one slot past the array - into phrase_count itself and
    // whatever follows - and left the offline phrase at index 0 of every
    // shorter list. Start from an empty list and bound every write.
    output.phrases = {};
    output.phrase_count = 0;
    for (JsonVariantConst phrase : phrases) {
        if (output.phrase_count >= kMaxPetPhrases ||
            !copyRequiredText(phrase, output.phrases[output.phrase_count])) {
            return false;
        }
        ++output.phrase_count;
    }
    return true;
}

bool parseProvider(JsonVariantConst value, ProviderId expected, ProviderSummary& output)
{
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!parseProviderId(object["id"], output.id) || output.id != expected ||
        !parseCount(object["attentionCount"], output.attention_count) ||
        !parseCount(object["activeCount"], output.active_count) ||
        !parseQuota(object["leftQuota"], output.left_quota) ||
        !parseQuota(object["rightQuota"], output.right_quota) ||
        !parsePet(object["pet"], output.pet)) {
        return false;
    }
    return true;
}

bool parseTask(JsonVariantConst value, TaskRow& output)
{
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["id"], output.id) ||
        !copyRequiredText(object["hostId"], output.host_id) ||
        !parseProviderId(object["provider"], output.provider) ||
        !copyRequiredText(object["sessionId"], output.session_id) ||
        !copyRequiredText(object["title"], output.title) ||
        !object["status"].is<const char*>()) {
        return false;
    }
    const char* status = object["status"].as<const char*>();
    if (std::strcmp(status, "attention") == 0) {
        output.status = TaskStatus::Attention;
    } else if (std::strcmp(status, "running") == 0) {
        output.status = TaskStatus::Running;
    } else if (std::strcmp(status, "done") == 0) {
        output.status = TaskStatus::Done;
    } else {
        return false;
    }
    // Optional and lenient: absent, mistyped or unknown all mean "no kind", so
    // a newer Bridge vocabulary can never get a whole snapshot rejected.
    output.attention_kind = AttentionKind::None;
    if (output.status == TaskStatus::Attention && object["attentionKind"].is<const char*>()) {
        const char* kind = object["attentionKind"].as<const char*>();
        if (std::strcmp(kind, "approval") == 0) output.attention_kind = AttentionKind::Approval;
        else if (std::strcmp(kind, "question") == 0) output.attention_kind = AttentionKind::Question;
        // An older Bridge's word for a turn handed back: shown as input.
        else if (std::strcmp(kind, "input") == 0 || std::strcmp(kind, "reply") == 0) {
            output.attention_kind = AttentionKind::Input;
        }
        else if (std::strcmp(kind, "completed") == 0) output.attention_kind = AttentionKind::Completed;
        else if (std::strcmp(kind, "error") == 0) output.attention_kind = AttentionKind::Error;
    }
    std::array<char, 65> updated_at = {};
    if (!copyRequiredText(object["updatedAt"], updated_at)) return false;
    // Only feeds the inbox's "5m" age: an unreadable stamp leaves it unknown.
    int64_t updated = 0;
    output.updated_s = parseIsoSeconds(updated_at.data(), updated) && updated > 0 && updated <= 0xFFFFFFFFLL
                           ? static_cast<uint32_t>(updated) : 0;
    return true;
}

bool parseNotification(JsonVariantConst value, NotificationRow& output)
{
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["id"], output.id) ||
        !copyRequiredText(object["hostId"], output.host_id) ||
        !parseProviderId(object["provider"], output.provider) ||
        !copyRequiredText(object["sessionId"], output.session_id) ||
        !copyRequiredText(object["title"], output.title) ||
        !copyRequiredText(object["timeText"], output.time_text) ||
        !object["action"].is<const char*>()) {
        return false;
    }
    const char* action = object["action"].as<const char*>();
    if (std::strcmp(action, "approved") == 0) {
        output.action = NotificationAction::Approved;
    } else if (std::strcmp(action, "approved_all") == 0) {
        output.action = NotificationAction::ApprovedAll;
    } else if (std::strcmp(action, "rejected") == 0) {
        output.action = NotificationAction::Rejected;
    } else if (std::strcmp(action, "interrupted") == 0) {
        output.action = NotificationAction::Interrupted;
    } else {
        return false;
    }
    std::array<char, 65> occurred_at = {};
    return copyRequiredText(object["occurredAt"], occurred_at);
}

bool parseApproval(JsonVariantConst value, ApprovalPrompt& output)
{
    if (value.isNull()) {
        return true;
    }
    if (!value.is<JsonObjectConst>()) {
        return false;
    }
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["requestId"], output.request_id) ||
        !parseProviderId(object["provider"], output.provider) ||
        !copyRequiredText(object["hostId"], output.host_id) ||
        !copyRequiredText(object["sessionId"], output.session_id) ||
        !copyRequiredText(object["title"], output.title) ||
        !copyRequiredText(object["detail"], output.detail) ||
        !object["allowApproveAll"].is<bool>()) {
        return false;
    }
    if (!object["turnId"].isNull()) {
        if (!copyRequiredText(object["turnId"], output.turn_id)) {
            return false;
        }
        output.has_turn_id = true;
    }
    output.allow_approve_all = object["allowApproveAll"].as<bool>();
    output.present = true;
    return true;
}

bool parseQuestionItem(JsonVariantConst value, QuestionItem& output)
{
    if (!value.is<JsonObjectConst>()) return false;
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["text"], output.text)) return false;
    // The heading is decoration: one that cannot be shown is dropped on its own.
    if (!copyOptionalText(object["header"], output.header)) output.header = {};
    // So is the detail: an unusable one is dropped, the question still stands.
    if (!copyOptionalText(object["detail"], output.detail)) output.detail = {};
    if (!object["multi"].isNull()) {
        if (!object["multi"].is<bool>()) return false;
        output.multi = object["multi"].as<bool>();
    }
    if (!object["options"].is<JsonArrayConst>()) return false;
    const JsonArrayConst options = object["options"].as<JsonArrayConst>();
    if (options.size() == 0 || options.size() > kMaxQuestionOptions) return false;
    for (JsonVariantConst option : options) {
        if (!copyRequiredText(option, output.options[output.option_count])) return false;
        ++output.option_count;
    }
    // Defaults only preselect rows, so unusable entries are ignored rather than
    // costing the wearer the whole question. A single-choice keeps the first.
    output.default_mask = 0;
    if (object["defaults"].is<JsonArrayConst>()) {
        for (JsonVariantConst entry : object["defaults"].as<JsonArrayConst>()) {
            if (!entry.is<uint32_t>() || entry.as<uint32_t>() >= output.option_count) continue;
            const uint8_t bit = static_cast<uint8_t>(1U << entry.as<uint32_t>());
            if (!output.multi && output.default_mask != 0) break;
            output.default_mask = static_cast<uint8_t>(output.default_mask | bit);
        }
    }
    return true;
}

bool parseQuestion(JsonVariantConst value, bool legacy, QuestionPrompt& output)
{
    if (!value.is<JsonObjectConst>()) return false;
    const JsonObjectConst object = value.as<JsonObjectConst>();
    if (!copyRequiredText(object["requestId"], output.request_id) ||
        !parseProviderId(object["provider"], output.provider) ||
        !copyRequiredText(object["hostId"], output.host_id) ||
        !copyRequiredText(object["sessionId"], output.session_id) ||
        !copyRequiredText(object["title"], output.title) ||
        !object["answerable"].is<bool>() ||
        (legacy && output.provider == ProviderId::Dsh)) {
        return false;
    }
    output.answerable = object["answerable"].as<bool>();
    if (output.answerable) {
        if (!object["items"].is<JsonArrayConst>()) return false;
        const JsonArrayConst items = object["items"].as<JsonArrayConst>();
        if (items.size() == 0 || items.size() > kMaxQuestionItems) return false;
        for (JsonVariantConst item : items) {
            if (!parseQuestionItem(item, output.items[output.item_count])) return false;
            ++output.item_count;
        }
    }
    output.present = true;
    return true;
}

}  // namespace

void initializeOfflineWatchBridgeState(WatchBridgeState& state)
{
    static_assert(std::is_trivially_copyable_v<WatchBridgeState>);
    std::memset(&state, 0, sizeof(state));
    state.providers[0].id = ProviderId::Codex;
    state.providers[1].id = ProviderId::Claude;
    state.providers[2].id = ProviderId::Dsh;
    state.providers[0].left_quota.mode = QuotaMode::Unavailable;
    state.providers[0].right_quota.mode = QuotaMode::Unavailable;
    std::strcpy(state.providers[0].left_quota.label.data(), "WEEK");
    std::strcpy(state.providers[0].left_quota.value_text.data(), "N/A");
    std::strcpy(state.providers[0].right_quota.label.data(), "MONTH");
    std::strcpy(state.providers[0].right_quota.value_text.data(), "N/A");
    std::strcpy(state.providers[0].pet.asset_id.data(), "codex.pet.redpanda");
    std::strcpy(state.providers[0].pet.phrases[0].data(), "READY TO CODE!");
    state.providers[0].pet.phrase_count = 1;
    state.providers[1].left_quota = state.providers[0].left_quota;
    state.providers[1].right_quota = state.providers[0].right_quota;
    state.providers[1].left_quota.label = {};
    state.providers[1].right_quota.label = {};
    std::strcpy(state.providers[1].left_quota.label.data(), "WEEK");
    std::strcpy(state.providers[1].right_quota.label.data(), "MONTH");
    std::strcpy(state.providers[1].pet.asset_id.data(), "claude.buddy.default");
    std::strcpy(state.providers[1].pet.phrases[0].data(), "READY!");
    state.providers[1].pet.phrase_count = 1;
    state.providers[2].left_quota = state.providers[0].left_quota;
    state.providers[2].right_quota = state.providers[0].right_quota;
    state.providers[2].left_quota.label = {};
    state.providers[2].right_quota.label = {};
    std::strcpy(state.providers[2].left_quota.label.data(), "WEEK");
    std::strcpy(state.providers[2].right_quota.label.data(), "MONTH");
    std::strcpy(state.providers[2].pet.asset_id.data(), "dsh.pet.whale");
    std::strcpy(state.providers[2].pet.phrases[0].data(), "DSH READY!");
    state.providers[2].pet.phrase_count = 1;
}

SnapshotDecodeError decodeWatchDataSnapshot(const uint8_t* bytes, std::size_t length,
                                             WatchBridgeState& output)
{
    if (!bytes || length == 0) {
        return SnapshotDecodeError::Empty;
    }
    if (length > kMaxSnapshotBytes) {
        return SnapshotDecodeError::TooLarge;
    }

    JsonDocument document;
    const DeserializationError error = deserializeJson(document, bytes, length);
    if (error || document.overflowed() || !document.is<JsonObjectConst>()) {
        return SnapshotDecodeError::InvalidJson;
    }
    const JsonObjectConst root = document.as<JsonObjectConst>();
    if (!root["protocolVersion"].is<const char*>()) {
        return SnapshotDecodeError::UnsupportedVersion;
    }
    const char* protocolVersion = root["protocolVersion"].as<const char*>();
    const bool legacy = std::strcmp(protocolVersion, kLegacySnapshotProtocolVersion) == 0;
    if (!legacy && std::strcmp(protocolVersion, kSnapshotProtocolVersion) != 0) {
        return SnapshotDecodeError::UnsupportedVersion;
    }

    initializeOfflineWatchBridgeState(output);
    if (!copyRequiredText(root["generatedAt"], output.generated_at) ||
        !root["controllerLeaseEpoch"].is<uint32_t>() ||
        !root["providers"].is<JsonObjectConst>()) {
        return SnapshotDecodeError::InvalidField;
    }
    output.controller_lease_epoch = root["controllerLeaseEpoch"].as<uint32_t>();
    const JsonObjectConst providers = root["providers"].as<JsonObjectConst>();
    if (legacy && !providers["dsh"].isNull()) {
        return SnapshotDecodeError::InvalidField;
    }
    if (!parseProvider(providers["codex"], ProviderId::Codex, output.providers[0]) ||
        !parseProvider(providers["claude"], ProviderId::Claude, output.providers[1]) ||
        (!legacy && !parseProvider(providers["dsh"], ProviderId::Dsh, output.providers[2])) ||
        !root["tasks"].is<JsonArrayConst>() ||
        !root["notifications"].is<JsonArrayConst>()) {
        return SnapshotDecodeError::InvalidField;
    }

    const JsonArrayConst tasks = root["tasks"].as<JsonArrayConst>();
    const JsonArrayConst notifications = root["notifications"].as<JsonArrayConst>();
    if (tasks.size() > kMaxTasks || notifications.size() > kMaxNotifications) {
        return SnapshotDecodeError::TooManyRows;
    }
    for (JsonVariantConst task : tasks) {
        if (!parseTask(task, output.tasks[output.task_count])) {
            return SnapshotDecodeError::InvalidField;
        }
        if (legacy && output.tasks[output.task_count].provider == ProviderId::Dsh) {
            return SnapshotDecodeError::InvalidField;
        }
        ++output.task_count;
    }
    for (JsonVariantConst notification : notifications) {
        if (!parseNotification(notification, output.notifications[output.notification_count])) {
            return SnapshotDecodeError::InvalidField;
        }
        if (legacy && output.notifications[output.notification_count].provider == ProviderId::Dsh) {
            return SnapshotDecodeError::InvalidField;
        }
        ++output.notification_count;
    }
    if (!parseApproval(root["approval"], output.approval)) {
        return SnapshotDecodeError::InvalidField;
    }
    if (legacy && output.approval.present && output.approval.provider == ProviderId::Dsh) {
        return SnapshotDecodeError::InvalidField;
    }
    // Optional and additive. Absent on an older Bridge; a malformed object is
    // skipped on its own so a bad question never costs the wearer every task.
    // memset, not `= {}`: the prompt is kilobytes and a temporary would land on
    // the receiver task's stack.
    std::memset(&output.question, 0, sizeof(output.question));
    if (!root["question"].isNull() && !parseQuestion(root["question"], legacy, output.question)) {
        std::memset(&output.question, 0, sizeof(output.question));
    }
    // Absent on an older Bridge and on platforms without an input helper. Both
    // fields are cleared together so a half-populated window can never be shown
    // as a send target.
    output.active_window_app = {};
    output.active_window_bundle_id = {};
    output.active_window_host_id = {};
    JsonVariantConst activeWindow = root["activeWindow"];
    if (activeWindow.is<JsonObjectConst>()) {
        if (!copyOptionalText(activeWindow["app"], output.active_window_app) ||
            !copyOptionalText(activeWindow["bundleId"], output.active_window_bundle_id) ||
            !copyOptionalText(activeWindow["hostId"], output.active_window_host_id)) {
            return SnapshotDecodeError::InvalidField;
        }
        if (output.active_window_app[0] == '\0' || output.active_window_bundle_id[0] == '\0' ||
            output.active_window_host_id[0] == '\0') {
            output.active_window_app = {};
            output.active_window_bundle_id = {};
            output.active_window_host_id = {};
        }
    }
    // Absent means "unknown", which must keep the previous behaviour of trusting
    // session targets: a Bridge that predates the field can still deliver to them,
    // and silently refusing would remove a working path.
    output.input_target_codex = true;
    output.input_target_claude = true;
    output.input_target_dsh = false;
    output.input_target_window = false;
    JsonVariantConst inputTargets = root["inputTargets"];
    if (inputTargets.is<JsonArrayConst>()) {
        output.input_target_codex = false;
        output.input_target_claude = false;
        output.input_target_dsh = false;
        for (JsonVariantConst entry : inputTargets.as<JsonArrayConst>()) {
            const char* name = entry.is<const char*>() ? entry.as<const char*>() : nullptr;
            if (name == nullptr) continue;
            if (std::strcmp(name, "codex") == 0) output.input_target_codex = true;
            else if (std::strcmp(name, "claude") == 0) output.input_target_claude = true;
            else if (std::strcmp(name, "dsh") == 0) {
                if (legacy) return SnapshotDecodeError::InvalidField;
                output.input_target_dsh = true;
            }
            else if (std::strcmp(name, "window") == 0) output.input_target_window = true;
        }
    }
    // Optional and lenient: absent or malformed means "not supported".
    output.bridge_notice_read = false;
    JsonVariantConst bridgeCapabilities = root["bridgeCapabilities"];
    if (bridgeCapabilities.is<JsonArrayConst>()) {
        for (JsonVariantConst entry : bridgeCapabilities.as<JsonArrayConst>()) {
            const char* name = entry.is<const char*>() ? entry.as<const char*>() : nullptr;
            if (name != nullptr && std::strcmp(name, "notice.read") == 0) output.bridge_notice_read = true;
        }
    }
    output.has_verified_snapshot = true;
    return SnapshotDecodeError::None;
}

const ProviderSummary& providerSummary(const WatchBridgeState& state, ProviderId provider)
{
    const auto index = static_cast<std::size_t>(provider);
    return state.providers[index < state.providers.size() ? index : 0];
}

const char* providerIdName(ProviderId provider)
{
    switch (provider) {
        case ProviderId::Codex: return "codex";
        case ProviderId::Claude: return "claude";
        case ProviderId::Dsh: return "dsh";
    }
    return nullptr;
}

}  // namespace vibecoding
