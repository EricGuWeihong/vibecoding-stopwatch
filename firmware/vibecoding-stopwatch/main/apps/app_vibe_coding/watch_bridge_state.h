/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>

namespace vibecoding {

inline constexpr const char* kSnapshotProtocolVersion = "0.2.0";
inline constexpr const char* kLegacySnapshotProtocolVersion = "0.1.0";
inline constexpr std::size_t kMaxSnapshotBytes = 48 * 1024;
inline constexpr std::size_t kMaxTasks = 16;
inline constexpr std::size_t kMaxNotifications = 16;
inline constexpr std::size_t kMaxPetPhrases = 8;

enum class ProviderId : uint8_t {
    Codex = 0,
    Claude = 1,
    Dsh = 2,
};

inline constexpr std::size_t kProviderCount = 3;

enum class QuotaMode : uint8_t {
    Remaining,
    Counter,
    Daily,
    Unavailable,
};

/** Whole days drawn down the rail, oldest first, yesterday last. */
inline constexpr std::size_t kQuotaDailyLevels = 7;

enum class TaskStatus : uint8_t {
    Attention,
    Running,
    Done,
};

enum class NotificationAction : uint8_t {
    Approved,
    ApprovedAll,
    Rejected,
    Interrupted,
};

enum class SnapshotDecodeError : uint8_t {
    None,
    Empty,
    TooLarge,
    InvalidJson,
    UnsupportedVersion,
    InvalidField,
    TooManyRows,
};

struct QuotaArc {
    QuotaMode mode = QuotaMode::Unavailable;
    std::array<char, 17> label = {};
    std::array<char, 25> value_text = {};
    // Second figure under the value. Only the Daily rail supplies one.
    std::array<char, 25> detail_text = {};
    // Shade per day for the Daily rail: 0 leaves the plain rail showing, higher
    // is a heavier day. Computed on the desktop - the device must not derive
    // calendar days from a projected snapshot.
    std::array<uint8_t, kQuotaDailyLevels> daily_levels = {};
    // Precomputed on the desktop. The device has no timezone database and must
    // not derive a reset date from a projected snapshot. Empty means the
    // provider did not report a reset instant.
    std::array<char, 25> reset_text = {};
    float remaining_ratio = 0.0F;
    // Optional colour for the fill and figure: 0 provider colour, 1 normal,
    // 2 high, 3 very high. Spend rails set it; subscription quotas do not.
    uint8_t tone = 0;
};

struct PetProfile {
    std::array<char, 129> asset_id = {};
    std::array<std::array<char, 65>, kMaxPetPhrases> phrases = {};
    uint8_t phrase_count = 0;
};

struct ProviderSummary {
    ProviderId id = ProviderId::Codex;
    uint16_t attention_count = 0;
    uint16_t active_count = 0;
    QuotaArc left_quota;
    QuotaArc right_quota;
    PetProfile pet;
};

/**
 * Why an `attention` task is waiting. Optional and additive: an older Bridge
 * sends none, an unknown value is treated as absent, and both leave `None`.
 * An older Bridge's `reply` reads as `Input`. `Completed` is a finished run not
 * yet looked at; `Error` a failed or blocked one.
 */
enum class AttentionKind : uint8_t {
    None,
    Approval,
    Question,
    Input,
    Completed,
    Error,
};

struct TaskRow {
    std::array<char, 161> id = {};
    std::array<char, 97> host_id = {};
    ProviderId provider = ProviderId::Codex;
    std::array<char, 257> session_id = {};
    std::array<char, 161> title = {};
    TaskStatus status = TaskStatus::Running;
    AttentionKind attention_kind = AttentionKind::None;
    /** `updatedAt` in Unix seconds; 0 when it is not a timestamp the device reads. */
    uint32_t updated_s = 0;
};

struct NotificationRow {
    std::array<char, 161> id = {};
    std::array<char, 97> host_id = {};
    ProviderId provider = ProviderId::Codex;
    std::array<char, 257> session_id = {};
    std::array<char, 161> title = {};
    NotificationAction action = NotificationAction::Rejected;
    std::array<char, 33> time_text = {};
};

struct ApprovalPrompt {
    bool present = false;
    std::array<char, 161> request_id = {};
    ProviderId provider = ProviderId::Codex;
    std::array<char, 97> host_id = {};
    std::array<char, 257> session_id = {};
    std::array<char, 161> turn_id = {};
    bool has_turn_id = false;
    std::array<char, 161> title = {};
    std::array<char, 513> detail = {};
    bool allow_approve_all = false;
};

inline constexpr std::size_t kMaxQuestionItems = 4;
inline constexpr std::size_t kMaxQuestionOptions = 4;

/*
 * Field sizes follow the Bridge's WATCH_QUESTION_LIMITS (bytes + NUL). A value
 * longer than its field skips the whole question (text, option) or only that
 * field (header, detail), so the two sides must grow together.
 */
struct QuestionItem {
    std::array<char, 481> text = {};
    /** Optional plain-text detail under the question; empty when absent or unusable. */
    std::array<char, 481> detail = {};
    /** Optional short heading; empty when absent or unusable. */
    std::array<char, 49> header = {};
    bool multi = false;
    uint8_t option_count = 0;
    std::array<std::array<char, 97>, kMaxQuestionOptions> options = {};
    /** Bit i set = option i is preselected. */
    uint8_t default_mask = 0;
};

/**
 * A question an agent is asking the wearer. Optional root field: an older
 * Bridge sends none. A malformed object is skipped (left not present) rather
 * than rejecting the whole snapshot, so the rest of the data stays usable.
 */
struct QuestionPrompt {
    bool present = false;
    /** false: the question can only be answered on the computer; no items. */
    bool answerable = false;
    std::array<char, 161> request_id = {};
    ProviderId provider = ProviderId::Codex;
    std::array<char, 97> host_id = {};
    std::array<char, 257> session_id = {};
    std::array<char, 161> title = {};
    uint8_t item_count = 0;
    std::array<QuestionItem, kMaxQuestionItems> items = {};
};

struct WatchBridgeState {
    std::array<char, 41> generated_at = {};
    uint32_t controller_lease_epoch = 0;
    std::array<ProviderSummary, kProviderCount> providers = {};
    std::array<TaskRow, kMaxTasks> tasks = {};
    std::size_t task_count = 0;
    std::array<NotificationRow, kMaxNotifications> notifications = {};
    std::size_t notification_count = 0;
    ApprovalPrompt approval;
    QuestionPrompt question;
    /**
     * The desktop window a dictation Send would land in. Optional and additive:
     * a Bridge that does not send it, or a platform with no input helper, leaves
     * both empty and the device falls back to session targets only.
     */
    std::array<char, 65> active_window_app = {};
    std::array<char, 129> active_window_bundle_id = {};
    std::array<char, 97> active_window_host_id = {};
    /**
     * Which providers the Bridge can actually deliver dictation to. Selecting a
     * task whose provider is absent used to build a submit that was certain to
     * fail with `target_not_writable`; the target is now sent to the focused
     * window instead. Both default false so a Bridge that sends no such field
     * leaves session targeting exactly as it was.
     */
    bool input_target_codex = false;
    bool input_target_claude = false;
    bool input_target_dsh = false;
    bool input_target_window = false;
    /**
     * The Bridge accepts `notice.read` (it lists it in `bridgeCapabilities`).
     * False for an older Bridge, which would reject the command; the Watch then
     * clears a finished run locally only, as it always did.
     */
    bool bridge_notice_read = false;
    bool has_verified_snapshot = false;
};

void initializeOfflineWatchBridgeState(WatchBridgeState& state);

// The output is a caller-owned staging buffer and may be partially modified on failure.
// Commit it to a live snapshot only after SnapshotDecodeError::None is returned.
SnapshotDecodeError decodeWatchDataSnapshot(const uint8_t* bytes, std::size_t length,
                                             WatchBridgeState& output);

const ProviderSummary& providerSummary(const WatchBridgeState& state, ProviderId provider);
const char* providerIdName(ProviderId provider);

}  // namespace vibecoding
