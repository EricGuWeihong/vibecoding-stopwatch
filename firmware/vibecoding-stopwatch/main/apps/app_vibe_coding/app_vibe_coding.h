/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"
#include "watch_bridge_envelope.h"
#include "watch_bridge_config.h"
#include "watch_bridge_receiver.h"
#include "watch_attention_policy.h"
#include "watch_notification_inbox.h"
#include "watch_question_wizard.h"
#include "watch_optimistic_clear.h"

#include <apps/common/key_manager/key_manager.h>
#include <apps/app_fft/view/view.h>
#include <lvgl.h>
#include <mooncake.h>
#include <array>
#include <string>
#include <memory>

class AppVibeCoding : public mooncake::AppAbility {
public:
    AppVibeCoding();

    void onCreate() override;
    void onOpen() override;
    void onRunning() override;
    void onSleeping() override;
    void onClose() override;

private:
    enum class Screen {
        Home,
        Tasks,
        Recording,
        Review,
        Notifications,
        Settings,
        Connection,
        Hosts,
        Pairing,
        Approval,
        Question,
        /**
         * Short loading page for an approval/question whose request trails its
         * task row. Replies, inputs and bare waits go to the inbox instead.
         */
        Alert,
    };

    enum class PetAssetId {
        CodexRedPanda,
        DshWhale,
        ClaudeBuddyDefault,
    };

    std::unique_ptr<input::KeyManager> _key_manager;
    std::unique_ptr<view::FftView> _fft_view;
    lv_obj_t* _root          = nullptr;
    lv_obj_t* _time_label    = nullptr;
    lv_obj_t* _battery_label = nullptr;
    lv_obj_t* _charging_icon = nullptr;
    lv_obj_t* _pet_image     = nullptr;
    lv_obj_t* _active_label  = nullptr;
    /** Home's "2 NEW" capsule beside _active_label; null when nothing is unread. */
    lv_obj_t* _home_unread_pill = nullptr;
    lv_obj_t* _recording_label = nullptr;
    lv_obj_t* _recording_stage_label = nullptr;
    lv_obj_t* _recording_hint_label = nullptr;
    // What the three recording labels currently show. Comparing here rather than
    // through lv_label_get_text() lets the whole frame be skipped without taking
    // the LVGL lock, which is what the Finish button was waiting behind.
    std::array<char, 32> _recording_status_shown = {};
    const char* _recording_stage_shown = nullptr;
    const char* _recording_hint_shown  = nullptr;
    lv_obj_t* _recording_partial_label = nullptr;
    std::string _recording_partial_shown;
    uint32_t _last_partial_poll_ms = 0;
    Screen _screen           = Screen::Home;
    vibecoding::ProviderId _provider = vibecoding::ProviderId::Codex;
    vibecoding::WatchBridgeState _bridge_state = {};
    vibecoding::BridgeHostProfiles _host_profiles = {};

    bool _touch_tracking                = false;
    lv_indev_state_t _last_touch_state  = LV_INDEV_STATE_REL;
    lv_point_t _touch_start             = {};
    uint32_t _last_status_update_ms     = 0;
    uint32_t _recording_started_ms      = 0;
    uint32_t _voice_finish_requested_ms = 0;
    uint32_t _pet_reaction_until_ms     = 0;
    uint32_t _last_pet_update_ms        = 0;
    // The pet GIF currently swapped for a tap reaction; null while the idle one plays.
    const lv_image_dsc_t* _pet_reaction_asset = nullptr;
    uint32_t _last_spectrum_update_ms   = 0;
    uint32_t _last_bridge_revision      = 0;
    uint8_t _pet_reaction_index         = 0;
    uint8_t _selected_task_index        = 0xFF;
    uint8_t _selected_notification_index = 0xFF;
    uint8_t _selected_host_index       = 0xFF;
    /** Four rows a page; the right shoulder turns the page. */
    uint8_t _task_page                 = 0;
    uint8_t _notification_page         = 0;
    bool _voice_finish_requested       = false;
    bool _voice_finish_timed_out       = false;
    bool _voice_restart_requested      = false;
    bool _voice_target_valid           = false;
    /** Send was pressed with no bindable desktop session. */
    bool _voice_submit_rejected        = false;
    // One auto-delivery per recording. Without the latch the review screen would
    // re-queue a submit on every tick that Complete is still the status.
    bool _voice_auto_submitted         = false;
    bool _voice_target_explicit        = false;
    vibecoding::VoiceQueueResult _voice_queue_result = vibecoding::VoiceQueueResult::Queued;
    vibecoding::VoiceUploadTarget _voice_target = {};
    vibecoding::VoiceUploadStatus _last_voice_upload_status = vibecoding::VoiceUploadStatus::Idle;
    uint32_t _last_voice_upload_bytes = 0;
    uint32_t _last_voice_review_update_ms = 0;

    // "Needs you" reminders. Members rather than globals so the state lives in
    // the app object's heap allocation, not in scarce internal .bss.
    vibecoding::AttentionReminderPolicy _attention;
    vibecoding::ReminderPresenter _reminder;
    /** The session the Alert screen shows. */
    vibecoding::AttentionAlert _alert_shown = {};
    /** When the Alert (loading) page opened; it gives up after a few seconds. */
    uint32_t _alert_shown_ms = 0;
    /** Receiver exchange count last fed to the reminder hysteresis. */
    uint32_t _last_confirmations = 0;
    /** When the snapshot in _bridge_state was taken in; ages in the inbox run on from it. */
    uint32_t _snapshot_ms = 0;
    /** Sessions waiting on the wearer, as last drawn (inbox rows, Home badge). */
    vibecoding::PendingList _inbox = {};
    /** Inputs/errors brought forward on the computer, finished runs tapped as seen. */
    vibecoding::PendingReadSet _inbox_read;
    /** The inbox page as drawn, for hit-testing a tap. */
    std::array<vibecoding::InboxRow, vibecoding::kInboxRowsPerPage> _inbox_page_rows = {};
    std::array<lv_obj_t*, vibecoding::kInboxRowsPerPage> _inbox_rows = {};
    std::size_t _inbox_row_count = 0;
    /** The scrollable area of the current screen (Approval detail, the Question page). */
    lv_obj_t* _scroll_area = nullptr;
    /** Approval page targets, hit-tested on a tap; null when not drawn. */
    lv_obj_t* _approval_details_btn = nullptr;
    lv_obj_t* _approval_allow_btn = nullptr;
    lv_obj_t* _approval_interrupt_btn = nullptr;
    /** The full operation is unfolded under DETAILS. */
    bool _approval_details_open = false;
    /** Option rows, their check boxes and ticks on the Question page, restyled in place on a tap. */
    std::array<lv_obj_t*, vibecoding::kMaxQuestionOptions> _question_rows = {};
    std::array<lv_obj_t*, vibecoding::kMaxQuestionOptions> _question_marks = {};
    std::array<lv_obj_t*, vibecoding::kMaxQuestionOptions> _question_ticks = {};
    uint32_t _question_submit_seq = 0;
    /** Watch-local numbers for followed commands (read marks, approval decisions). */
    uint32_t _command_seq = 0;
    /** The finished run cleared with `notice.read`; restored if the Bridge refuses. */
    vibecoding::NoticeReadTracker _notice_read;
    /** The approval decision awaiting its receipt, to clear its session at once. */
    uint32_t _approval_seq = 0;
    vibecoding::ProviderId _approval_provider = vibecoding::ProviderId::Codex;
    std::array<char, 257> _approval_session = {};
    /** _bridge_state carries a local clear the Bridge has not yet confirmed. */
    bool _local_override = false;
    uint32_t _local_override_confirmations = 0;
    /** Background banner on whatever screen is active; nulled by its delete event. */
    lv_obj_t* _banner = nullptr;
    uint32_t _banner_shown_ms = 0;
    uint32_t _last_sleep_poll_ms = 0;
    /** Shoulder clicks and taps are ignored until this time (misfire guard). */
    uint32_t _input_guard_until_ms = 0;
    const char* _home_toast = nullptr;
    uint32_t _home_toast_until_ms = 0;
    /** Working copy for one alert; a member to keep it off the 8 KiB main stack. */
    vibecoding::AttentionAlert _scratch_alert = {};
    vibecoding::QuestionWizard _question_wizard;
    std::array<char, 161> _question_request = {};
    bool _question_submitting = false;
    uint32_t _question_submit_ms = 0;
    const char* _question_error = nullptr;
    bool _question_retry_allowed = false;

    void rebuild();
    void clearView();
    void buildHome();
    void layoutHomeStatusRow();
    void buildTasks();
    void buildRecording();
    void buildReview();
    void buildNotifications();
    void buildSettings();
    void buildConnection();
    void buildHosts();
    void buildPairing();
    void buildApproval();
    void buildQuestion();
    void buildAlert();
    bool pollSnapshot(uint32_t now);
    void observeSnapshot(uint32_t now);
    void updateReminder();
    void ringReminder(vibecoding::AlertKind kind);
    void showAlert(const vibecoding::AttentionAlert& alert);
    bool openAlertOnWatch(const vibecoding::AttentionAlert& alert, bool automatic);
    void activateAlert();
    void closeAlert();
    void updateAlertScreen(uint32_t now);
    void forgetReadInbox();
    void openPendingItem(std::size_t index);
    void buildDecisionKeys(const char* leftAction, const char* rightAction, bool chips);
    void buildDecisionMeta(const char* text, const char* cjk, uint32_t color);
    void refreshQuestionSelection();
    void showBanner(const vibecoding::AttentionAlert& alert);
    void removeBanner();
    static void onBannerDeleted(lv_event_t* event);
    void armInputGuard();
    bool openApprovalFor(vibecoding::ProviderId provider, const char* sessionId);
    bool openQuestionFor(vibecoding::ProviderId provider, const char* sessionId);
    void leaveApprovalUndecided();
    void closeQuestion(bool settle);
    void submitQuestion();
    void updateQuestion(uint32_t now);
    /** Follows read-mark and approval receipts; returns whether the screen needs a redraw. */
    bool updateCommandReceipts();
    /** The Bridge accepted an answer/decision: take the session out of "needs you" here now. */
    void clearSettledWaitLocally(vibecoding::ProviderId provider, const char* sessionId,
                                 vibecoding::SettledWait what);
    uint32_t nextCommandSeq();
    void openOnComputer(vibecoding::ProviderId provider, const char* sourceId, const char* hostId,
                        const char* sessionId);
    void buildChrome(const char* leftAction, const char* rightAction, bool showProvider = true,
                     bool coloredKeys = false);
    void buildProviderHeader();
    void buildQuotaArcs();
    void buildDrawerHints();
    void buildShoulderArc(int startAngle, int endAngle, uint32_t color);
    void buildArc(int startAngle, int endAngle, uint32_t color, int width, int diameter = 430);
    void updateStatusText();
    void updateRecording();
    void beginVoiceFinish();
    void beginVoiceRetry();
    void updateVoiceReview();
    bool prepareVoiceTarget(const vibecoding::TaskRow* task = nullptr);
    void reconcileVoiceTargetAfterSnapshot();
    void startPetReaction();
    void updatePetReaction();
    vibecoding::ProviderId bridgeProvider() const;
    const vibecoding::ProviderSummary& currentProviderSummary() const;
    const vibecoding::TaskRow* visibleTask(std::size_t index) const;
    std::size_t visibleTaskCount() const;
    PetAssetId currentPetAssetId() const;
    const lv_image_dsc_t* resolvePetAsset(PetAssetId assetId) const;
    const lv_image_dsc_t* resolvePetReactionAsset(PetAssetId assetId, uint32_t& durationMs) const;
    int petYOffset() const;
    const char* petReactionPhrase(PetAssetId assetId, uint8_t index) const;
    void finishVoiceSession();
    void queueDesktopInputCommand(vibecoding::DeviceCommandType type);
    bool requestDesktopFocus(const char* source, vibecoding::ProviderId provider,
                             const char* sourceId, const char* hostId, const char* sessionId);
    bool queueApprovalCommand(vibecoding::DeviceCommandType type);
    void updateTouchGesture();
    void handleTap(const lv_point_t& point);
    void openTask(std::size_t index);
    void openNotification(std::size_t index);
    void handleLeftAction();
    void handleRightAction();
    void setScreen(Screen screen);
    void cycleProvider(int direction);
};
