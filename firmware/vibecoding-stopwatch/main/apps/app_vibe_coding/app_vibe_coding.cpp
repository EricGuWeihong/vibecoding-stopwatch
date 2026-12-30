/*
 * SPDX-License-Identifier: MIT
 */
#include "app_vibe_coding.h"
#include "watch_voice_error_text.h"
#include "watch_voice_target_policy.h"
#include "watch_bridge_pairing.h"
#include "watch_bridge_receiver.h"
#include "watch_vibe_home_route.h"
#include "watch_voice_ui_state.h"
#include "watch_approval_ui_policy.h"
#include "watch_cjk_wrap.h"

#include <apps/common/audio/audio.h>
#include <assets/assets.h>
#include <hal/hal.h>
#include <esp_log.h>
#include <mooncake_log.h>
#include <smooth_lvgl.hpp>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstring>

namespace {

// main.cpp installs one AppVibeCoding instance. Keep request state here without
// changing the shared app header; no selection/voice state belongs to this policy.
vibecoding::WatchApprovalUiPolicy approvalUi;

constexpr uint32_t colorBlack     = 0x000000;
constexpr uint32_t colorWhite     = 0xFFFFFF;
constexpr uint32_t colorMuted     = 0x9295A3;
constexpr uint32_t colorPanel     = 0x111522;
constexpr uint32_t colorPanelEdge = 0x596080;
// Selection was a one-pixel border colour change on a dark pill, which is not
// readable at arm's length on the wrist. The selected row gets its own fill and
// a thicker edge so which conversation the speech is going to is obvious.
constexpr uint32_t colorPanelPicked = 0x2A3358;
constexpr uint32_t colorCodex     = 0x10A37F;  // OpenAI green: distinct from the DSH blue
constexpr uint32_t colorClaude    = 0xFF931E;
constexpr uint32_t colorDsh       = 0x4D6BFE;
constexpr uint32_t colorLeftKey   = 0xFFD51F;
constexpr uint32_t colorRightKey  = 0x34DF7B;
// Red for errors (a failed submit, a disconnect). Task and inbox status colours
// come from vibecoding::statusColor() (watch_status_tone.h).
constexpr uint32_t colorAttention = vibecoding::kStatusRed;
constexpr uint32_t colorConsumed  = 0xC7C9CE;
// The pets moved from 200x200 stills to 100x140 animations. 320/256 reproduced
// the old asset's 175 px figure exactly, but at that size the round screen read
// as empty, so the figure is now 201 px (368/256 of 140).
//
// The object is centre-aligned, so growing it moves both edges. Keeping the top
// where it was means pushing the centre down by half the 26 px gain: -12 + 13.
constexpr uint32_t petIdleScale   = 368;
// Still 8% of the idle scale, so the reaction pulse keeps its relative size.
constexpr uint32_t petPulseDelta  = 29;
constexpr int petIdleYOffset      = 1;
// The Home status line under the pet: an unread capsule, then the status text.
constexpr int homeUnreadPillHeight = 24;
constexpr int homeStatusRowWidth   = 330;
constexpr int homeStatusGap        = 10;

uint32_t colorForProvider(vibecoding::ProviderId provider)
{
    switch (provider) {
        case vibecoding::ProviderId::Codex: return colorCodex;
        case vibecoding::ProviderId::Claude: return colorClaude;
        case vibecoding::ProviderId::Dsh: return colorDsh;
    }
    return colorCodex;
}

uint32_t providerTabFill(vibecoding::ProviderId provider)
{
    switch (provider) {
        case vibecoding::ProviderId::Codex: return colorWhite;
        case vibecoding::ProviderId::Claude: return colorClaude;
        case vibecoding::ProviderId::Dsh: return colorDsh;
    }
    return colorWhite;
}

const char* reminderKindText(vibecoding::AlertKind kind)
{
    return vibecoding::alertStatusText(kind);
}

// Decision pages (Question, Approval) and the inbox.
constexpr uint32_t colorPanelRaised  = 0x161B2C;
constexpr uint32_t colorCheckEdge    = 0x3D4463;
constexpr uint32_t colorCommandText  = 0xC9CCDB;
constexpr uint32_t colorSeenText     = 0xB9BCC8;
constexpr uint32_t colorHistoryEdge  = 0x1D2234;
constexpr uint32_t colorNeutralFill  = 0x1B2033;
constexpr uint32_t colorNeutralEdge  = 0x3A4160;
constexpr uint32_t colorStopFill     = 0x3A1A1F;
constexpr uint32_t colorStopText     = 0xFF9A9A;
constexpr uint32_t colorDetailFill   = 0x0A0D17;
constexpr uint32_t colorDetailEdge   = 0x2A3150;

/** The provider colour darkened to a fill under white text. */
uint32_t providerTint(vibecoding::ProviderId provider)
{
    switch (provider) {
        case vibecoding::ProviderId::Codex: return 0x0B2A22;
        case vibecoding::ProviderId::Claude: return 0x3A2408;
        case vibecoding::ProviderId::Dsh: return 0x18204A;
    }
    return 0x0B2A22;
}

/**
 * Montserrat 16 for commands and paths, with the CJK face behind it so a
 * Chinese word inside a command still draws instead of leaving boxes.
 */
const lv_font_t* commandFont()
{
    static lv_font_t font = [] {
        lv_font_t copy = lv_font_montserrat_16;
        copy.fallback = &vibecoding_cjk_22;
        return copy;
    }();
    return &font;
}

lv_obj_t* addBox(lv_obj_t* parent)
{
    // A bare container: no theme fill, edge, padding or scrolling of its own.
    lv_obj_t* box = lv_obj_create(parent);
    lv_obj_set_style_bg_opa(box, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(box, 0, 0);
    lv_obj_set_style_radius(box, 0, 0);
    lv_obj_set_style_pad_all(box, 0, 0);
    lv_obj_remove_flag(box, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(box, LV_OBJ_FLAG_CLICKABLE);
    return box;
}

/**
 * Puts `text` on a label that already has its font and letter spacing, broken
 * into lines `width` wide so no line starts with a comma, full stop or closing
 * bracket and none ends with an opening one (watch_cjk_wrap.h). `width` must be
 * the label's text width, or LVGL adds breaks of its own on top.
 */
void setWrappedText(lv_obj_t* label, const char* text, int width)
{
    const lv_font_t* font = lv_obj_get_style_text_font(label, LV_PART_MAIN);
    const int letterSpace = static_cast<int>(lv_obj_get_style_text_letter_space(label, LV_PART_MAIN));
    const std::string wrapped = vibecoding::wrapCjkText(text, width, letterSpace,
        [font](uint32_t letter, uint32_t next) {
            return static_cast<int>(lv_font_get_glyph_width(font, letter, next));
        });
    lv_label_set_text(label, wrapped.c_str());
}

/**
 * Moves children [first, end) of `parent` in front of everything created after
 * them, keeping their order: the shoulder arcs and key hints are built first
 * but must draw over a page that scrolls up underneath them.
 */
void raiseChildren(lv_obj_t* parent, uint32_t first, uint32_t end)
{
    // Each move renumbers the rest, so the next one is always at `first`.
    for (uint32_t i = first; i < end; ++i) {
        lv_obj_move_foreground(lv_obj_get_child(parent, static_cast<int32_t>(first)));
    }
}

constexpr int scrollFadeHeight = 18;

void onScrollFadeScroll(lv_event_t* event)
{
    auto* scroller = static_cast<lv_obj_t*>(lv_event_get_current_target(event));
    auto* fade = static_cast<lv_obj_t*>(lv_event_get_user_data(event));
    if (lv_obj_get_scroll_y(scroller) > 0) {
        lv_obj_remove_flag(fade, LV_OBJ_FLAG_HIDDEN);
    } else {
        lv_obj_add_flag(fade, LV_OBJ_FLAG_HIDDEN);
    }
}

/**
 * A fade over the top edge of a scrolling area, shown once its content has
 * moved up, so lines leave through it instead of being cut off flat under the
 * key hints. Floating: it stays put while the content scrolls, and the layout
 * and the scroll range ignore it. `y` counts from the top of the content area,
 * so a negative value reaches up into the padding.
 */
void addScrollTopFade(lv_obj_t* scroller, uint32_t color, int width, int y, int radius)
{
    lv_obj_t* fade = lv_obj_create(scroller);
    lv_obj_add_flag(fade, LV_OBJ_FLAG_FLOATING);
    lv_obj_set_size(fade, width, scrollFadeHeight);
    lv_obj_align(fade, LV_ALIGN_TOP_MID, 0, y);
    lv_obj_set_style_radius(fade, radius, 0);
    lv_obj_set_style_border_width(fade, 0, 0);
    lv_obj_set_style_pad_all(fade, 0, 0);
    lv_obj_set_style_bg_color(fade, lv_color_hex(color), 0);
    lv_obj_set_style_bg_grad_color(fade, lv_color_hex(color), 0);
    lv_obj_set_style_bg_grad_dir(fade, LV_GRAD_DIR_VER, 0);
    lv_obj_set_style_bg_opa(fade, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_main_opa(fade, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_grad_opa(fade, LV_OPA_TRANSP, 0);
    lv_obj_remove_flag(fade, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(fade, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_flag(fade, LV_OBJ_FLAG_HIDDEN);
    lv_obj_add_event_cb(scroller, onScrollFadeScroll, LV_EVENT_SCROLL, fade);
}

// The live transcript under the waveform while recording.
constexpr int recordingPartialWidth = 340;

// Misfire guard after a reminder or a decision screen takes over the screen.
constexpr uint32_t inputGuardMs = 600;
constexpr uint32_t reminderBannerMs = 4000;
constexpr uint32_t questionReplyTimeoutMs = 30000;
// The loading page for a request still trailing its task row gives up after
// this long; the session stays in the inbox.
constexpr uint32_t alertLoadingTimeoutMs = 10000;

uint32_t providerTabText(vibecoding::ProviderId provider)
{
    return provider == vibecoding::ProviderId::Dsh ? colorWhite : colorBlack;
}

const char* providerTitle(vibecoding::ProviderId provider)
{
    switch (provider) {
        case vibecoding::ProviderId::Codex: return "Codex";
        case vibecoding::ProviderId::Claude: return "Claude";
        case vibecoding::ProviderId::Dsh: return "DSH";
    }
    return "Codex";
}

const char* providerTitleUpper(vibecoding::ProviderId provider)
{
    switch (provider) {
        case vibecoding::ProviderId::Codex: return "CODEX";
        case vibecoding::ProviderId::Claude: return "CLAUDE";
        case vibecoding::ProviderId::Dsh: return "DSH";
    }
    return "CODEX";
}

lv_obj_t* addLabel(lv_obj_t* parent, const char* value, const lv_font_t* font, uint32_t color, lv_align_t align,
                   int x, int y)
{
    lv_obj_t* label = lv_label_create(parent);
    lv_label_set_text(label, value);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(label, align, x, y);
    return label;
}

lv_obj_t* addFixedLabel(lv_obj_t* parent, const char* value, const lv_font_t* font, uint32_t color,
                        int width, int height, lv_align_t align, int x, int y)
{
    lv_obj_t* label = lv_label_create(parent);
    lv_label_set_text(label, value);
    lv_label_set_long_mode(label, LV_LABEL_LONG_CLIP);
    lv_obj_set_size(label, width, height);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_align(label, align, x, y);
    return label;
}

lv_obj_t* addFixedBoldLabel(lv_obj_t* parent, const char* value, const lv_font_t* font, uint32_t color,
                            int width, int height, lv_align_t align, int x, int y)
{
    addFixedLabel(parent, value, font, color, width, height, align, x + 1, y);
    return addFixedLabel(parent, value, font, color, width, height, align, x, y);
}

lv_obj_t* addPill(lv_obj_t* parent, int width, int height, uint32_t fill, uint32_t border, lv_align_t align,
                  int x, int y)
{
    lv_obj_t* panel = lv_obj_create(parent);
    lv_obj_set_size(panel, width, height);
    lv_obj_align(panel, align, x, y);
    lv_obj_set_style_radius(panel, height / 2, 0);
    lv_obj_set_style_bg_color(panel, lv_color_hex(fill), 0);
    lv_obj_set_style_bg_opa(panel, LV_OPA_COVER, 0);
    lv_obj_set_style_border_color(panel, lv_color_hex(border), 0);
    lv_obj_set_style_border_width(panel, 1, 0);
    lv_obj_set_style_pad_all(panel, 0, 0);
    lv_obj_remove_flag(panel, LV_OBJ_FLAG_SCROLLABLE);
    return panel;
}

uint32_t taskStatusColor(const vibecoding::TaskRow& task)
{
    return vibecoding::statusColor(vibecoding::toneForTask(task.status, task.attention_kind));
}

const char* notificationActionText(vibecoding::NotificationAction action)
{
    switch (action) {
        case vibecoding::NotificationAction::Approved:
            return "APPROVED";
        case vibecoding::NotificationAction::ApprovedAll:
            return "APPROVED ALL";
        case vibecoding::NotificationAction::Interrupted:
            return "INTERRUPTED";
        case vibecoding::NotificationAction::Rejected:
        default:
            return "REJECTED";
    }
}

uint32_t notificationActionColor(vibecoding::NotificationAction action)
{
    return vibecoding::statusColor(vibecoding::toneForHistory(action));
}

void splitQuotaValue(const char* value, char* primary, std::size_t primarySize,
                     char* suffix, std::size_t suffixSize)
{
    if (!value || primarySize == 0 || suffixSize == 0) {
        return;
    }
    const char* separator = std::strrchr(value, ' ');
    if (!separator) {
        std::snprintf(primary, primarySize, "%s", value);
        suffix[0] = '\0';
        return;
    }
    const std::size_t valueLength = static_cast<std::size_t>(separator - value);
    std::snprintf(primary, primarySize, "%.*s", static_cast<int>(valueLength), value);
    std::snprintf(suffix, suffixSize, "%s", separator + 1);
}

}  // namespace

AppVibeCoding::AppVibeCoding()
{
    vibecoding::initializeOfflineWatchBridgeState(_bridge_state);
    setAppInfo().name = "VibeCoding";
    setAppInfo().icon = (void*)&icon_vibe_coding;
    static uint32_t appColor = colorCodex;
    setAppInfo().userData    = &appColor;
}

void AppVibeCoding::onCreate()
{
    mclog::tagInfo(getAppInfo().name, "on create");
}

void AppVibeCoding::onOpen()
{
    mclog::tagInfo(getAppInfo().name, "on open");
    _key_manager = std::make_unique<input::KeyManager>();
    _screen      = Screen::Home;
    _provider    = vibecoding::ProviderId::Codex;
    _last_touch_state = LV_INDEV_STATE_REL;
    _touch_tracking   = false;
    _pet_reaction_until_ms = 0;
    _last_pet_update_ms    = 0;
    _pet_reaction_index    = 0;
    _selected_task_index   = 0xFF;
    _selected_notification_index = 0xFF;
    _selected_host_index = 0xFF;
    _task_page = 0;
    _notification_page = 0;
    _voice_target_valid = false;
    _voice_queue_result = vibecoding::VoiceQueueResult::Queued;
    _last_voice_upload_status = vibecoding::VoiceUploadStatus::Idle;
    _last_voice_upload_bytes = 0;
    _last_voice_review_update_ms = 0;
    vibecoding::GetWatchBridgeReceiver().clearVoiceUpload();
    const uint32_t now = GetHAL().millis();
    uint32_t bridgeRevision = 0;
    const bool snapshotNew = vibecoding::GetWatchBridgeReceiver().copySnapshotIfNew(
        _last_bridge_revision, _bridge_state, bridgeRevision);
    if (snapshotNew) {
        _last_bridge_revision = bridgeRevision;
    }
    approvalUi.hide();
    approvalUi.observe(_bridge_state.approval, _bridge_state.controller_lease_epoch, now);
    if (snapshotNew) observeSnapshot(now);
    _question_wizard = {};
    _question_submitting = false;
    _question_error = nullptr;
    _home_toast = nullptr;
    _input_guard_until_ms = now;
    _alert_shown = {};
    _approval_details_open = false;
    // A reminder rung while another app was in front opens its page now -
    // silently. onRunning shows it once input is idle.
    _reminder.reopen();
    // Let onRunning consume any opening gesture before displaying a prompt.

    LvglLockGuard lock;
    removeBanner();
    _root = lv_obj_create(lv_screen_active());
    lv_obj_set_size(_root, 466, 466);
    lv_obj_align(_root, LV_ALIGN_CENTER, 0, 0);
    lv_obj_set_style_bg_color(_root, lv_color_hex(colorBlack), 0);
    lv_obj_set_style_bg_opa(_root, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(_root, 0, 0);
    lv_obj_set_style_pad_all(_root, 0, 0);
    lv_obj_remove_flag(_root, LV_OBJ_FLAG_SCROLLABLE);
    rebuild();
}

void AppVibeCoding::onRunning()
{
    if (_key_manager) {
        const auto event = _key_manager->update();
        if (event == input::KeyEvent::GoHome) {
            close();
            return;
        }
        // A press meant for the page underneath must not land on a reminder or
        // a decision screen that appeared a moment before it.
        const bool guarded = static_cast<int32_t>(_input_guard_until_ms - GetHAL().millis()) > 0;
        if (guarded) {
            // Swallowed.
        } else if (event == input::KeyEvent::GoPrevious) {
            handleLeftAction();
        } else if (event == input::KeyEvent::GoNext) {
            handleRightAction();
        }
    }

    updateTouchGesture();
    if (_screen == Screen::Recording) {
        updateRecording();
    } else if (_screen == Screen::Review) {
        updateVoiceReview();
    } else if (_screen == Screen::Home) {
        updatePetReaction();
    }

    const uint32_t now = GetHAL().millis();
    bool snapshotChanged = false;
    // A new snapshot is taken in as soon as the receiver stored it (one atomic
    // load per frame), not on the next one-second status tick: that tick alone
    // added up to a second to every change the wearer was waiting for.
    const bool snapshotWaiting =
        vibecoding::GetWatchBridgeReceiver().snapshotRevision() != _last_bridge_revision;
    if (snapshotWaiting || now - _last_status_update_ms >= 1000) {
        _last_status_update_ms = now;
        if (pollSnapshot(now)) {
            snapshotChanged = true;
        } else {
            LvglLockGuard lock;
            if (_screen == Screen::Pairing) {
                rebuild();
            } else {
                updateStatusText();
            }
        }
    }

    // Keeps the Approval screen itself current (refresh or dismiss). Arriving
    // requests take over the screen through updateReminder(), not here.
    using vibecoding::ApprovalUiSurface;
    ApprovalUiSurface surface = ApprovalUiSurface::Other;
    switch (_screen) {
        case Screen::Home: surface = ApprovalUiSurface::Home; break;
        case Screen::Tasks: surface = ApprovalUiSurface::Tasks; break;
        case Screen::Settings: surface = ApprovalUiSurface::Settings; break;
        case Screen::Notifications: surface = ApprovalUiSurface::Notifications; break;
        case Screen::Recording: surface = ApprovalUiSurface::Recording; break;
        case Screen::Review: surface = ApprovalUiSurface::Review; break;
        case Screen::Approval: surface = ApprovalUiSurface::Approval; break;
        default: break;
    }
    const bool inputIdle = !_touch_tracking && _last_touch_state == LV_INDEV_STATE_REL &&
                           GetHAL().btnA.isReleased() && GetHAL().btnB.isReleased();
    auto transition = approvalUi.transition(surface, inputIdle);
    if (transition == vibecoding::ApprovalUiTransition::Show) {
        // Returning from Voice may precede the next poll. Re-check validity before
        // surfacing the deferred request, not only when an approval button is used.
        uint32_t bridgeRevision = 0;
        if (vibecoding::GetWatchBridgeReceiver().copySnapshotIfNew(
                _last_bridge_revision, _bridge_state, bridgeRevision)) {
            _last_bridge_revision = bridgeRevision;
            reconcileVoiceTargetAfterSnapshot();
            approvalUi.observe(_bridge_state.approval, _bridge_state.controller_lease_epoch, now);
            observeSnapshot(now);
            transition = approvalUi.transition(ApprovalUiSurface::Approval, inputIdle);
            // An unchanged identity can still carry fresher prompt text.
            if (transition == vibecoding::ApprovalUiTransition::None) {
                transition = vibecoding::ApprovalUiTransition::Show;
            }
            snapshotChanged = true;
        }
    }
    if (transition == vibecoding::ApprovalUiTransition::Show) {
        if (_screen != Screen::Approval) _approval_details_open = false;
        _screen = Screen::Approval;
    }
    else if (transition == vibecoding::ApprovalUiTransition::Dismiss) _screen = Screen::Home;
    if (updateCommandReceipts()) snapshotChanged = true;
    // Never rebuild/preempt these live screens, including terminal Review states.
    // The Question screen holds its own state and redraws only when it changes.
    if ((snapshotChanged || transition != vibecoding::ApprovalUiTransition::None) &&
        _screen != Screen::Recording && _screen != Screen::Review &&
        (_screen != Screen::Question || transition != vibecoding::ApprovalUiTransition::None)) {
        LvglLockGuard lock;
        rebuild();
    }

    updateQuestion(now);
    updateAlertScreen(now);
    updateReminder();
    if (_home_toast && static_cast<int32_t>(now - _home_toast_until_ms) >= 0) {
        _home_toast = nullptr;
        if (_screen == Screen::Home) {
            LvglLockGuard lock;
            rebuild();
        }
    }
}

void AppVibeCoding::onSleeping()
{
    // Another app is in front. Never switch apps or take its keys: ring, and
    // lay a passive banner over whatever is on screen for a few seconds.
    const uint32_t now = GetHAL().millis();
    if (_banner && now - _banner_shown_ms >= reminderBannerMs) {
        LvglLockGuard lock;
        removeBanner();
    }
    // Every second as before, and within a quarter second of a new snapshot so a
    // reminder rung from another app is not held back by the poll tick.
    const uint32_t sinceLast = now - _last_sleep_poll_ms;
    const bool snapshotWaiting =
        vibecoding::GetWatchBridgeReceiver().snapshotRevision() != _last_bridge_revision;
    if (sinceLast < 1000 && !(snapshotWaiting && sinceLast >= 250)) return;
    _last_sleep_poll_ms = now;
    pollSnapshot(now);
    const vibecoding::ReminderStep step = _reminder.step(vibecoding::ReminderSurface::Background);
    if (step.action == vibecoding::ReminderAction::Banner) {
        if (step.ring) ringReminder(_reminder.pending().kind);
        showBanner(_reminder.pending());
    }
}

bool AppVibeCoding::pollSnapshot(uint32_t now)
{
    auto& receiver = vibecoding::GetWatchBridgeReceiver();
    uint32_t bridgeRevision = 0;
    if (!receiver.copySnapshotIfNew(_last_bridge_revision, _bridge_state, bridgeRevision)) {
        const uint32_t confirmations = receiver.snapshotConfirmations();
        // A wait cleared here on the Bridge's receipt normally comes back as a new
        // snapshot. If the Bridge instead keeps re-confirming the old one, it
        // still holds the session as waiting: show what it says again.
        const bool reconfirmedOverride = _local_override &&
            confirmations - _local_override_confirmations >= 2 &&
            receiver.copySnapshotIfNew(0, _bridge_state, bridgeRevision);
        if (!reconfirmedOverride) {
            // An "unchanged" answer still re-confirms the snapshot we hold, which
            // is what lets a session's absence count toward leaving.
            if (confirmations != _last_confirmations) {
                _last_confirmations = confirmations;
                _attention.observeUnchanged(now);
                forgetReadInbox();
            }
            return false;
        }
    }
    _local_override = false;
    _last_bridge_revision = bridgeRevision;
    reconcileVoiceTargetAfterSnapshot();
    approvalUi.observe(_bridge_state.approval, _bridge_state.controller_lease_epoch, now);
    observeSnapshot(now);
    return true;
}

void AppVibeCoding::observeSnapshot(uint32_t now)
{
    // This snapshot is itself the confirmation counted for it.
    _last_confirmations = vibecoding::GetWatchBridgeReceiver().snapshotConfirmations();
    _snapshot_ms = now;
    if (_attention.observe(_bridge_state, now, _scratch_alert)) {
        mclog::tagInfo(getAppInfo().name, "needs you: {} {} kind={}",
                       vibecoding::providerIdName(_scratch_alert.provider), _scratch_alert.session_id.data(),
                       reminderKindText(_scratch_alert.kind));
        // A newer reminder replaces an older unhandled one; it rings again.
        _reminder.raise(_scratch_alert);
    } else {
        // The approval/question caught up with its task row: same reminder,
        // now able to open directly. Never rings again.
        _reminder.upgradePending(_bridge_state);
    }
    // Answered elsewhere, or the session moved on: drop the stale reminder.
    if (_reminder.pending().valid &&
        !vibecoding::AttentionReminderPolicy::stillWaiting(_bridge_state, _reminder.pending())) {
        _reminder.clear();
    }
    forgetReadInbox();
}

void AppVibeCoding::forgetReadInbox()
{
    // A read mark lasts for one wait: once the session has confirmably left
    // "needs you", its next wait is unread again.
    _inbox_read.prune([this](uint64_t key) { return _attention.latchedKey(key); });
}

uint32_t AppVibeCoding::nextCommandSeq()
{
    if (++_command_seq == 0) ++_command_seq;
    return _command_seq;
}

bool AppVibeCoding::updateCommandReceipts()
{
    auto& receiver = vibecoding::GetWatchBridgeReceiver();
    bool redraw = false;
    if (_notice_read.seq() != 0) {
        const uint64_t restore = _notice_read.settle(receiver.commandOutcome(_notice_read.seq()));
        if (restore != 0) {
            // Refused or never delivered: the finished run is unread again.
            _inbox_read.unmark(restore);
            mclog::tagInfo(getAppInfo().name, "notice read not accepted; row restored");
            redraw = true;
        }
    }
    if (_approval_seq != 0) {
        const vibecoding::CommandOutcome outcome = receiver.commandOutcome(_approval_seq);
        if (outcome != vibecoding::CommandOutcome::Queued) {
            _approval_seq = 0;
            if (outcome == vibecoding::CommandOutcome::Accepted) {
                clearSettledWaitLocally(_approval_provider, _approval_session.data(),
                                        vibecoding::SettledWait::Approval);
            }
        }
    }
    return redraw;
}

void AppVibeCoding::clearSettledWaitLocally(vibecoding::ProviderId provider, const char* sessionId,
                                            vibecoding::SettledWait what)
{
    if (!vibecoding::clearSettledWait(_bridge_state, provider, sessionId, what)) return;
    _local_override = true;
    _local_override_confirmations = vibecoding::GetWatchBridgeReceiver().snapshotConfirmations();
    const uint32_t now = GetHAL().millis();
    if (what == vibecoding::SettledWait::Approval) {
        approvalUi.observe(_bridge_state.approval, _bridge_state.controller_lease_epoch, now);
    }
    if (_reminder.pending().valid &&
        !vibecoding::AttentionReminderPolicy::stillWaiting(_bridge_state, _reminder.pending())) {
        _reminder.clear();
    }
    // Live screens keep their own state and are never redrawn from here.
    if (_screen == Screen::Recording || _screen == Screen::Review || _screen == Screen::Question ||
        _screen == Screen::Approval) return;
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::armInputGuard()
{
    _input_guard_until_ms = GetHAL().millis() + inputGuardMs;
}

void AppVibeCoding::ringReminder(vibecoding::AlertKind kind)
{
    // One short note, 120 ms: the wearer asked for a single brief cue, and a
    // chime still playing would make a Voice capture started right after it
    // fail as busy. Silent at volume 0. The buzz is firmer for a decision or an
    // error; a finished run needs nothing, so it only buzzes, lightly.
    if (vibecoding::reminderChimes(kind)) {
        static const std::vector<int> chime = {88};
        audio::play_melody(chime, 0.12F, 0.5F);
    }
    GetHAL().vibrate(static_cast<uint16_t>(vibecoding::reminderVibrateMs(kind)));
}

void AppVibeCoding::updateReminder()
{
    const vibecoding::AttentionAlert& pending = _reminder.pending();
    if (!pending.valid) return;
    // Already looking at exactly this request: nothing to remind about.
    const bool onIt =
        (_screen == Screen::Approval && _bridge_state.approval.present &&
         _bridge_state.approval.provider == pending.provider &&
         std::strcmp(_bridge_state.approval.session_id.data(), pending.session_id.data()) == 0) ||
        (_screen == Screen::Question && _bridge_state.question.present &&
         _bridge_state.question.provider == pending.provider &&
         std::strcmp(_bridge_state.question.session_id.data(), pending.session_id.data()) == 0);
    if (onIt) {
        _reminder.clear();
        return;
    }
    const bool inputIdle = !_touch_tracking && _last_touch_state == LV_INDEV_STATE_REL &&
                           GetHAL().btnA.isReleased() && GetHAL().btnB.isReleased();
    if (!inputIdle) return;
    // Never covered: dictation, a pairing code, or a decision being made. The
    // reminder (and its one ring) waits until the wearer leaves.
    const bool busy = _screen == Screen::Recording || _screen == Screen::Review || _screen == Screen::Pairing ||
                      _screen == Screen::Approval || _screen == Screen::Question;
    const vibecoding::ReminderStep step =
        _reminder.step(busy ? vibecoding::ReminderSurface::Voice : vibecoding::ReminderSurface::Foreground);
    if (step.action == vibecoding::ReminderAction::Notify) {
        // An input, an error, a finished run or a bare wait: ring (or only
        // buzz) once and leave it in the inbox (the Home badge already
        // counts it). It stays pending so an
        // approval or question arriving for it still opens.
        if (step.ring) ringReminder(pending.kind);
        return;
    }
    if (step.action != vibecoding::ReminderAction::Open) return;
    if (step.ring) ringReminder(pending.kind);
    // Shown now: leaving its page later is "later", never a second showing.
    _scratch_alert = pending;
    _reminder.clear();
    showAlert(_scratch_alert);
}

void AppVibeCoding::showAlert(const vibecoding::AttentionAlert& alert)
{
    // The page itself when the Watch can answer; a short loading page while
    // the approval/question still trails its task row.
    _alert_shown = alert;
    if (openAlertOnWatch(_alert_shown, true)) return;
    armInputGuard();
    _alert_shown_ms = GetHAL().millis();
    _screen = Screen::Alert;
    LvglLockGuard lock;
    rebuild();
}

bool AppVibeCoding::openAlertOnWatch(const vibecoding::AttentionAlert& alert, bool automatic)
{
    if (!alert.valid) return false;
    const char* session = alert.session_id.data();
    const auto& approval = _bridge_state.approval;
    const auto& question = _bridge_state.question;
    const uint32_t lease = _bridge_state.controller_lease_epoch;
    // Opening by itself never brings back a request the wearer already left
    // or answered; an explicit tap still may.
    const bool hasApproval = approval.present && approval.provider == alert.provider &&
                             std::strcmp(approval.session_id.data(), session) == 0 &&
                             !approvalUi.isSubmitted(approval, lease) &&
                             (!automatic || (!approvalUi.isDeferred(approval, lease) &&
                                             !_attention.isSettled(approval.provider, session,
                                                                   approval.request_id.data())));
    const bool hasQuestion = question.present && question.provider == alert.provider &&
                             std::strcmp(question.session_id.data(), session) == 0 &&
                             (!automatic ||
                              !_attention.isSettled(question.provider, session, question.request_id.data()));
    if (!hasApproval && !hasQuestion) return false;
    // The alert's kind picks the first screen to try.
    if (alert.kind == vibecoding::AlertKind::Question && hasQuestion) {
        return openQuestionFor(alert.provider, session) || (hasApproval && openApprovalFor(alert.provider, session));
    }
    return (hasApproval && openApprovalFor(alert.provider, session)) ||
           (hasQuestion && openQuestionFor(alert.provider, session));
}

void AppVibeCoding::activateAlert()
{
    // A tap: answer here when the Watch can, otherwise bring the conversation
    // forward on the computer.
    _scratch_alert = _alert_shown;
    if (openAlertOnWatch(_scratch_alert, false)) return;
    const vibecoding::AttentionAlert& alert = _scratch_alert;
    _alert_shown = {};
    openOnComputer(alert.provider, alert.task_id[0] != '\0' ? alert.task_id.data() : alert.session_id.data(),
                   alert.host_id.data(), alert.session_id.data());
}

void AppVibeCoding::closeAlert()
{
    // Later: the session stays waiting; its latch keeps it from ringing again.
    _alert_shown = {};
    setScreen(Screen::Home);
}

void AppVibeCoding::updateAlertScreen(uint32_t now)
{
    if (_screen != Screen::Alert) return;
    // Gone, or the request never followed: the session (if still waiting)
    // stays in the inbox.
    if (!vibecoding::AttentionReminderPolicy::stillWaiting(_bridge_state, _alert_shown) ||
        static_cast<uint32_t>(now - _alert_shown_ms) >= alertLoadingTimeoutMs) {
        closeAlert();
        return;
    }
    // The approval/question trailing its task row has arrived: switch to its
    // page, but only between touches so a release cannot land on a decision.
    vibecoding::AttentionReminderPolicy::upgrade(_bridge_state, _alert_shown);
    if (_alert_shown.kind != vibecoding::AlertKind::Approval && _alert_shown.kind != vibecoding::AlertKind::Question) {
        return;
    }
    const bool inputIdle = !_touch_tracking && _last_touch_state == LV_INDEV_STATE_REL &&
                           GetHAL().btnA.isReleased() && GetHAL().btnB.isReleased();
    if (inputIdle) openAlertOnWatch(_alert_shown, true);
}

bool AppVibeCoding::openApprovalFor(vibecoding::ProviderId provider, const char* sessionId)
{
    const auto& approval = _bridge_state.approval;
    if (!approval.present || approval.provider != provider ||
        std::strcmp(approval.session_id.data(), sessionId) != 0 || !approvalUi.open()) {
        return false;
    }
    armInputGuard();
    _approval_details_open = false;
    _screen = Screen::Approval;
    LvglLockGuard lock;
    rebuild();
    return true;
}

bool AppVibeCoding::openQuestionFor(vibecoding::ProviderId provider, const char* sessionId)
{
    const auto& question = _bridge_state.question;
    if (!question.present || question.provider != provider ||
        std::strcmp(question.session_id.data(), sessionId) != 0) {
        return false;
    }
    // Not answerable here still opens the screen; it says where to answer.
    _question_wizard.begin(question);
    _question_request = question.request_id;
    _question_submitting = false;
    _question_error = nullptr;
    _question_retry_allowed = false;
    armInputGuard();
    _screen = Screen::Question;
    LvglLockGuard lock;
    rebuild();
    return true;
}

void AppVibeCoding::openOnComputer(vibecoding::ProviderId provider, const char* sourceId, const char* hostId,
                                   const char* sessionId)
{
    const bool queued = requestDesktopFocus("task", provider, sourceId, hostId, sessionId);
    _home_toast = queued ? "OPENED ON COMPUTER" : "COMPUTER NOT REACHED";
    _home_toast_until_ms = GetHAL().millis() + 3000;
    _screen = Screen::Home;
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::leaveApprovalUndecided()
{
    const auto& approval = _bridge_state.approval;
    if (approval.present) {
        _attention.settleRequest(approval.provider, approval.session_id.data(), approval.request_id.data());
    }
    approvalUi.defer();
}

void AppVibeCoding::closeQuestion(bool settle)
{
    const auto& question = _bridge_state.question;
    if (settle && question.present && question.request_id == _question_request) {
        _attention.settleRequest(question.provider, question.session_id.data(), question.request_id.data());
    }
    _question_wizard = {};
    _question_request = {};
    _question_submitting = false;
    _question_error = nullptr;
    _question_retry_allowed = false;
    setScreen(Screen::Home);
}

void AppVibeCoding::submitQuestion()
{
    const auto& question = _bridge_state.question;
    if (!_question_wizard.matches(question)) {
        GetHAL().vibrate(120, 65);
        closeQuestion(false);
        return;
    }
    vibecoding::DeviceCommand command;
    command.type = vibecoding::DeviceCommandType::QuestionAnswer;
    command.provider = question.provider;
    command.controller_lease_epoch = _bridge_state.controller_lease_epoch;
    command.host_id = question.host_id.data();
    command.session_id = question.session_id.data();
    command.request_id = question.request_id.data();
    // Each submission gets its own number; only its receipt is read back, so a
    // late answer to an earlier try can never decide a retry's outcome.
    if (++_question_submit_seq == 0) ++_question_submit_seq;
    command.local_seq = _question_submit_seq;
    if (!_question_wizard.fillAnswers(command)) {
        GetHAL().vibrate(120, 65);
        return;
    }
    const bool queued = vibecoding::GetWatchBridgeReceiver().queueCommand(command);
    mclog::tagInfo(getAppInfo().name, "question answer {}", queued ? "queued" : "rejected");
    if (queued) {
        _question_submitting = true;
        _question_submit_ms = GetHAL().millis();
        _question_error = nullptr;
        GetHAL().vibrate(40);
    } else {
        _question_error = "NOT CONNECTED";
        _question_retry_allowed = true;
        GetHAL().vibrate(120, 65);
    }
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::updateQuestion(uint32_t now)
{
    if (_screen != Screen::Question) return;
    if (_question_submitting) {
        const vibecoding::CommandOutcome outcome = vibecoding::GetWatchBridgeReceiver().questionAnswerOutcome(_question_submit_seq);
        if (outcome == vibecoding::CommandOutcome::Accepted) {
            GetHAL().vibrate(80, 60);
            const vibecoding::ProviderId provider = _bridge_state.question.provider;
            std::array<char, 257> session = {};
            std::snprintf(session.data(), session.size(), "%s", _bridge_state.question.session_id.data());
            const bool answered = _bridge_state.question.present && _bridge_state.question.request_id == _question_request;
            closeQuestion(true);
            if (answered) clearSettledWaitLocally(provider, session.data(), vibecoding::SettledWait::Question);
            _home_toast = "ANSWER SENT";
            _home_toast_until_ms = now + 3000;
            LvglLockGuard lock;
            rebuild();
            return;
        }
        if (outcome == vibecoding::CommandOutcome::Rejected) {
            _question_error = "NOT ACCEPTED";
            _question_retry_allowed = false;
        } else if (outcome == vibecoding::CommandOutcome::Failed) {
            _question_error = "SEND FAILED";
            _question_retry_allowed = true;
        } else if (now - _question_submit_ms >= questionReplyTimeoutMs) {
            _question_error = "NO REPLY";
            _question_retry_allowed = true;
        } else {
            return;
        }
        _question_submitting = false;
        GetHAL().vibrate(120, 65);
        LvglLockGuard lock;
        rebuild();
        return;
    }
    if (_question_error) return;  // Stays until the wearer acts on it.
    // The question was answered elsewhere, withdrawn or replaced: leave. A
    // replacement raises its own reminder.
    const auto& question = _bridge_state.question;
    const bool stillThere = question.present && question.request_id == _question_request &&
                            (!_question_wizard.active() || _question_wizard.matches(question));
    if (!stillThere) closeQuestion(false);
}

void AppVibeCoding::onClose()
{
    mclog::tagInfo(getAppInfo().name, "on close");
    // Leaving a decision screen without deciding is "later", never a decision.
    if (_screen == Screen::Approval) {
        leaveApprovalUndecided();
    } else if (_screen == Screen::Question && !_question_submitting) {
        const auto& question = _bridge_state.question;
        if (question.present && question.request_id == _question_request) {
            _attention.settleRequest(question.provider, question.session_id.data(), question.request_id.data());
        }
    }
    _question_wizard = {};
    _question_submitting = false;
    _question_error = nullptr;
    // A reminder not yet shown stays pending and opens on the next open; one
    // already on screen (the Alert page) was "later".
    _alert_shown = {};
    vibecoding::GetWatchBridgePairingService().cancel();
    vibecoding::GetWatchBridgeReceiver().cancelVoiceUpload();
    GetHAL().cancelVoiceCapture();
    GetHAL().discardVoiceCapture();
    _key_manager.reset();

    LvglLockGuard lock;
    clearView();
    if (_root) {
        lv_obj_delete(_root);
        _root = nullptr;
    }
}

void AppVibeCoding::clearView()
{
    _fft_view.reset();
    _time_label    = nullptr;
    _battery_label = nullptr;
    _charging_icon = nullptr;
    _pet_image     = nullptr;
    _pet_reaction_asset = nullptr;
    _active_label  = nullptr;
    _home_unread_pill = nullptr;
    _recording_label = nullptr;
    _recording_stage_label = nullptr;
    _recording_hint_label = nullptr;
    _recording_partial_label = nullptr;
    _pet_reaction_until_ms = 0;
    _scroll_area = nullptr;
    _question_rows = {};
    _question_marks = {};
    _question_ticks = {};
    _approval_details_btn = nullptr;
    _approval_allow_btn = nullptr;
    _approval_interrupt_btn = nullptr;
    _inbox_rows = {};
    _inbox_row_count = 0;
    if (_root) {
        lv_obj_clean(_root);
    }
}

void AppVibeCoding::rebuild()
{
    clearView();
    switch (_screen) {
        case Screen::Tasks:
            buildTasks();
            break;
        case Screen::Recording:
            buildRecording();
            break;
        case Screen::Review:
            buildReview();
            break;
        case Screen::Notifications:
            buildNotifications();
            break;
        case Screen::Settings:
            buildSettings();
            break;
        case Screen::Connection:
            buildConnection();
            break;
        case Screen::Hosts:
            buildHosts();
            break;
        case Screen::Pairing:
            buildPairing();
            break;
        case Screen::Approval:
            buildApproval();
            break;
        case Screen::Question:
            buildQuestion();
            break;
        case Screen::Alert:
            buildAlert();
            break;
        default:
            buildHome();
            break;
    }
    updateStatusText();
}

void AppVibeCoding::buildArc(int startAngle, int endAngle, uint32_t color, int width, int diameter)
{
    lv_obj_t* arc = lv_arc_create(_root);
    lv_obj_set_size(arc, diameter, diameter);
    lv_obj_align(arc, LV_ALIGN_CENTER, 0, 0);
    lv_arc_set_bg_angles(arc, startAngle, endAngle);
    lv_obj_set_style_arc_color(arc, lv_color_hex(color), LV_PART_MAIN);
    lv_obj_set_style_arc_width(arc, width, LV_PART_MAIN);
    lv_obj_set_style_arc_rounded(arc, true, LV_PART_MAIN);
    lv_obj_set_style_arc_opa(arc, LV_OPA_TRANSP, LV_PART_INDICATOR);
    lv_obj_remove_style(arc, nullptr, LV_PART_KNOB);
    lv_obj_remove_flag(arc, LV_OBJ_FLAG_CLICKABLE);
}

void AppVibeCoding::buildShoulderArc(int startAngle, int endAngle, uint32_t color)
{
    buildArc(startAngle, endAngle, color, 12, 430);
}

void AppVibeCoding::buildProviderHeader()
{
    lv_obj_t* row = lv_obj_create(_root);
    lv_obj_set_size(row, 198, 40);
    lv_obj_align(row, LV_ALIGN_TOP_MID, 0, 67);
    lv_obj_set_style_bg_opa(row, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(row, 0, 0);
    lv_obj_set_style_pad_all(row, 0, 0);
    lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);

    struct ProviderTab {
        vibecoding::ProviderId provider;
        int width;
        int left;
    };
    // The three capsules overlap like a compact card stack. The selected one is
    // created last so it sits above both neighbours without consuming the whole
    // top shoulder of the round display.
    constexpr std::array<ProviderTab, vibecoding::kProviderCount> tabs = {{
        // Equal geometry and an equal 22 px horizontal step make every covered
        // colour shoulder exactly the same width, regardless of which provider
        // is in front. The 118 px stack remains centred in the 198 px header.
        { vibecoding::ProviderId::Codex, 74, 40 },
        { vibecoding::ProviderId::Claude, 74, 62 },
        { vibecoding::ProviderId::Dsh, 74, 84 },
    }};
    const auto drawTab = [&](const ProviderTab& tab, bool active) {
        const uint32_t fill = providerTabFill(tab.provider);
        // Every capsule shares one baseline and one border. Offsetting the
        // covered ones by a pixel or two, and outlining them in a colour that
        // vanished on the white Codex fill but showed on orange and blue, made
        // the stack read as uneven. A black edge disappears against the
        // background and leaves a clean cut where one capsule overlaps the next.
        lv_obj_t* segment = addPill(row, tab.width, 32, fill, colorBlack,
                                    LV_ALIGN_LEFT_MID, tab.left, 0);
        lv_obj_set_style_border_width(segment, 2, 0);
        // A covered tab is a colour-coded shoulder, not a second candidate for
        // the foreground. Showing all three names made the right-most rounded
        // cap look selected even when its object was correctly underneath.
        if (active) {
            addFixedBoldLabel(segment, providerTitle(tab.provider), &lv_font_montserrat_14,
                              providerTabText(tab.provider), tab.width - 8, 26,
                              LV_ALIGN_CENTER, 0, 0);
        }
    };
    // Paint the far inactive card first and the near inactive card second. This
    // keeps a distinct colour shoulder visible on both sides instead of allowing
    // one inactive capsule to cover the other completely. The active card is
    // always last and therefore remains fully legible.
    const std::array<std::size_t, 2> inactiveOrder =
        _provider == vibecoding::ProviderId::Codex ? std::array<std::size_t, 2>{2, 1}
      : _provider == vibecoding::ProviderId::Claude ? std::array<std::size_t, 2>{0, 2}
                                                    : std::array<std::size_t, 2>{0, 1};
    drawTab(tabs[inactiveOrder[0]], false);
    drawTab(tabs[inactiveOrder[1]], false);
    drawTab(tabs[static_cast<std::size_t>(_provider)], true);
}

void AppVibeCoding::buildDrawerHints()
{
    if (_screen == Screen::Home) {
        // The unread count sits under the pet, in the status line (buildHome).
        addLabel(_root, LV_SYMBOL_DOWN, &lv_font_montserrat_18, colorMuted, LV_ALIGN_TOP_MID, 0, 43);
        addLabel(_root, LV_SYMBOL_UP, &lv_font_montserrat_18, colorMuted, LV_ALIGN_BOTTOM_MID, 0, -6);
    } else if (_screen == Screen::Settings) {
        addLabel(_root, LV_SYMBOL_DOWN, &lv_font_montserrat_18, colorMuted, LV_ALIGN_BOTTOM_MID, 0, -6);
    }
}

static void addKeyLabel(lv_obj_t* parent, const char* text, uint32_t color, bool left)
{
    // Inset to x=100 on the decision pages: at the usual x=68 the top bezel's
    // curve clipped the first letter. Coloured like the arc above its key.
    for (int pass = 0; pass < 2; ++pass) {
        lv_obj_t* label = addFixedLabel(parent, text, &lv_font_montserrat_16, color, 110, 22,
                                        left ? LV_ALIGN_TOP_LEFT : LV_ALIGN_TOP_RIGHT,
                                        (left ? 100 : -100) + (pass == 0 ? 1 : 0), 64);
        lv_obj_set_style_text_align(label, left ? LV_TEXT_ALIGN_LEFT : LV_TEXT_ALIGN_RIGHT, 0);
        lv_obj_set_style_text_letter_space(label, 1, 0);
    }
}

static void addKeyChip(lv_obj_t* parent, const char* text, uint32_t color, bool left)
{
    // An outlined capsule in the key's own colour, under the arc of that key.
    if (!text || !text[0]) return;
    lv_obj_t* chip = lv_obj_create(parent);
    lv_obj_set_size(chip, LV_SIZE_CONTENT, 30);
    lv_obj_set_style_radius(chip, 15, 0);
    lv_obj_set_style_bg_opa(chip, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_color(chip, lv_color_hex(color), 0);
    lv_obj_set_style_border_width(chip, 2, 0);
    lv_obj_set_style_pad_hor(chip, 12, 0);
    lv_obj_set_style_pad_ver(chip, 0, 0);
    lv_obj_remove_flag(chip, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(chip, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_align(chip, left ? LV_ALIGN_TOP_LEFT : LV_ALIGN_TOP_RIGHT, left ? 96 : -96, 64);
    lv_obj_t* label = lv_label_create(chip);
    lv_label_set_text(label, text);
    lv_obj_set_style_text_font(label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_text_letter_space(label, 1, 0);
    lv_obj_align(label, LV_ALIGN_CENTER, 0, 0);
}

void AppVibeCoding::buildDecisionKeys(const char* leftAction, const char* rightAction, bool chips)
{
    // Decision pages have no clock: the top belongs to the request. The arcs
    // sit right on the bezel (r=228) so the inset key hints clear them.
    buildArc(214, 233, colorLeftKey, 9, 456);
    buildArc(307, 326, colorRightKey, 9, 456);
    if (chips) {
        addKeyChip(_root, leftAction, colorLeftKey, true);
        addKeyChip(_root, rightAction, colorRightKey, false);
    } else {
        addKeyLabel(_root, leftAction, colorLeftKey, true);
        addKeyLabel(_root, rightAction, colorRightKey, false);
    }
}

void AppVibeCoding::buildDecisionMeta(const char* text, const char* cjk, uint32_t color)
{
    // One line at the very top: "1 / 2 · 环境", "DSH · APPROVAL".
    lv_obj_t* row = addBox(_root);
    lv_obj_set_size(row, LV_SIZE_CONTENT, 26);
    lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
    lv_obj_set_flex_align(row, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_column(row, 6, 0);
    lv_obj_align(row, LV_ALIGN_TOP_MID, 0, 22);
    lv_obj_t* label = lv_label_create(row);
    lv_label_set_text(label, text);
    lv_obj_set_style_text_font(label, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_text_letter_space(label, 1, 0);
    if (cjk && cjk[0]) {
        lv_obj_t* tail = lv_label_create(row);
        lv_label_set_text(tail, cjk);
        lv_label_set_long_mode(tail, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_font(tail, &vibecoding_cjk_22, 0);
        lv_obj_set_style_text_color(tail, lv_color_hex(color), 0);
        // The bezel narrows fast up here; a long heading ends in dots.
        lv_obj_set_size(tail, LV_SIZE_CONTENT, lv_font_get_line_height(&vibecoding_cjk_22));
        lv_obj_set_style_max_width(tail, 140, 0);
    }
}

void AppVibeCoding::buildChrome(const char* leftAction, const char* rightAction, bool showProvider,
                                bool coloredKeys)
{
    _time_label = addLabel(_root, "--:--", &lv_font_montserrat_18, colorWhite, LV_ALIGN_TOP_MID, 0, 16);
    if (showProvider) {
        buildProviderHeader();
    }
    buildDrawerHints();

    buildShoulderArc(214, 233, colorLeftKey);
    buildShoulderArc(307, 326, colorRightKey);
    // y=94, not 106: at 106 the 26 px tall label ran to 132 while the first task
    // row starts at 128, so the key hints and the list actually overlapped by
    // four pixels. 94 leaves an 8 px gap on the densest screen.
    addFixedBoldLabel(_root, leftAction, &lv_font_montserrat_16, coloredKeys ? colorLeftKey : colorWhite, 86, 26,
                      LV_ALIGN_TOP_LEFT, 68, 94);
    addFixedBoldLabel(_root, rightAction, &lv_font_montserrat_16, coloredKeys ? colorRightKey : colorWhite, 86, 26,
                      LV_ALIGN_TOP_RIGHT, -68, 94);

    _battery_label = addFixedLabel(_root, "--%", &lv_font_montserrat_18, colorWhite, 64, 24,
                                   LV_ALIGN_BOTTOM_MID, 0, -25);
    _charging_icon = lv_image_create(_root);
    lv_image_set_src(_charging_icon, &icon_bat_lightning);
    lv_obj_align(_charging_icon, LV_ALIGN_BOTTOM_MID, -30, -29);
    lv_obj_add_flag(_charging_icon, LV_OBJ_FLAG_HIDDEN);
}

/** Daily rail levels run 0..kUsageMaxLevel: 0 is no usage, the top is the heaviest. */
constexpr uint8_t kUsageMaxLevel = 4;

/**
 * One of five usage shades on a single hue: level 0 is the grey-white bare rail,
 * level kUsageMaxLevel the provider colour, and the three between are even
 * blends. Amount is read from how saturated the provider colour gets, so the
 * rails never introduce a colour that belongs to another provider or a status.
 * The levels the Bridge sends sit on an absolute ladder rather than clustering
 * near the top, so a quarter-step blend between neighbours stays readable.
 */
uint32_t usageShade(uint8_t level, uint32_t providerColor)
{
    const uint32_t position = (level > kUsageMaxLevel ? kUsageMaxLevel : level) * 255U / kUsageMaxLevel;
    const auto channel = [&](int shift) {
        const uint32_t from = (colorConsumed >> shift) & 0xFFU;
        const uint32_t to = (providerColor >> shift) & 0xFFU;
        return (from * (255U - position) + to * position) / 255U;
    };
    return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

// Spend gauges carry a tone (1 normal, 2 high, 3 very high) that maps onto the
// upper three shades; subscription quotas carry none and use the full colour.
static uint32_t quotaFillColor(uint8_t tone, uint32_t providerColor)
{
    return tone >= 1 && tone <= 3 ? usageShade(static_cast<uint8_t>(tone + 1), providerColor) : providerColor;
}

void AppVibeCoding::buildQuotaArcs()
{
    const uint32_t providerColor = colorForProvider(_provider);
    const auto& summary = currentProviderSummary();
    const auto& left = summary.left_quota;
    const auto& right = summary.right_quota;
    const uint32_t leftFill = quotaFillColor(left.tone, providerColor);
    const uint32_t rightFill = quotaFillColor(right.tone, providerColor);
    // One stroke width for the bare rail and everything drawn on it, so a
    // filled rail reads as the same line changing colour, not a thicker one.
    constexpr int kRailWidth = 7;
    buildArc(135, 205, colorConsumed, kRailWidth);
    buildArc(335, 55, colorConsumed, kRailWidth);
    if (left.mode == vibecoding::QuotaMode::Remaining && left.remaining_ratio > 0.0F) {
        const int remainingDegrees = static_cast<int>(std::round(70.0F * left.remaining_ratio));
        // LVGL angles advance clockwise. On the left edge 135 degrees is the
        // lower endpoint and 205 degrees is the upper endpoint, so remaining
        // capacity grows bottom-to-top while consumed capacity stays above it.
        buildArc(135, 135 + remainingDegrees, leftFill, kRailWidth);
    }
    if (right.mode == vibecoding::QuotaMode::Remaining && right.remaining_ratio > 0.0F) {
        const int remainingDegrees = static_cast<int>(std::round(80.0F * right.remaining_ratio));
        int start = 55 - remainingDegrees;
        if (start < 0) {
            start += 360;
        }
        buildArc(start, 55, rightFill, kRailWidth);
    } else if (right.mode == vibecoding::QuotaMode::Counter) {
        // A token counter has no denominator, so it cannot encode a consumed
        // ratio. A full brand-color rail distinguishes verified counter data
        // from an unavailable (gray-only) quota.
        buildArc(335, 55, providerColor, kRailWidth);
    } else if (right.mode == vibecoding::QuotaMode::Daily) {
        // Seven whole days down the rail. 335 degrees is the upper endpoint and
        // 55 the lower one, so the oldest day sits at the top and yesterday at
        // the bottom - the direction the week is read in.
        //
        // The segments butt up against each other with no gap: the rail is one
        // arc whose colour changes, not seven separate marks. Each boundary is
        // computed from the exact fraction rather than a fixed width, so the
        // rounding is spread across the column and the last day still ends on
        // 55 instead of leaving a wedge of bare rail.
        constexpr int kSpan = 80;
        constexpr int kDays = static_cast<int>(vibecoding::kQuotaDailyLevels);
        for (int day = 0; day < kDays; ++day) {
            const uint8_t level = right.daily_levels[static_cast<std::size_t>(day)];
            if (level == 0) {
                // The plain rail already drawn underneath is the "no usage" state.
                continue;
            }
            int start = 335 + (day * kSpan + kDays / 2) / kDays;
            int end = 335 + ((day + 1) * kSpan + kDays / 2) / kDays;
            if (start >= 360) start -= 360;
            if (end >= 360) end -= 360;
            buildArc(start, end, usageShade(level, providerColor), kRailWidth);
        }
    }

    char leftPrimary[25] = {};
    char leftSuffix[17] = {};
    char rightPrimary[25] = {};
    char rightSuffix[17] = {};
    splitQuotaValue(left.value_text.data(), leftPrimary, sizeof(leftPrimary), leftSuffix, sizeof(leftSuffix));
    splitQuotaValue(right.value_text.data(), rightPrimary, sizeof(rightPrimary), rightSuffix, sizeof(rightSuffix));

    addFixedLabel(_root, left.label.data(), &lv_font_montserrat_14, providerColor,
                  72, 20, LV_ALIGN_LEFT_MID, 40, -20);
    addFixedBoldLabel(_root, leftPrimary, &lv_font_montserrat_16, providerColor,
                      72, 22, LV_ALIGN_LEFT_MID, 40, 4);
    addFixedLabel(_root, leftSuffix, &lv_font_montserrat_14, providerColor,
                  72, 20, LV_ALIGN_LEFT_MID, 40, 28);
    addFixedLabel(_root, right.label.data(), &lv_font_montserrat_14, providerColor,
                  72, 20, LV_ALIGN_RIGHT_MID, -40, -20);
    addFixedBoldLabel(_root, rightPrimary, &lv_font_montserrat_16, providerColor,
                      72, 22, LV_ALIGN_RIGHT_MID, -40, 4);
    addFixedLabel(_root, rightSuffix, &lv_font_montserrat_14, providerColor,
                  72, 20, LV_ALIGN_RIGHT_MID, -40, 28);

    // The reset line only appears when the provider actually reported one, so a
    // provider without a machine-readable reset shows nothing rather than a
    // placeholder date.
    if (left.reset_text[0] != '\0') {
        addFixedLabel(_root, left.reset_text.data(), &lv_font_montserrat_10, colorMuted,
                      86, 16, LV_ALIGN_LEFT_MID, 40, 50);
    }
    // The daily rail has no reset instant of its own, so the line under it
    // carries the reset credits instead - the one number that tells the wearer
    // whether a spent window can be restored early.
    const char* rightFooter = right.mode == vibecoding::QuotaMode::Daily
                                  ? right.detail_text.data()
                                  : right.reset_text.data();
    if (rightFooter[0] != '\0') {
        addFixedLabel(_root, rightFooter, &lv_font_montserrat_10, colorMuted,
                      86, 16, LV_ALIGN_RIGHT_MID, -40, 50);
    }
}

void AppVibeCoding::buildHome()
{
    buildChrome("Task", "Voice");
    buildQuotaArcs();

    // lv_gif, not lv_image: the pets are animated now. It subclasses lv_image, so
    // the scale and align calls below still apply.
    //
    // RGB565 rather than the ARGB8888 default. Both pets are drawn on opaque
    // black, so the alpha channel would carry nothing while doubling the decode
    // buffer from 28 KB to 56 KB - and internal RAM is the one resource this
    // project has none of. Setting the format before the source avoids
    // allocating that buffer twice.
    _pet_image = lv_gif_create(_root);
    lv_gif_set_color_format(_pet_image, LV_COLOR_FORMAT_RGB565);
    lv_gif_set_src(_pet_image, resolvePetAsset(currentPetAssetId()));
    lv_image_set_scale(_pet_image, petIdleScale);
    lv_obj_align(_pet_image, LV_ALIGN_CENTER, 0, petYOffset());
    char active[24] = {};
    std::snprintf(active, sizeof(active), "%u RUNNING",
                  static_cast<unsigned>(currentProviderSummary().active_count));
    // y=128 on a 466 px screen. The enlarged pet reaches 101.6 px below centre,
    // and the old y=91 put this 28 px box at +77, overlapping the figure by
    // 24.6 px; even before the pet grew the gap was only 1.5 px. 128 leaves a
    // 12 px gap below the pet and still clears the battery readout by 42 px.
    _active_label = addFixedLabel(_root, _home_toast ? _home_toast : active, &lv_font_montserrat_18,
                                  _home_toast ? colorRightKey : colorWhite, 260, 28,
                                  LV_ALIGN_CENTER, 0, 128);

    // Unread inbox rows: a "2 NEW" capsule leading the same line, coloured by
    // the most urgent of them (red error, orange waiting, green only finished).
    vibecoding::collectPending(_bridge_state, _inbox);
    const std::size_t unread = vibecoding::unreadCount(_inbox, _inbox_read);
    _home_unread_pill = nullptr;
    if (unread > 0) {
        char count[12] = {};
        if (unread > 9) {
            std::snprintf(count, sizeof(count), "9+ NEW");
        } else {
            std::snprintf(count, sizeof(count), "%u NEW", static_cast<unsigned>(unread));
        }
        lv_point_t size = {};
        lv_text_get_size(&size, count, &lv_font_montserrat_14, 0, 0, LV_COORD_MAX, LV_TEXT_FLAG_NONE);
        // +1 for the double-struck bold, 10 px of capsule either side.
        const int width = static_cast<int>(size.x) + 1 + 20;
        const uint32_t fill = vibecoding::statusColor(vibecoding::unreadTone(_inbox, _inbox_read));
        _home_unread_pill = addPill(_root, width, homeUnreadPillHeight, fill, fill, LV_ALIGN_CENTER, 0, 128);
        lv_obj_remove_flag(_home_unread_pill, LV_OBJ_FLAG_CLICKABLE);
        addFixedBoldLabel(_home_unread_pill, count, &lv_font_montserrat_14, colorBlack, width - 4, 18,
                          LV_ALIGN_CENTER, 0, 1);
    }
    layoutHomeStatusRow();
}

void AppVibeCoding::layoutHomeStatusRow()
{
    // Nothing unread: the status text alone, exactly as it always sat.
    if (!_active_label) return;
    if (!_home_unread_pill) {
        lv_label_set_long_mode(_active_label, LV_LABEL_LONG_CLIP);
        lv_obj_set_width(_active_label, 260);
        lv_obj_align(_active_label, LV_ALIGN_CENTER, 0, 128);
        return;
    }
    // Capsule left, status text right, centred together. The line spans
    // y = 347..375 on the 466 px round screen, where the bezel still leaves 369 px;
    // homeStatusRowWidth keeps ~20 px clear each side. Text that does not fit
    // ends in "...".
    const int pillWidth = static_cast<int>(lv_obj_get_style_width(_home_unread_pill, LV_PART_MAIN));
    lv_point_t size = {};
    lv_text_get_size(&size, lv_label_get_text(_active_label), &lv_font_montserrat_18, 0, 0, LV_COORD_MAX,
                     LV_TEXT_FLAG_NONE);
    const int textWidth = std::min(static_cast<int>(size.x) + 2, homeStatusRowWidth - pillWidth - homeStatusGap);
    const int left = -(pillWidth + homeStatusGap + textWidth) / 2;
    // The label's 28 px box draws its one line from the top: centre the
    // capsule on that line, not on the box.
    const int lineCentre = 128 - 14 + static_cast<int>(lv_font_get_line_height(&lv_font_montserrat_18)) / 2;
    lv_obj_align(_home_unread_pill, LV_ALIGN_CENTER, left + pillWidth / 2, lineCentre);
    lv_label_set_long_mode(_active_label, LV_LABEL_LONG_DOT);
    lv_obj_set_width(_active_label, textWidth);
    lv_obj_align(_active_label, LV_ALIGN_CENTER, left + pillWidth + homeStatusGap + textWidth / 2, 128);
}

// Task and notification lists show four rows a page; a tap opens a row, the
// right shoulder turns the page (wrapping), and a single page needs neither.
constexpr std::size_t listPageRows = 4;

static std::size_t listPageCount(std::size_t rows)
{
    return rows == 0 ? 1 : (rows + listPageRows - 1) / listPageRows;
}

/** Clamps a stored page to the list as it is now; returns the first row index. */
static std::size_t listPageStart(uint8_t& page, std::size_t rows)
{
    if (page >= listPageCount(rows)) page = 0;
    return static_cast<std::size_t>(page) * listPageRows;
}

static void addListPageIndicator(lv_obj_t* root, uint8_t page, std::size_t rows)
{
    const std::size_t pages = listPageCount(rows);
    if (pages <= 1) return;
    char text[24] = {};
    std::snprintf(text, sizeof(text), "%u/%u", static_cast<unsigned>(page + 1), static_cast<unsigned>(pages));
    // Between the shoulder labels, above the first row.
    addLabel(root, text, &lv_font_montserrat_14, colorMuted, LV_ALIGN_TOP_MID, 0, 104);
}

void AppVibeCoding::buildTasks()
{
    const std::size_t total = visibleTaskCount();
    const std::size_t first = listPageStart(_task_page, total);
    buildChrome("Back", listPageCount(total) > 1 ? "Next" : "", false);
    addLabel(_root, "TASKS", &lv_font_montserrat_24, colorWhite, LV_ALIGN_TOP_MID, 0, 70);
    addListPageIndicator(_root, _task_page, total);

    const std::size_t rowCount = std::min<std::size_t>(total - first, listPageRows);
    if (rowCount == 0) {
        addLabel(_root, "NO TASKS", &lv_font_montserrat_16, colorMuted, LV_ALIGN_CENTER, 0, 20);
    }
    for (std::size_t i = 0; i < rowCount; ++i) {
        const vibecoding::TaskRow* task = visibleTask(first + i);
        if (!task) {
            continue;
        }
        const int y = 128 + static_cast<int>(i) * 60;
        const bool selected = first + i == _selected_task_index;
        lv_obj_t* row = addPill(_root, 334, 53, selected ? colorPanelPicked : colorPanel,
                                selected ? colorWhite : colorPanelEdge, LV_ALIGN_TOP_MID, 0, y);
        if (selected) {
            lv_obj_set_style_border_width(row, 3, 0);
        }
        lv_obj_t* dot = lv_obj_create(row);
        lv_obj_set_size(dot, 12, 12);
        lv_obj_align(dot, LV_ALIGN_LEFT_MID, 14, 0);
        lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_bg_color(dot, lv_color_hex(taskStatusColor(*task)), 0);
        lv_obj_set_style_bg_opa(dot, LV_OPA_COVER, 0);
        lv_obj_set_style_border_width(dot, 0, 0);
        lv_obj_set_style_pad_all(dot, 0, 0);
        lv_obj_remove_flag(dot, LV_OBJ_FLAG_SCROLLABLE);
        // Clip two CJK glyphs short of the pill's edge. The row is a rounded
        // rectangle, so a title long enough to reach the right edge had its last
        // character drawn over the corner radius and off the background. The
        // label is sized and clipped rather than the string being cut: the
        // titles are UTF-8, and trimming bytes would split a multi-byte glyph.
        lv_obj_t* title = addLabel(row, task->title.data(), &vibecoding_cjk_22,
                                   colorWhite, LV_ALIGN_LEFT_MID, 36, 0);
        lv_label_set_long_mode(title, LV_LABEL_LONG_CLIP);
        lv_obj_set_width(title, 254);
        // addLabel centres its text. With no width set that is invisible, since
        // the label shrinks to fit; giving it a fixed width made every title
        // centre inside the row instead of starting at the dot. List rows read
        // left-aligned.
        lv_obj_set_style_text_align(title, LV_TEXT_ALIGN_LEFT, 0);
    }
    const auto focus = vibecoding::desktopFocusPresentation(
        vibecoding::GetWatchBridgeReceiver().desktopFocusOutcome());
    if (focus.selected) {
        addFixedLabel(_root, focus.detail, &lv_font_montserrat_14, colorMuted, 340, 20,
                      LV_ALIGN_BOTTOM_MID, 0, -62);
    }
}

void AppVibeCoding::buildRecording()
{
    _fft_view = std::make_unique<view::FftView>();
    _fft_view->init(_root);
    buildChrome("Cancel", "Finish");
    lv_obj_t* recording = addPill(_root, 170, 34, 0x171722, 0x817F97, LV_ALIGN_TOP_MID, 0, 126);
    _recording_label = addLabel(recording, "STARTING...", &lv_font_montserrat_14,
                                0xDEDDE4, LV_ALIGN_CENTER, 0, 0);
    const auto recordingUi = vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Recording);
    _recording_stage_label = addLabel(_root, recordingUi.stage, &lv_font_montserrat_18,
                                      colorWhite, LV_ALIGN_BOTTOM_MID, 0, -111);
    _recording_hint_label = addLabel(_root, recordingUi.hint, &lv_font_montserrat_14,
                                     colorMuted, LV_ALIGN_BOTTOM_MID, 0, -82);
    // ASR still streams in the background. Keep its text off the waveform until
    // the wearer explicitly presses Finish.
    _recording_partial_label = addLabel(_root, "", &vibecoding_cjk_22, colorMuted,
                                        LV_ALIGN_BOTTOM_MID, 0, -148);
    lv_obj_set_width(_recording_partial_label, recordingPartialWidth);
    lv_label_set_long_mode(_recording_partial_label, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(_recording_partial_label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_add_flag(_recording_partial_label, LV_OBJ_FLAG_HIDDEN);
    std::snprintf(_recording_status_shown.data(), _recording_status_shown.size(), "STARTING...");
    _recording_stage_shown = recordingUi.stage;
    _recording_hint_shown = recordingUi.hint;
    _recording_partial_shown.clear();
    _last_partial_poll_ms = 0;
    _recording_started_ms = GetHAL().millis();
    _voice_auto_submitted = false;
    _voice_finish_requested = false;
    _voice_finish_requested_ms = 0;
    _voice_finish_timed_out = false;
    _voice_restart_requested = false;
    _voice_queue_result = vibecoding::VoiceQueueResult::Queued;
    // Capture is a local Voice capability. A desktop target is resolved again
    // after Finish so discovery delay never turns the FFT into a fake recording.
    // A previous session may still hold the capture pipeline. Route that through
    // the retry path, which cancels, waits for a clean state and restarts -
    // calling startVoiceCapture() on top of it just fails silently, and the UI
    // showed "CAPTURE FAILED" on every entry until the device was rebooted.
    const Hal::VoiceCaptureStatus entryStatus = GetHAL().getVoiceCaptureStatus();
    if (vibecoding::needsVoiceCaptureCleanup(
            entryStatus == Hal::VoiceCaptureStatus::Capturing ||
            entryStatus == Hal::VoiceCaptureStatus::Finishing)) {
        _voice_restart_requested = true;
        lv_label_set_text(_recording_label, "STARTING...");
        return;
    }
    if (vibecoding::shouldStartLocalVoiceCapture(_voice_target_valid)) {
        if (!GetHAL().startVoiceCapture()) {
            lv_label_set_text(_recording_label, "VOICE UNAVAILABLE");
            lv_label_set_text(_recording_stage_label, "Capture unavailable");
            lv_label_set_text(_recording_hint_label, "Tap Cancel and try again");
            _voice_finish_timed_out = true;
        } else {
            // A new recording: never resume an earlier recording's failed upload.
            vibecoding::GetWatchBridgeReceiver().noteVoiceCaptureStarted();
            // Stream the upload alongside the recording. Queuing only after
            // Finish left the streaming cloud ASR idle for the whole recording
            // and made the user pay for the entire upload afterwards.
            prepareVoiceTarget();
            _voice_queue_result = vibecoding::GetWatchBridgeReceiver().queueVoiceUpload(_voice_target);
        }
    }
}

void AppVibeCoding::buildReview()
{
    const vibecoding::VoiceUploadSnapshot upload =
        vibecoding::GetWatchBridgeReceiver().voiceUploadSnapshot();
    const bool queueRejected = upload.status == vibecoding::VoiceUploadStatus::Idle &&
        _voice_queue_result != vibecoding::VoiceQueueResult::Queued;
    const char* rightAction = upload.status == vibecoding::VoiceUploadStatus::Failed || queueRejected ? "Send"
                            : upload.status == vibecoding::VoiceUploadStatus::Complete ? "Send"
                            : upload.status == vibecoding::VoiceUploadStatus::SubmitFailed ? "Done"
                            // Once the text is in the desktop field, the two useful
                            // actions are about that field, not about the recording:
                            // submit what landed, or clear it and start over.
                            // Delivery is automatic now, so Complete lasts only
                            // milliseconds and the wearer's eyes are already on
                            // the transcript. Blanking both shoulders for the
                            // whole submit left the text on screen with no
                            // labels at all, which read as the Watch having
                            // stopped. The actions that are about to become live
                            // are named instead; the status line above says the
                            // send is still in flight.
                            : upload.status == vibecoding::VoiceUploadStatus::Submitted ||
                              upload.status == vibecoding::VoiceUploadStatus::SubmitQueued ||
                              upload.status == vibecoding::VoiceUploadStatus::Submitting ? "Enter"
                            : upload.status == vibecoding::VoiceUploadStatus::Uploading ||
                              upload.status == vibecoding::VoiceUploadStatus::Processing ||
                              upload.status == vibecoding::VoiceUploadStatus::Queued ? "" : "Upload";
    buildChrome(upload.status == vibecoding::VoiceUploadStatus::Uploading ||
                upload.status == vibecoding::VoiceUploadStatus::Processing ||
                upload.status == vibecoding::VoiceUploadStatus::Queued ? "Cancel"
              : upload.status == vibecoding::VoiceUploadStatus::SubmitQueued ||
                upload.status == vibecoding::VoiceUploadStatus::Submitting ||
                upload.status == vibecoding::VoiceUploadStatus::Submitted ? "Reset" : "Retry",
                rightAction);
    const std::size_t capturedSamples = GetHAL().getVoiceCaptureSampleCount();
    char heading[48] = {};
    const char* bodyText = nullptr;
    char localSummary[192] = {};
    if (upload.status == vibecoding::VoiceUploadStatus::Complete && _voice_submit_rejected) {
        // Say why Send did nothing, but never at the cost of the transcript:
        // replacing it made a successful transcription look like a failed one.
        std::snprintf(heading, sizeof(heading), "PICK A TASK TO SEND");
        bodyText = upload.refined_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::Complete) {
        std::snprintf(heading, sizeof(heading), "REVIEW");
        bodyText = upload.refined_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::Submitting ||
               upload.status == vibecoding::VoiceUploadStatus::SubmitQueued) {
        std::snprintf(heading, sizeof(heading), "SENDING");
        bodyText = upload.refined_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::Submitted) {
        std::snprintf(heading, sizeof(heading), "SENT");
        bodyText = upload.refined_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::SubmitFailed) {
        // The transcript is the valuable part and is kept on screen; the reason
        // and the next step move into the heading and the hint line below it.
        const auto errorText = vibecoding::voiceErrorText(upload.error_code.c_str());
        std::snprintf(heading, sizeof(heading), "%s", errorText.heading);
        bodyText = upload.refined_text.empty() ? errorText.detail : upload.refined_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::Uploading ||
               upload.status == vibecoding::VoiceUploadStatus::Processing ||
               upload.status == vibecoding::VoiceUploadStatus::Queued) {
        // Keep the in-stream transcript visible after Finish. It is explicitly
        // display-only until the Bridge receives task-finished and returns the
        // reviewed text, but showing it removes the longest empty wait from the
        // interaction and makes clear that recognition is already progressing.
        std::snprintf(heading, sizeof(heading), "%s",
                      upload.partial_text.empty() ? "ANALYZING" : "FINALIZING");
        bodyText = upload.partial_text.empty() ? "" : upload.partial_text.c_str();
    } else if (upload.status == vibecoding::VoiceUploadStatus::Failed) {
        const auto errorText = vibecoding::voiceErrorText(upload.error_code.c_str());
        std::snprintf(heading, sizeof(heading), "%s", errorText.heading);
        bodyText = errorText.detail;
    } else if (queueRejected) {
        std::snprintf(heading, sizeof(heading), "%s",
                      vibecoding::voiceQueueHeading(_voice_queue_result));
        bodyText = vibecoding::voiceQueueDetail(_voice_queue_result);
    } else {
        std::snprintf(heading, sizeof(heading), "READY");
        std::snprintf(localSummary, sizeof(localSummary), "Tap Send.");
        bodyText = localSummary;
    }
    addLabel(_root, heading, &lv_font_montserrat_16, colorMuted, LV_ALIGN_TOP_MID, 0, 142);
    // Where a Send lands, shown before it is pressed. Routing by focus is only
    // acceptable while it stays visible - see the decision log. The desktop
    // re-checks this window at delivery and refuses if focus has since moved.
    // Both kinds of target are named, and the kind is stated. Showing only the
    // window meant a session target rendered as nothing at all, so an unlabelled
    // window name read as the direction the session was going - the "wrong
    // direction" this line is supposed to prevent.
    if (_voice_target_valid) {
        char targetLine[80] = {};
        std::snprintf(targetLine, sizeof(targetLine), "-> %s%s",
                      providerTitleUpper(_voice_target.provider),
                      _voice_target.active_window ? " WINDOW" : " TASK");
        if (targetLine[0] != '\0') {
            addLabel(_root, targetLine, &lv_font_montserrat_14, colorMuted, LV_ALIGN_TOP_MID, 0, 162);
        }
    }
    lv_obj_t* bodyViewport = lv_obj_create(_root);
    lv_obj_set_size(bodyViewport, 350, 170);
    lv_obj_align(bodyViewport, LV_ALIGN_TOP_MID, 0, 178);
    lv_obj_set_style_bg_opa(bodyViewport, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(bodyViewport, 0, 0);
    lv_obj_set_style_pad_left(bodyViewport, 4, 0);
    lv_obj_set_style_pad_right(bodyViewport, 12, 0);
    lv_obj_set_style_pad_top(bodyViewport, 0, 0);
    lv_obj_set_style_pad_bottom(bodyViewport, 0, 0);
    lv_obj_set_scroll_dir(bodyViewport, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(bodyViewport, LV_SCROLLBAR_MODE_AUTO);
    lv_obj_t* body = addLabel(bodyViewport, bodyText, &vibecoding_cjk_22,
                              colorWhite, LV_ALIGN_TOP_LEFT, 0, 0);
    lv_obj_set_width(body, 330);
    lv_obj_set_height(body, LV_SIZE_CONTENT);
    lv_label_set_long_mode(body, LV_LABEL_LONG_WRAP);
    lv_obj_set_style_text_align(body, LV_TEXT_ALIGN_LEFT, 0);
    setWrappedText(body, bodyText, 330);
    if (upload.status == vibecoding::VoiceUploadStatus::Complete && !upload.raw_text.empty() &&
        upload.raw_text != upload.refined_text) {
        addLabel(_root, _voice_submit_rejected ? "OPEN TASK • CHOOSE A SESSION"
                                               : "REVIEW BEFORE SENDING",
                 &lv_font_montserrat_10, colorMuted, LV_ALIGN_BOTTOM_MID, 0, -70);
    } else if (upload.status == vibecoding::VoiceUploadStatus::SubmitFailed) {
        addLabel(_root, "CHECK DESKTOP • NOT RESENT", &lv_font_montserrat_10,
                 colorAttention, LV_ALIGN_BOTTOM_MID, 0, -70);
    }
}

/**
 * One inbox row: a rail in the status colour, a title line, then the status
 * word in that colour followed by the source in grey, and a time.
 */
static lv_obj_t* addInboxRow(lv_obj_t* parent, int y, bool history, bool selected, uint32_t railColor,
                             const char* title, uint32_t titleColor, const char* status, uint32_t statusColor,
                             const char* source, const char* time)
{
    lv_obj_t* row = addPill(parent, 334, 60, history ? colorBlack : colorPanel,
                            selected ? colorWhite : history ? colorHistoryEdge : colorPanel, LV_ALIGN_TOP_MID, 0, y);
    lv_obj_set_style_radius(row, 18, 0);
    if (history) {
        lv_obj_set_style_bg_opa(row, LV_OPA_TRANSP, 0);
    }
    if (selected) lv_obj_set_style_border_width(row, 2, 0);
    lv_obj_t* rail = lv_obj_create(row);
    lv_obj_set_size(rail, 4, 42);
    lv_obj_align(rail, LV_ALIGN_LEFT_MID, 12, 0);
    lv_obj_set_style_radius(rail, 2, 0);
    lv_obj_set_style_bg_color(rail, lv_color_hex(railColor), 0);
    lv_obj_set_style_bg_opa(rail, LV_OPA_COVER, 0);
    lv_obj_set_style_border_width(rail, 0, 0);
    lv_obj_remove_flag(rail, LV_OBJ_FLAG_CLICKABLE);
    const bool hasTime = time && time[0];
    lv_obj_t* titleLabel = addLabel(row, title && title[0] ? title : "SESSION", &vibecoding_cjk_22, titleColor,
                                    LV_ALIGN_TOP_LEFT, 28, 6);
    lv_label_set_long_mode(titleLabel, LV_LABEL_LONG_DOT);
    lv_obj_set_size(titleLabel, hasTime ? 236 : 286, lv_font_get_line_height(&vibecoding_cjk_22));
    lv_obj_set_style_text_align(titleLabel, LV_TEXT_ALIGN_LEFT, 0);
    lv_obj_t* line = addBox(row);
    lv_obj_set_size(line, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
    lv_obj_set_flex_flow(line, LV_FLEX_FLOW_ROW);
    lv_obj_align(line, LV_ALIGN_BOTTOM_LEFT, 28, -6);
    const auto addPart = [line](const char* text, uint32_t color) {
        lv_obj_t* part = lv_label_create(line);
        lv_label_set_text(part, text);
        lv_obj_set_style_text_font(part, &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(part, lv_color_hex(color), 0);
        lv_obj_set_style_text_letter_space(part, 1, 0);
    };
    addPart(status, statusColor);
    if (source && source[0]) {
        char tail[24] = {};
        std::snprintf(tail, sizeof(tail), " \xE2\x80\xA2 %s", source);
        addPart(tail, vibecoding::kStatusSourceGrey);
    }
    if (hasTime) addLabel(row, time, &lv_font_montserrat_14, colorMuted, LV_ALIGN_RIGHT_MID, -14, 0);
    return row;
}

void AppVibeCoding::buildNotifications()
{
    // What needs the wearer first ("ACTION"), then finished runs not yet seen
    // ("COMPLETED"), then handled approvals ("EARLIER"). Colour is status only.
    vibecoding::collectPending(_bridge_state, _inbox);
    vibecoding::InboxLayout layout;
    vibecoding::layoutInbox(_inbox, _inbox_read, layout);
    const std::size_t history = std::min<std::size_t>(_bridge_state.notification_count,
                                                      _bridge_state.notifications.size());
    const std::size_t pages = vibecoding::inboxPageCount(layout.pending(), history);
    _inbox_row_count = vibecoding::inboxPage(_notification_page, layout, history, _inbox_page_rows);
    char pageText[24] = {};
    if (pages > 1) {
        std::snprintf(pageText, sizeof(pageText), "%u/%u", static_cast<unsigned>(_notification_page + 1),
                      static_cast<unsigned>(pages));
    }
    buildChrome("Close", pageText, false, true);
    lv_obj_t* heading = addLabel(_root, "NOTIFICATIONS", &lv_font_montserrat_22, colorWhite, LV_ALIGN_TOP_MID, 0, 48);
    lv_obj_set_style_text_letter_space(heading, 1, 0);

    if (_inbox_row_count == 0) {
        addLabel(_root, "NO NOTIFICATIONS", &lv_font_montserrat_16, colorMuted, LV_ALIGN_CENTER, 0, 20);
        return;
    }
    const uint32_t now = GetHAL().millis();
    int y = 128;
    for (std::size_t i = 0; i < _inbox_row_count; ++i) {
        const vibecoding::InboxRow& entry = _inbox_page_rows[i];
        if (entry.heading) {
            // 22 + 4 rather than 24 + 6: a page can now carry three headings,
            // and its last row must still clear the round bezel.
            if (i > 0) y += 4;
            lv_obj_t* section = addBox(_root);
            lv_obj_set_size(section, LV_SIZE_CONTENT, 18);
            lv_obj_set_flex_flow(section, LV_FLEX_FLOW_ROW);
            lv_obj_align(section, LV_ALIGN_TOP_LEFT, 72, y);
            lv_obj_t* name = lv_label_create(section);
            lv_label_set_text(name, entry.section == vibecoding::InboxSection::Action      ? "ACTION"
                                    : entry.section == vibecoding::InboxSection::Completed ? "COMPLETED"
                                                                                           : "EARLIER");
            lv_obj_set_style_text_font(name, &lv_font_montserrat_14, 0);
            lv_obj_set_style_text_color(name, lv_color_hex(colorMuted), 0);
            lv_obj_set_style_text_letter_space(name, 2, 0);
            if (entry.pending) {
                const bool action = entry.section == vibecoding::InboxSection::Action;
                char count[16] = {};
                std::snprintf(count, sizeof(count), " \xE2\x80\xA2 %u",
                              static_cast<unsigned>(action ? layout.action : layout.completed));
                lv_obj_t* number = lv_label_create(section);
                lv_label_set_text(number, count);
                lv_obj_set_style_text_font(number, &lv_font_montserrat_14, 0);
                lv_obj_set_style_text_color(
                    number, lv_color_hex(vibecoding::statusColor(action ? vibecoding::actionSectionTone(_inbox, layout)
                                                                        : vibecoding::StatusTone::Completed)),
                    0);
                lv_obj_set_style_text_letter_space(number, 2, 0);
            }
            y += 22;
        }
        if (entry.pending) {
            const vibecoding::PendingItem& item = _inbox.items[entry.index];
            const bool unread = vibecoding::pendingUnread(item, _inbox_read);
            const uint32_t tone = vibecoding::statusColor(vibecoding::toneForAlert(item.kind));
            char age[8] = {};
            if (item.age_s >= 0) {
                const uint32_t since = static_cast<uint32_t>(now - _snapshot_ms) / 1000U;
                const int64_t total = static_cast<int64_t>(item.age_s) + since;
                vibecoding::formatAge(total > 0x7FFFFFFF ? 0x7FFFFFFF : static_cast<int32_t>(total), age, sizeof(age));
            }
            _inbox_rows[i] = addInboxRow(_root, y, false, false, tone, item.title,
                                         unread ? colorWhite : colorSeenText, reminderKindText(item.kind),
                                         unread ? tone : colorMuted, providerTitleUpper(item.provider), age);
        } else {
            const auto& notice = _bridge_state.notifications[entry.index];
            const uint32_t tone = notificationActionColor(notice.action);
            _inbox_rows[i] = addInboxRow(_root, y, true, entry.index == _selected_notification_index,
                                         tone, notice.title.data(), colorSeenText,
                                         notificationActionText(notice.action), tone,
                                         providerTitleUpper(notice.provider), notice.time_text.data());
        }
        y += 68;
    }
}

void AppVibeCoding::buildSettings()
{
    buildChrome("Close", "Open", false);
    addLabel(_root, "SETTINGS", &lv_font_montserrat_22, colorWhite, LV_ALIGN_TOP_MID, 0, 70);
    vibecoding::BridgeHostProfiles profiles;
    const bool profilesReady = vibecoding::loadBridgeHostProfiles(profiles) ==
                               vibecoding::BridgeConfigStatus::Ready;
    char computers[12] = {};
    std::snprintf(computers, sizeof(computers), "%u / %u",
                  static_cast<unsigned>(profilesReady ? profiles.count : 0),
                  static_cast<unsigned>(vibecoding::kMaxBridgeHostProfiles));
    auto& receiver = vibecoding::GetWatchBridgeReceiver();
#if VIBECODING_BLE_RUNTIME
    // Mode and live link both matter and are not the same thing: AUTO can be
    // sitting on either radio, and a mode that cannot be reached needs to be
    // visibly distinct from one that simply has not switched yet. After a
    // refused or failed BLE start the watch waits out a cooldown on Wi-Fi; say
    // so instead of letting BLE ONLY / WI-FI look like the setting was ignored.
    char connectionText[40] = {};
    std::snprintf(connectionText, sizeof(connectionText), "%s / %s",
                  vibecoding::transportPreferenceText(receiver.transportPreference()),
                  receiver.transport() == vibecoding::ReceiverTransport::Ble ? "BLE"
                      : receiver.transport() == vibecoding::ReceiverTransport::Switching ? "..."
                      : receiver.bleCooldownActive() ? "BLE COOLDOWN"
                      : "WI-FI");
    const char* connection = connectionText;
#else
    const char* connection = vibecoding::receiverStatusText(receiver.status());
#endif
    const std::array<std::array<const char*, 2>, 4> rows = {{{"CONNECTION", connection},
                                                            {"COMPUTERS", computers},
                                                            {"VOICE / ASR", "BAILIAN"},
                                                            {"DISPLAY / POWER", "AUTO"}}};
    for (std::size_t i = 0; i < rows.size(); ++i) {
        const int y = 128 + static_cast<int>(i) * 60;
        lv_obj_t* row = addPill(_root, 334, 53, colorPanel, colorPanelEdge, LV_ALIGN_TOP_MID, 0, y);
        addLabel(row, rows[i][0], &lv_font_montserrat_16, colorWhite, LV_ALIGN_LEFT_MID, 20, 0);
        addLabel(row, rows[i][1], &lv_font_montserrat_10, colorMuted, LV_ALIGN_RIGHT_MID, -18, 0);
    }
}

void AppVibeCoding::buildConnection()
{
    buildChrome("Back", "", false);
    addLabel(_root, "CONNECTION", &lv_font_montserrat_22, colorWhite, LV_ALIGN_TOP_MID, 0, 70);
    auto& receiver = vibecoding::GetWatchBridgeReceiver();
    const vibecoding::TransportPreference current = receiver.transportPreference();
    const std::array<std::array<const char*, 2>, 3> rows = {{
        {"AUTO", "Wi-Fi, BLE if unreachable"},
        {"WI-FI ONLY", "Never switch"},
        {"BLE ONLY", "Bluetooth only"},
    }};
    for (std::size_t i = 0; i < rows.size(); ++i) {
        const int y = 128 + static_cast<int>(i) * 60;
        const bool selected = static_cast<std::size_t>(current) == i;
        // The selected row is drawn with the edge colour filled in rather than a
        // separate accent, so the choice reads at a glance without adding a hue
        // that means nothing elsewhere in the app.
        lv_obj_t* row = addPill(_root, 334, 53, selected ? colorPanelEdge : colorPanel,
                                colorPanelEdge, LV_ALIGN_TOP_MID, 0, y);
        addLabel(row, rows[i][0], &lv_font_montserrat_16, colorWhite, LV_ALIGN_LEFT_MID, 20, 0);
        addLabel(row, rows[i][1], &lv_font_montserrat_10, colorMuted, LV_ALIGN_RIGHT_MID, -18, 0);
    }
}

void AppVibeCoding::buildHosts()
{
    const bool ready = vibecoding::loadBridgeHostProfiles(_host_profiles) ==
                       vibecoding::BridgeConfigStatus::Ready;
    if (!ready) _host_profiles = {};
    if (_selected_host_index == 0xFF || _selected_host_index > _host_profiles.count) {
        _selected_host_index = static_cast<uint8_t>(
            _host_profiles.count == 0 ? 0 : _host_profiles.active_index);
    }
    const bool addSelected = _selected_host_index == _host_profiles.count;
    buildChrome("Close", addSelected ? "Add" : "Select", false);
    addLabel(_root, "COMPUTERS", &lv_font_montserrat_22, colorWhite, LV_ALIGN_TOP_MID, 0, 70);
    for (std::size_t index = 0; index <= _host_profiles.count && index < 4; ++index) {
        const int y = 128 + static_cast<int>(index) * 60;
        const bool selected = index == _selected_host_index;
        lv_obj_t* row = addPill(_root, 334, 53, colorPanel,
                                selected ? colorWhite : colorPanelEdge, LV_ALIGN_TOP_MID, 0, y);
        if (index < _host_profiles.count) {
            const auto& profile = _host_profiles.profiles[index];
            addLabel(row, profile.display_name.c_str(), &lv_font_montserrat_16, colorWhite,
                     LV_ALIGN_LEFT_MID, 20, 0);
            addLabel(row, index == _host_profiles.active_index ? "ACTIVE" : "PAIRED",
                     &lv_font_montserrat_10,
                     index == _host_profiles.active_index ? colorRightKey : colorMuted,
                     LV_ALIGN_RIGHT_MID, -18, 0);
        } else {
            addLabel(row, "ADD COMPUTER", &lv_font_montserrat_16, colorWhite,
                     LV_ALIGN_LEFT_MID, 20, 0);
            addLabel(row, _host_profiles.count < vibecoding::kMaxBridgeHostProfiles ? "USB + CODE" : "FULL",
                     &lv_font_montserrat_10,
                     _host_profiles.count < vibecoding::kMaxBridgeHostProfiles ? colorRightKey : colorAttention,
                     LV_ALIGN_RIGHT_MID, -18, 0);
        }
    }
}

void AppVibeCoding::buildPairing()
{
    const vibecoding::PairingStatus status = vibecoding::GetWatchBridgePairingService().status();
    const bool active = vibecoding::GetWatchBridgePairingService().active();
    buildChrome(active ? "Cancel" : "Back", active ? "" : "Done", false);
    addLabel(_root, status.maintenance ? "UPDATE WI-FI" : "SECURE PAIRING",
             &lv_font_montserrat_22, colorWhite, LV_ALIGN_TOP_MID, 0, 70);
    addLabel(_root, vibecoding::pairingStateText(status.state), &lv_font_montserrat_14,
             status.state == vibecoding::PairingState::Complete ? colorRightKey : colorMuted,
             LV_ALIGN_TOP_MID, 0, 126);
    if (active && status.maintenance) {
        lv_obj_t* detail = addLabel(_root, status.detail.c_str(), &lv_font_montserrat_18,
                                    colorWhite, LV_ALIGN_CENTER, 0, 4);
        lv_obj_set_width(detail, 310);
        lv_label_set_long_mode(detail, LV_LABEL_LONG_WRAP);
        lv_obj_set_style_text_align(detail, LV_TEXT_ALIGN_CENTER, 0);
        char remaining[32] = {};
        std::snprintf(remaining, sizeof(remaining), "USB WINDOW %us",
                      static_cast<unsigned>(status.seconds_remaining));
        addLabel(_root, remaining, &lv_font_montserrat_14, colorMuted,
                 LV_ALIGN_TOP_MID, 0, 300);
    } else if (active) {
        addLabel(_root, "USB USERNAME", &lv_font_montserrat_10, colorMuted,
                 LV_ALIGN_TOP_MID, 0, 164);
        addLabel(_root, status.username.c_str(), &lv_font_montserrat_18, colorWhite,
                 LV_ALIGN_TOP_MID, 0, 184);
        addLabel(_root, "ONE-TIME CODE", &lv_font_montserrat_10, colorMuted,
                 LV_ALIGN_TOP_MID, 0, 230);
        addLabel(_root, status.short_code.c_str(), &lv_font_montserrat_24, colorRightKey,
                 LV_ALIGN_TOP_MID, 0, 250);
        char remaining[32] = {};
        std::snprintf(remaining, sizeof(remaining), "EXPIRES IN %us",
                      static_cast<unsigned>(status.seconds_remaining));
        addLabel(_root, remaining, &lv_font_montserrat_14, colorMuted,
                 LV_ALIGN_TOP_MID, 0, 300);
    } else {
        lv_obj_t* detail = addLabel(_root, status.detail.c_str(), &lv_font_montserrat_18,
                                    colorWhite, LV_ALIGN_CENTER, 0, 15);
        lv_obj_set_width(detail, 320);
        lv_label_set_long_mode(detail, LV_LABEL_LONG_WRAP);
        lv_obj_set_style_text_align(detail, LV_TEXT_ALIGN_CENTER, 0);
    }
}

void AppVibeCoding::buildApproval()
{
    // The shoulders decide once: an outlined capsule in each key's colour sits
    // under that key's arc, so the word, the colour and the key line up.
    const uint32_t chromeFirst = lv_obj_get_child_count(_root);
    buildDecisionKeys("REJECT", "APPROVE", true);
    const auto& approval = _bridge_state.approval;
    if (!approval.present) {
        addLabel(_root, "NO PENDING APPROVAL", &lv_font_montserrat_18, colorMuted, LV_ALIGN_CENTER, 0, 0);
        return;
    }
    const uint32_t accent = colorForProvider(approval.provider);
    // Source badge: a terminal prompt in the provider's ring.
    lv_obj_t* icon = addPill(_root, 54, 54, providerTint(approval.provider), accent, LV_ALIGN_TOP_MID, 0, 14);
    lv_obj_set_style_border_width(icon, 2, 0);
    lv_obj_remove_flag(icon, LV_OBJ_FLAG_CLICKABLE);
    addLabel(icon, ">_", &lv_font_montserrat_20, colorWhite, LV_ALIGN_CENTER, 0, -1);
    const uint32_t chromeEnd = lv_obj_get_child_count(_root);

    // Intent first, the operation folded under it.
    lv_obj_t* column = addBox(_root);
    lv_obj_set_size(column, 350, LV_SIZE_CONTENT);
    lv_obj_align(column, LV_ALIGN_TOP_MID, 0, 100);
    lv_obj_set_flex_flow(column, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(column, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_style_pad_row(column, 8, 0);
    const int lineHeight = lv_font_get_line_height(&vibecoding_cjk_22);
    lv_obj_t* title = lv_label_create(column);
    lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
    lv_obj_set_style_text_font(title, &vibecoding_cjk_22, 0);
    lv_obj_set_style_text_color(title, lv_color_hex(colorWhite), 0);
    lv_obj_set_style_text_align(title, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_line_space(title, 4, 0);
    lv_obj_set_width(title, 350);
    lv_obj_set_style_max_height(title, lineHeight * 2 + 4, 0);
    setWrappedText(title, approval.title[0] != '\0' ? approval.title.data() : "APPROVAL", 350);

    const bool hasDetail = approval.detail[0] != '\0';
    if (hasDetail && !_approval_details_open) {
        // The wire carries no line breaks: the operation shows as one line.
        lv_obj_t* command = lv_label_create(column);
        lv_label_set_text(command, approval.detail.data());
        lv_label_set_long_mode(command, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_font(command, commandFont(), 0);
        lv_obj_set_style_text_color(command, lv_color_hex(colorCommandText), 0);
        lv_obj_set_style_text_align(command, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_size(command, 310, lineHeight);
    }
    if (hasDetail) {
        lv_obj_t* details = lv_label_create(column);
        lv_label_set_text(details, _approval_details_open ? "HIDE " LV_SYMBOL_UP : "DETAILS " LV_SYMBOL_RIGHT);
        lv_obj_set_style_text_font(details, &lv_font_montserrat_14, 0);
        lv_obj_set_style_text_color(details, lv_color_hex(accent), 0);
        lv_obj_set_style_text_letter_space(details, 1, 0);
        _approval_details_btn = details;
    }
    if (_approval_details_open && hasDetail) {
        // The whole operation, scrollable inside the round screen.
        constexpr int boxWidth = 330;
        constexpr int boxPad = 12;
        constexpr int boxBorder = 1;
        constexpr int boxRadius = 16;
        lv_obj_t* box = lv_obj_create(column);
        lv_obj_set_size(box, boxWidth, 196);
        lv_obj_set_style_radius(box, boxRadius, 0);
        lv_obj_set_style_bg_color(box, lv_color_hex(colorDetailFill), 0);
        lv_obj_set_style_bg_opa(box, LV_OPA_COVER, 0);
        lv_obj_set_style_border_color(box, lv_color_hex(colorDetailEdge), 0);
        lv_obj_set_style_border_width(box, boxBorder, 0);
        lv_obj_set_style_pad_all(box, boxPad, 0);
        lv_obj_set_scroll_dir(box, LV_DIR_VER);
        lv_obj_set_scrollbar_mode(box, LV_SCROLLBAR_MODE_AUTO);
        lv_obj_t* full = lv_label_create(box);
        lv_label_set_long_mode(full, LV_LABEL_LONG_WRAP);
        lv_obj_set_width(full, lv_pct(100));
        lv_obj_set_style_text_font(full, commandFont(), 0);
        lv_obj_set_style_text_color(full, lv_color_hex(0xE9ECFF), 0);
        lv_obj_set_style_text_line_space(full, 6, 0);
        // 100% of the box's content area: the box less its padding and border.
        setWrappedText(full, approval.detail.data(), boxWidth - 2 * (boxPad + boxBorder));
        // Lines scrolled past the top melt into the box instead of being cut
        // at its edge.
        addScrollTopFade(box, colorDetailFill, boxWidth - 2 * boxBorder, -boxPad, boxRadius - boxBorder);
        _scroll_area = box;
        raiseChildren(_root, chromeFirst, chromeEnd);
        return;
    }

    // Neutral and red, never the shoulder green: these are not "Approve".
    lv_obj_t* spacer = addBox(column);
    lv_obj_set_size(spacer, 10, 6);
    const auto addButton = [column](const char* text, uint32_t fill, uint32_t edge, uint32_t ink) {
        lv_obj_t* button = addPill(column, 300, 50, fill, edge, LV_ALIGN_TOP_MID, 0, 0);
        lv_obj_set_style_border_width(button, edge == fill ? 0 : 1, 0);
        lv_obj_remove_flag(button, LV_OBJ_FLAG_CLICKABLE);
        addFixedBoldLabel(button, text, &lv_font_montserrat_14, ink, 260, 18, LV_ALIGN_CENTER, 0, 0);
        return button;
    };
    if (approval.allow_approve_all) {
        _approval_allow_btn = addButton("ALLOW FOR SESSION", colorNeutralFill, colorNeutralEdge, colorWhite);
    }
    _approval_interrupt_btn = addButton("INTERRUPT TASK", colorStopFill, colorStopFill, colorStopText);
    raiseChildren(_root, chromeFirst, chromeEnd);
}

// The Question page scrolls as a whole under the key line: question, detail,
// then the choices. Centred and 350 wide; the bottom fades into the bezel.
// The top sits 14 px under the key hints (y 64-86) and the arcs are drawn over
// the page, so content scrolling up passes under them, never over them.
constexpr int questionPageTop = 100;
constexpr int questionPageWidth = 350;
constexpr int questionPageHeight = 346;
constexpr int questionPagePadTop = 4;
constexpr int questionCheckSize = 26;
constexpr int questionRowPadLeft = 22;
constexpr int questionRowPadRight = 18;
constexpr int questionRowGap = 12;

static void styleQuestionOption(lv_obj_t* row, lv_obj_t* mark, lv_obj_t* tick, bool selected, uint32_t accent)
{
    // Chosen: the whole capsule fills with the provider colour and the box
    // turns white with a tick - readable at arm's length, unlike an outline.
    if (row) {
        lv_obj_set_style_bg_color(row, lv_color_hex(selected ? accent : colorPanelRaised), 0);
    }
    if (mark) {
        lv_obj_set_style_bg_color(mark, lv_color_hex(colorWhite), 0);
        lv_obj_set_style_bg_opa(mark, selected ? LV_OPA_COVER : LV_OPA_TRANSP, 0);
        lv_obj_set_style_border_color(mark, lv_color_hex(selected ? colorWhite : colorCheckEdge), 0);
    }
    if (tick) {
        lv_obj_set_style_text_color(tick, lv_color_hex(accent), 0);
        if (selected) {
            lv_obj_remove_flag(tick, LV_OBJ_FLAG_HIDDEN);
        } else {
            lv_obj_add_flag(tick, LV_OBJ_FLAG_HIDDEN);
        }
    }
}

static lv_obj_t* addWrappedText(lv_obj_t* parent, const char* text, const lv_font_t* font, uint32_t color, int width)
{
    lv_obj_t* label = lv_label_create(parent);
    lv_label_set_long_mode(label, LV_LABEL_LONG_WRAP);
    lv_obj_set_width(label, width);
    lv_obj_set_style_text_font(label, font, 0);
    lv_obj_set_style_text_color(label, lv_color_hex(color), 0);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_LEFT, 0);
    setWrappedText(label, text, width);
    return label;
}

static void addBottomFade(lv_obj_t* parent)
{
    // Content running on below the fold fades out instead of being sliced
    // by the bezel. Not clickable, so drags still reach the page under it.
    lv_obj_t* fade = lv_obj_create(parent);
    lv_obj_set_size(fade, 466, 60);
    lv_obj_align(fade, LV_ALIGN_BOTTOM_MID, 0, -20);
    lv_obj_set_style_radius(fade, 0, 0);
    lv_obj_set_style_border_width(fade, 0, 0);
    lv_obj_set_style_pad_all(fade, 0, 0);
    lv_obj_set_style_bg_color(fade, lv_color_hex(colorBlack), 0);
    lv_obj_set_style_bg_grad_color(fade, lv_color_hex(colorBlack), 0);
    lv_obj_set_style_bg_grad_dir(fade, LV_GRAD_DIR_VER, 0);
    lv_obj_set_style_bg_opa(fade, LV_OPA_COVER, 0);
    lv_obj_set_style_bg_main_opa(fade, LV_OPA_TRANSP, 0);
    lv_obj_set_style_bg_grad_opa(fade, LV_OPA_COVER, 0);
    lv_obj_remove_flag(fade, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(fade, LV_OBJ_FLAG_CLICKABLE);
    // A solid strip below the gradient covers the last few rows of pixels.
    lv_obj_t* floor = lv_obj_create(parent);
    lv_obj_set_size(floor, 466, 20);
    lv_obj_align(floor, LV_ALIGN_BOTTOM_MID, 0, 0);
    lv_obj_set_style_radius(floor, 0, 0);
    lv_obj_set_style_border_width(floor, 0, 0);
    lv_obj_set_style_bg_color(floor, lv_color_hex(colorBlack), 0);
    lv_obj_set_style_bg_opa(floor, LV_OPA_COVER, 0);
    lv_obj_remove_flag(floor, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(floor, LV_OBJ_FLAG_CLICKABLE);
}

void AppVibeCoding::buildQuestion()
{
    const auto& question = _bridge_state.question;
    const bool answerable = _question_wizard.active();
    const char* leftAction = _question_submitting ? ""
                           : !_question_error && answerable && _question_wizard.index() > 0 ? "BACK" : "CLOSE";
    // Not answerable here: the screen itself is the target (tap = computer).
    const char* rightAction = _question_submitting ? ""
                            : _question_error ? (_question_retry_allowed ? "RETRY" : "")
                            : !answerable ? ""
                            : _question_wizard.isLast() ? "SUBMIT" : "NEXT";
    const uint32_t chromeFirst = lv_obj_get_child_count(_root);
    buildDecisionKeys(leftAction, rightAction, false);

    if (!question.present || question.request_id != _question_request) {
        addLabel(_root, "QUESTION CLOSED", &lv_font_montserrat_18, colorMuted, LV_ALIGN_CENTER, 0, 0);
        return;
    }
    const uint32_t accent = colorForProvider(question.provider);
    const int lineHeight = lv_font_get_line_height(&vibecoding_cjk_22);
    if (!answerable) {
        char meta[32] = {};
        std::snprintf(meta, sizeof(meta), "%s \xE2\x80\xA2 QUESTION", providerTitleUpper(question.provider));
        buildDecisionMeta(meta, nullptr, accent);
        lv_obj_t* title = addLabel(_root, "", &vibecoding_cjk_22, colorWhite, LV_ALIGN_CENTER, 0, -20);
        lv_obj_set_width(title, 340);
        lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
        lv_obj_set_style_text_line_space(title, 8, 0);
        lv_obj_set_style_max_height(title, lineHeight * 4 + 24, 0);
        setWrappedText(title, question.title.data(), 340);
        addLabel(_root, "ANSWER ON COMPUTER", &lv_font_montserrat_18, colorAttention, LV_ALIGN_CENTER, 0, 80);
        addLabel(_root, "TAP TO OPEN IT THERE", &lv_font_montserrat_14, colorMuted, LV_ALIGN_CENTER, 0, 110);
        return;
    }

    const uint8_t index = _question_wizard.index();
    const vibecoding::QuestionItem& item = question.items[index];
    // Progress and the item's heading share the top line; no clock here.
    char progress[24] = {};
    std::snprintf(progress, sizeof(progress), item.header[0] != '\0' ? "%u / %u \xE2\x80\xA2" : "%u / %u",
                  static_cast<unsigned>(index + 1), static_cast<unsigned>(_question_wizard.count()));
    buildDecisionMeta(progress, item.header.data(), accent);
    const uint32_t chromeEnd = lv_obj_get_child_count(_root);

    // One page that scrolls under the finger, each part wrapped to whatever
    // height it needs.
    lv_obj_t* page = lv_obj_create(_root);
    lv_obj_set_size(page, questionPageWidth, questionPageHeight);
    lv_obj_align(page, LV_ALIGN_TOP_MID, 0, questionPageTop);
    lv_obj_set_style_bg_opa(page, LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(page, 0, 0);
    lv_obj_set_style_radius(page, 0, 0);
    lv_obj_set_style_pad_all(page, 0, 0);
    lv_obj_set_style_pad_top(page, questionPagePadTop, 0);
    // Room for the last choice to scroll up out of the fade and the bezel.
    lv_obj_set_style_pad_bottom(page, 90, 0);
    lv_obj_set_style_pad_row(page, 10, 0);
    lv_obj_set_flex_flow(page, LV_FLEX_FLOW_COLUMN);
    lv_obj_set_flex_align(page, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
    lv_obj_set_scroll_dir(page, LV_DIR_VER);
    lv_obj_set_scrollbar_mode(page, LV_SCROLLBAR_MODE_OFF);
    _scroll_area = page;

    if (_question_submitting || _question_error) {
        lv_obj_t* status = addWrappedText(page, _question_submitting ? "SENDING..." : _question_error,
                                          &lv_font_montserrat_18, _question_error ? colorAttention : colorMuted,
                                          questionPageWidth);
        lv_obj_set_style_text_align(status, LV_TEXT_ALIGN_CENTER, 0);
    }
    // One font size only, so the hierarchy is colour, spacing and position:
    // the question white with loose lines, the detail grey under it.
    lv_obj_t* text = addWrappedText(page, item.text.data(), &vibecoding_cjk_22, colorWhite, questionPageWidth);
    lv_obj_set_style_text_align(text, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_line_space(text, 8, 0);
    if (item.detail[0] != '\0') {
        lv_obj_t* detail = addWrappedText(page, item.detail.data(), &vibecoding_cjk_22, colorMuted,
                                          questionPageWidth);
        lv_obj_set_style_text_align(detail, LV_TEXT_ALIGN_CENTER, 0);
        lv_obj_set_style_text_line_space(detail, 6, 0);
    }
    lv_obj_t* gap = addBox(page);
    lv_obj_set_size(gap, 10, 2);

    const uint8_t optionCount = item.option_count > vibecoding::kMaxQuestionOptions
                                    ? static_cast<uint8_t>(vibecoding::kMaxQuestionOptions) : item.option_count;
    const int textWidth = questionPageWidth - questionRowPadLeft - questionRowPadRight - questionCheckSize -
                          questionRowGap;
    for (uint8_t i = 0; i < optionCount; ++i) {
        // A capsule: text left, check box right, at least 56 tall.
        lv_obj_t* row = lv_obj_create(page);
        lv_obj_set_size(row, questionPageWidth, LV_SIZE_CONTENT);
        lv_obj_set_style_min_height(row, 56, 0);
        lv_obj_set_style_radius(row, 28, 0);
        lv_obj_set_style_bg_opa(row, LV_OPA_COVER, 0);
        lv_obj_set_style_border_width(row, 0, 0);
        lv_obj_set_style_pad_left(row, questionRowPadLeft, 0);
        lv_obj_set_style_pad_right(row, questionRowPadRight, 0);
        lv_obj_set_style_pad_ver(row, 12, 0);
        lv_obj_set_style_pad_column(row, questionRowGap, 0);
        lv_obj_set_flex_flow(row, LV_FLEX_FLOW_ROW);
        lv_obj_set_flex_align(row, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_CENTER);
        lv_obj_remove_flag(row, LV_OBJ_FLAG_SCROLLABLE);
        // Taps are hit-tested in updateTouchGesture(); a drag on a row scrolls the page.
        lv_obj_remove_flag(row, LV_OBJ_FLAG_CLICKABLE);

        // The label and, for a choice the agent recommends, a small REC tag
        // that follows the text and wraps under it when the line is full.
        lv_obj_t* textBox = addBox(row);
        lv_obj_set_size(textBox, textWidth, LV_SIZE_CONTENT);
        lv_obj_set_flex_flow(textBox, LV_FLEX_FLOW_ROW_WRAP);
        lv_obj_set_flex_align(textBox, LV_FLEX_ALIGN_START, LV_FLEX_ALIGN_CENTER, LV_FLEX_ALIGN_START);
        lv_obj_set_style_pad_column(textBox, 8, 0);
        lv_obj_set_style_pad_row(textBox, 4, 0);
        lv_obj_t* label = lv_label_create(textBox);
        lv_label_set_long_mode(label, LV_LABEL_LONG_WRAP);
        lv_obj_set_width(label, LV_SIZE_CONTENT);
        lv_obj_set_style_max_width(label, textWidth, 0);
        lv_obj_set_style_text_font(label, &vibecoding_cjk_22, 0);
        lv_obj_set_style_text_color(label, lv_color_hex(colorWhite), 0);
        // Content-sized up to textWidth, so LVGL wraps at textWidth too.
        setWrappedText(label, item.options[i].data(), textWidth);
        if ((item.default_mask & (1U << i)) != 0) {
            lv_obj_t* rec = lv_obj_create(textBox);
            lv_obj_set_size(rec, LV_SIZE_CONTENT, LV_SIZE_CONTENT);
            lv_obj_set_style_radius(rec, 8, 0);
            lv_obj_set_style_bg_color(rec, lv_color_hex(colorWhite), 0);
            lv_obj_set_style_bg_opa(rec, LV_OPA_20, 0);
            lv_obj_set_style_border_width(rec, 0, 0);
            lv_obj_set_style_pad_hor(rec, 7, 0);
            lv_obj_set_style_pad_ver(rec, 2, 0);
            lv_obj_remove_flag(rec, LV_OBJ_FLAG_SCROLLABLE);
            lv_obj_remove_flag(rec, LV_OBJ_FLAG_CLICKABLE);
            lv_obj_t* recText = lv_label_create(rec);
            lv_label_set_text(recText, "REC");
            lv_obj_set_style_text_font(recText, &lv_font_montserrat_10, 0);
            lv_obj_set_style_text_color(recText, lv_color_hex(colorWhite), 0);
            lv_obj_set_style_text_letter_space(recText, 1, 0);
        }

        // Round box for one choice, rounded square for several.
        lv_obj_t* mark = lv_obj_create(row);
        lv_obj_set_size(mark, questionCheckSize, questionCheckSize);
        lv_obj_set_style_radius(mark, item.multi ? 7 : LV_RADIUS_CIRCLE, 0);
        lv_obj_set_style_border_width(mark, 2, 0);
        lv_obj_set_style_pad_all(mark, 0, 0);
        lv_obj_remove_flag(mark, LV_OBJ_FLAG_SCROLLABLE);
        lv_obj_remove_flag(mark, LV_OBJ_FLAG_CLICKABLE);
        lv_obj_t* tick = addLabel(mark, LV_SYMBOL_OK, &lv_font_montserrat_14, accent, LV_ALIGN_CENTER, 0, 0);
        styleQuestionOption(row, mark, tick, _question_wizard.selected(i), accent);
        _question_rows[i] = row;
        _question_marks[i] = mark;
        _question_ticks[i] = tick;
    }
    // Created after the content so it draws on top; the page has no side padding.
    addScrollTopFade(page, colorBlack, questionPageWidth, -questionPagePadTop, 0);
    addBottomFade(_root);
    raiseChildren(_root, chromeFirst, chromeEnd);
}

void AppVibeCoding::refreshQuestionSelection()
{
    // Restyled in place: a rebuild would throw the wearer back to the top of a
    // page they had scrolled down to reach the choices.
    const uint32_t accent = colorForProvider(_bridge_state.question.provider);
    LvglLockGuard lock;
    for (uint8_t i = 0; i < _question_rows.size(); ++i) {
        styleQuestionOption(_question_rows[i], _question_marks[i], _question_ticks[i], _question_wizard.selected(i),
                            accent);
    }
}

void AppVibeCoding::buildAlert()
{
    // A decision is on its way: its task row says so, the request itself has
    // not arrived yet. Same frame as the page it turns into.
    const vibecoding::AttentionAlert& alert = _alert_shown;
    buildDecisionKeys("CLOSE", "", false);
    const uint32_t accent = colorForProvider(alert.provider);
    char meta[40] = {};
    std::snprintf(meta, sizeof(meta), "%s \xE2\x80\xA2 %s", providerTitleUpper(alert.provider),
                  reminderKindText(alert.kind));
    buildDecisionMeta(meta, nullptr, accent);
    lv_obj_t* spinner = lv_spinner_create(_root);
    lv_obj_set_size(spinner, 56, 56);
    lv_obj_align(spinner, LV_ALIGN_CENTER, 0, -60);
    lv_obj_set_style_arc_width(spinner, 5, LV_PART_MAIN);
    lv_obj_set_style_arc_color(spinner, lv_color_hex(colorNeutralFill), LV_PART_MAIN);
    lv_obj_set_style_arc_width(spinner, 5, LV_PART_INDICATOR);
    lv_obj_set_style_arc_color(spinner, lv_color_hex(accent), LV_PART_INDICATOR);
    lv_obj_remove_flag(spinner, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_t* title = addLabel(_root, "", &vibecoding_cjk_22, colorWhite, LV_ALIGN_CENTER, 0, 16);
    lv_label_set_long_mode(title, LV_LABEL_LONG_DOT);
    lv_obj_set_width(title, 340);
    lv_obj_set_height(title, LV_SIZE_CONTENT);
    lv_obj_set_style_text_line_space(title, 6, 0);
    lv_obj_set_style_max_height(title, lv_font_get_line_height(&vibecoding_cjk_22) * 2 + 6, 0);
    setWrappedText(title, alert.title[0] != '\0' ? alert.title.data() : "SESSION", 340);
    addLabel(_root, "LOADING REQUEST", &lv_font_montserrat_14, colorMuted, LV_ALIGN_CENTER, 0, 70);
    addLabel(_root, "TAP TO OPEN ON COMPUTER", &lv_font_montserrat_14, colorMuted, LV_ALIGN_BOTTOM_MID, 0, -62);
}

void AppVibeCoding::showBanner(const vibecoding::AttentionAlert& alert)
{
    if (!alert.valid) return;
    LvglLockGuard lock;
    removeBanner();
    lv_obj_t* screen = lv_screen_active();
    if (!screen) return;
    // Coloured by status, like the inbox row it stands for.
    const uint32_t accent = vibecoding::statusColor(vibecoding::toneForAlert(alert.kind));
    // Passive: not clickable, so taps fall through to the app in front.
    lv_obj_t* banner = lv_obj_create(screen);
    lv_obj_set_size(banner, 300, 80);
    lv_obj_align(banner, LV_ALIGN_TOP_MID, 0, 64);
    lv_obj_set_style_radius(banner, 40, 0);
    lv_obj_set_style_bg_color(banner, lv_color_hex(colorPanel), 0);
    lv_obj_set_style_bg_opa(banner, LV_OPA_COVER, 0);
    lv_obj_set_style_border_color(banner, lv_color_hex(accent), 0);
    lv_obj_set_style_border_width(banner, 2, 0);
    lv_obj_set_style_pad_all(banner, 0, 0);
    lv_obj_remove_flag(banner, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_remove_flag(banner, LV_OBJ_FLAG_CLICKABLE);
    char heading[32] = {};
    std::snprintf(heading, sizeof(heading), "%s - %s", providerTitleUpper(alert.provider),
                  reminderKindText(alert.kind));
    addLabel(banner, heading, &lv_font_montserrat_14, accent, LV_ALIGN_TOP_MID, 0, 10);
    lv_obj_t* title = addLabel(banner, alert.title[0] != '\0' ? alert.title.data() : "SESSION",
                               &vibecoding_cjk_22, colorWhite, LV_ALIGN_TOP_MID, 0, 34);
    lv_label_set_long_mode(title, LV_LABEL_LONG_CLIP);
    lv_obj_set_width(title, 250);
    lv_obj_add_event_cb(banner, &AppVibeCoding::onBannerDeleted, LV_EVENT_DELETE, this);
    lv_obj_move_foreground(banner);
    _banner = banner;
    _banner_shown_ms = GetHAL().millis();
}

void AppVibeCoding::removeBanner()
{
    // Caller holds the LVGL lock. The delete event clears _banner.
    if (_banner) lv_obj_delete(_banner);
    _banner = nullptr;
}

void AppVibeCoding::onBannerDeleted(lv_event_t* event)
{
    // The app in front may clean its screen and take the banner with it.
    auto* self = static_cast<AppVibeCoding*>(lv_event_get_user_data(event));
    if (self) self->_banner = nullptr;
}

void AppVibeCoding::updateStatusText()
{
    if (_time_label) {
        const auto now = GetHAL().getTimeHms();
        char value[8]  = {};
        std::snprintf(value, sizeof(value), "%02u:%02u", static_cast<unsigned>(now.hour),
                      static_cast<unsigned>(now.minute));
        lv_label_set_text(_time_label, value);
    }
    if (_battery_label) {
        char value[8] = {};
        std::snprintf(value, sizeof(value), "%u%%",
                      static_cast<unsigned>(GetHAL().getBatteryLevel()));
        lv_label_set_text(_battery_label, value);
        const bool charging = GetHAL().isBatteryCharging();
        lv_obj_align(_battery_label, LV_ALIGN_BOTTOM_MID, charging ? 9 : 0, -25);
        if (_charging_icon) {
            if (charging) {
                lv_obj_remove_flag(_charging_icon, LV_OBJ_FLAG_HIDDEN);
            } else {
                lv_obj_add_flag(_charging_icon, LV_OBJ_FLAG_HIDDEN);
            }
        }
    }
}

void AppVibeCoding::updateRecording()
{
    Hal::VoiceCaptureStatus captureStatus = GetHAL().getVoiceCaptureStatus();
    if (_voice_restart_requested) {
        if (captureStatus == Hal::VoiceCaptureStatus::Capturing ||
            captureStatus == Hal::VoiceCaptureStatus::Finishing) {
            GetHAL().cancelVoiceCapture();
            return;
        }
        GetHAL().discardVoiceCapture();
        if (!GetHAL().startVoiceCapture()) {
            return;
        }
        _voice_restart_requested = false;
        _voice_finish_requested = false;
        _voice_finish_requested_ms = 0;
        _voice_finish_timed_out = false;
        // A new recording: never resume an earlier recording's failed upload.
        vibecoding::GetWatchBridgeReceiver().noteVoiceCaptureStarted();
        // Queue the upload as capture begins rather than after Finish: the
        // cloud ASR is streaming, and waiting made the user pay for the whole
        // upload after they had already stopped speaking.
        prepareVoiceTarget();
        _voice_queue_result = vibecoding::GetWatchBridgeReceiver().queueVoiceUpload(_voice_target);
        LvglLockGuard lock;
        const auto ui = vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Recording);
        if (_recording_label) lv_label_set_text(_recording_label, "STARTING...");
        if (_recording_stage_label) lv_label_set_text(_recording_stage_label, ui.stage);
        if (_recording_hint_label) lv_label_set_text(_recording_hint_label, ui.hint);
        std::snprintf(_recording_status_shown.data(), _recording_status_shown.size(), "STARTING...");
        _recording_stage_shown = ui.stage;
        _recording_hint_shown = ui.hint;
        return;
    }
    if (_voice_finish_requested && captureStatus == Hal::VoiceCaptureStatus::Capturing) {
        GetHAL().finishVoiceCapture();
        captureStatus = GetHAL().getVoiceCaptureStatus();
    }
    if (captureStatus == Hal::VoiceCaptureStatus::Complete) {
        // The upload was queued at capture start and has been streaming since;
        // by now only the tail and the finish handshake remain.
        setScreen(Screen::Review);
        return;
    }
    const uint32_t now = GetHAL().millis();
    if (_voice_finish_requested && !_voice_finish_timed_out &&
        vibecoding::voiceFinishTimedOut(now, _voice_finish_requested_ms)) {
        _voice_finish_timed_out = true;
        GetHAL().cancelVoiceCapture();
        captureStatus = GetHAL().getVoiceCaptureStatus();
    }
    // The main loop has no delay, so this ran an FFT and a full spectrum redraw
    // on every single iteration. That is what made Finish feel unresponsive:
    // buttons are sampled once per iteration and wasClicked() needs both a press
    // and a release sample, so a slow iteration costs the press twice over. It
    // also starved the upload task the recording depends on. Thirty frames a
    // second is more than the bars can show.
    constexpr uint32_t kSpectrumIntervalMs = 33;
    const uint32_t spectrumNow = GetHAL().millis();
    const bool spectrumDue =
        static_cast<uint32_t>(spectrumNow - _last_spectrum_update_ms) >= kSpectrumIntervalMs;
    if (!_voice_finish_requested && spectrumDue) {
        _last_spectrum_update_ms = spectrumNow;
        GetHAL().updateAudioSpectrum();
    }
    // Decided before the LVGL lock is taken. Taking it on every iteration parked
    // this task behind the renderer's full-screen flush, and the buttons are only
    // sampled between iterations - so the gap swallowed short presses. That is
    // what still made Finish need several taps after the spectrum was throttled:
    // the FFT frame was cheap enough, waiting on the lock behind it was not.
    char statusText[32] = {};
    {
        const unsigned seconds =
            static_cast<unsigned>(GetHAL().getVoiceCapturedSeconds());
        if (_voice_finish_timed_out) {
            std::snprintf(statusText, sizeof(statusText), "%s",
                          vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Failed).status);
        } else if (captureStatus == Hal::VoiceCaptureStatus::Capturing) {
            std::snprintf(statusText, sizeof(statusText), "RECORDING %02u:%02u", seconds / 60, seconds % 60);
        } else if (_voice_finish_requested) {
            std::snprintf(statusText, sizeof(statusText), "%s",
                          vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).status);
        } else if (captureStatus != Hal::VoiceCaptureStatus::Idle) {
            // One label for allocation failure, encode failure and the duration
            // cap made every one of them look identical on screen, which is
            // what kept sending the investigation to the wrong layer.
            std::snprintf(statusText, sizeof(statusText), "CAPTURE ERR %u",
                          static_cast<unsigned>(captureStatus));
        } else {
            std::snprintf(statusText, sizeof(statusText), "STARTING...");
        }
    }
    // Static literals, so the pointer identifies the string and no compare is
    // needed. A null means this phase leaves the label as the build set it.
    const char* stageText = _voice_finish_timed_out
        ? vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Failed).stage
        : _voice_finish_requested
            ? vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).stage
            : nullptr;
    const char* hintText = _voice_finish_timed_out
        ? vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Failed).hint
        : _voice_finish_requested
            ? vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).hint
            : nullptr;

    // Polled well below the rate the service settles sentences at: copying the
    // snapshot allocates, and doing that on every iteration of a loop with no
    // delay is exactly the cost this frame was restructured to avoid.
    bool partialChanged = false;
    if (_recording_partial_label != nullptr &&
        vibecoding::voiceRecordingTranscriptVisible(_voice_finish_requested) &&
        static_cast<uint32_t>(spectrumNow - _last_partial_poll_ms) >= 200) {
        _last_partial_poll_ms = spectrumNow;
        const vibecoding::VoiceUploadSnapshot upload =
            vibecoding::GetWatchBridgeReceiver().voiceUploadSnapshot();
        if (upload.partial_text != _recording_partial_shown) {
            _recording_partial_shown = upload.partial_text;
            partialChanged = true;
        }
    }
    const bool statusChanged = _recording_label != nullptr &&
        std::strcmp(_recording_status_shown.data(), statusText) != 0;
    const bool stageChanged = _recording_stage_label != nullptr && stageText != nullptr &&
        stageText != _recording_stage_shown;
    const bool hintChanged = _recording_hint_label != nullptr && hintText != nullptr &&
        hintText != _recording_hint_shown;
    const bool spectrumFrame = _fft_view && !_voice_finish_requested && spectrumDue;
    if (!statusChanged && !stageChanged && !hintChanged && !partialChanged && !spectrumFrame) {
        return;
    }

    LvglLockGuard lock;
    if (statusChanged) {
        lv_label_set_text(_recording_label, statusText);
        std::snprintf(_recording_status_shown.data(), _recording_status_shown.size(), "%s", statusText);
    }
    if (stageChanged) {
        lv_label_set_text(_recording_stage_label, stageText);
        _recording_stage_shown = stageText;
    }
    if (hintChanged) {
        lv_label_set_text(_recording_hint_label, hintText);
        _recording_hint_shown = hintText;
    }
    if (partialChanged) {
        setWrappedText(_recording_partial_label, _recording_partial_shown.c_str(), recordingPartialWidth);
    }
    if (spectrumFrame) {
        const auto& spectrum = GetHAL().getAudioSpectrum();
        _fft_view->setSpectrum(spectrum.bands);
        _fft_view->setPeakFrequencyHz(spectrum.peakFrequencyHz);
        _fft_view->update();
    }
}

void AppVibeCoding::beginVoiceFinish()
{
    if (_voice_finish_requested) {
        return;
    }
    _voice_finish_requested = true;
    _voice_finish_requested_ms = GetHAL().millis();
    _voice_finish_timed_out = false;
    GetHAL().finishVoiceCapture();

    LvglLockGuard lock;
    if (_recording_partial_label) {
        lv_obj_remove_flag(_recording_partial_label, LV_OBJ_FLAG_HIDDEN);
    }
    if (_recording_label) {
        lv_label_set_text(_recording_label,
                          vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).status);
    }
    if (_recording_stage_label) {
        lv_label_set_text(_recording_stage_label,
                          vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).stage);
    }
    if (_recording_hint_label) {
        lv_label_set_text(_recording_hint_label,
                          vibecoding::voiceUiPresentation(vibecoding::VoiceUiPhase::Understanding).hint);
    }
    if (_fft_view) {
        _fft_view->freeze();
    }
}

void AppVibeCoding::beginVoiceRetry()
{
    if (_voice_restart_requested) return;
    _voice_restart_requested = true;
    GetHAL().cancelVoiceCapture();
    LvglLockGuard lock;
    if (_recording_partial_label) {
        lv_obj_add_flag(_recording_partial_label, LV_OBJ_FLAG_HIDDEN);
        lv_label_set_text(_recording_partial_label, "");
    }
    _recording_partial_shown.clear();
    _last_partial_poll_ms = 0;
    if (_recording_label) lv_label_set_text(_recording_label, "RESTARTING...");
    if (_recording_stage_label) lv_label_set_text(_recording_stage_label, "Listening...");
    if (_recording_hint_label) lv_label_set_text(_recording_hint_label, "Please wait for a second");
}

void AppVibeCoding::updateVoiceReview()
{
    const vibecoding::VoiceUploadSnapshot upload =
        vibecoding::GetWatchBridgeReceiver().voiceUploadSnapshot();
    const uint32_t now = GetHAL().millis();
    if (upload.status == _last_voice_upload_status && upload.sent_bytes == _last_voice_upload_bytes) return;
    if (upload.status == vibecoding::VoiceUploadStatus::Uploading &&
        now - _last_voice_review_update_ms < 250) return;
    _last_voice_upload_status = upload.status;
    _last_voice_upload_bytes = upload.sent_bytes;
    _last_voice_review_update_ms = now;
    // The transcript goes to the desktop field as soon as it exists, so the same
    // words are readable in both places without a Send press. What the screen
    // then offers is unchanged - Enter sends it in the desktop field, Reset takes
    // back exactly what was inserted - and delivery still re-checks the focused
    // window and refuses if it moved. This changes who presses Send, not where
    // the text is allowed to land. A refusal falls back to the manual Send that
    // this screen already draws, so nothing is lost when no target resolves.
    if (upload.status == vibecoding::VoiceUploadStatus::Complete && !_voice_auto_submitted) {
        _voice_auto_submitted = true;
        _voice_submit_rejected = false;
        if (!prepareVoiceTarget() ||
            !vibecoding::GetWatchBridgeReceiver().queueVoiceSubmit(_voice_target)) {
            _voice_submit_rejected = true;
            GetHAL().vibrate(120, 65);
        }
    }
    LvglLockGuard lock;
    rebuild();
}

bool AppVibeCoding::prepareVoiceTarget(const vibecoding::TaskRow* task)
{
    const vibecoding::ProviderId currentProvider = bridgeProvider();
    if (_voice_target_explicit && _voice_target.provider != currentProvider) {
        _voice_target = {};
        _voice_target_valid = false;
        _voice_target_explicit = false;
    }
    if (task && task->provider != currentProvider) {
        _voice_target = {};
        _voice_target_valid = false;
        _voice_target_explicit = false;
        return false;
    }
    // Freeze an explicit selection before consulting the latest snapshot. A
    // refresh may reorder or temporarily omit a conversation between tapping
    // the task and finishing dictation; that must not erase the user's choice.
    const std::string& selectedTaskIdentity = vibecoding::voiceTargetTaskIdentity(
        _voice_target.active_window, _voice_target.session_id, _voice_target.conversation_id);
    const bool frozenExplicit = _voice_target_explicit &&
        _voice_target.provider == currentProvider && !_voice_target.host_id.empty() &&
        !selectedTaskIdentity.empty();
    const std::string frozenHost = frozenExplicit ? _voice_target.host_id : std::string{};
    const std::string frozenSession = frozenExplicit ? selectedTaskIdentity : std::string{};
    const bool explicitlySelected = task != nullptr || frozenExplicit;
    if (!task) {
        const char* selectedHost = frozenExplicit ? frozenHost.c_str() : nullptr;
        const char* selectedSession = frozenExplicit ? frozenSession.c_str() : nullptr;
        const std::size_t index = vibecoding::selectVoiceTargetIndex(
            _bridge_state.tasks.data(), _bridge_state.task_count, currentProvider,
            selectedHost, selectedSession);
        if (index != vibecoding::kNoVoiceTarget) task = &_bridge_state.tasks[index];
    }
    const std::string targetHost = task ? task->host_id.data() : frozenHost;
    const std::string targetSession = task ? task->session_id.data() : frozenSession;
    // Delivery follows the provider selected on the Watch, not the cursor.
    //
    // Routing through a provider session made the destination depend on whether
    // that particular session happened to be writable, so choosing Codex could
    // fail outright or land somewhere else. Addressing the provider's desktop
    // application instead is decided entirely by the selection in front of the
    // wearer: it cannot be refused as unwritable, and it reaches Claude Desktop,
    // which has no session-input channel at all.
    //
    // The task, when one is chosen, no longer changes the destination - only
    // which conversation the wearer is expected to have open. Switching the
    // application to that conversation is not something either desktop app
    // exposes, so it is shown rather than silently assumed.
    // The host id travels with the focused-window report, so a Bridge that sends
    // no window information cannot be addressed this way and the session path
    // below still applies.
    // Each precondition is reported because a submit that silently took the
    // session path was indistinguishable from one that had no window to use.
    const bool providerTargetSupported =
        currentProvider == vibecoding::ProviderId::Codex ? _bridge_state.input_target_codex
      : currentProvider == vibecoding::ProviderId::Claude ? _bridge_state.input_target_claude
      : _bridge_state.input_target_dsh;
    const bool exactTaskAvailable = !targetHost.empty() && !targetSession.empty() &&
        (!task || task->provider == currentProvider);
    const auto targetRoute = vibecoding::selectVoiceTargetRoute(
        currentProvider, providerTargetSupported, exactTaskAvailable,
        _bridge_state.controller_lease_epoch != 0, _bridge_state.input_target_window,
        _bridge_state.active_window_host_id[0] != '\0');
    // The serial console is readable by anything plugged into the USB port, so
    // this reports only whether each precondition holds - never the host id or
    // the name of the application the wearer has in front.
    ESP_LOGW("VibeCoding", "voice target: lease=%u provider_target=%d window_target=%d host=%s app=%s",
             static_cast<unsigned>(_bridge_state.controller_lease_epoch),
             providerTargetSupported ? 1 : 0,
             _bridge_state.input_target_window ? 1 : 0,
             _bridge_state.active_window_host_id[0] != '\0' ? "set" : "(none)",
             _bridge_state.active_window_app[0] != '\0' ? "set" : "(none)");
    // A provider-native channel wins because it can prove the exact session.
    // DSH must never fall back to window paste: its Companion exists precisely
    // to prevent text from landing in another app or another DSH conversation.
    if (targetRoute == vibecoding::VoiceTargetRoute::ProviderSession) {
        _voice_target = {};
        _voice_target.active_window = false;
        _voice_target.provider = currentProvider;
        _voice_target.controller_lease_epoch = _bridge_state.controller_lease_epoch;
        _voice_target.host_id = targetHost;
        _voice_target.session_id = targetSession;
        _voice_target.conversation_id = targetSession;
        _voice_target_valid = true;
        _voice_target_explicit = explicitlySelected;
        return true;
    }
    if (targetRoute == vibecoding::VoiceTargetRoute::Window) {
        _voice_target = {};
        _voice_target.active_window = true;
        _voice_target.provider = currentProvider;
        _voice_target.controller_lease_epoch = _bridge_state.controller_lease_epoch;
        _voice_target.host_id = exactTaskAvailable
            ? targetHost : _bridge_state.active_window_host_id.data();
        // The desktop resolves this name to an application, so bundle ids stay
        // on the side that can change them without reflashing.
        _voice_target.session_id = vibecoding::providerIdName(currentProvider);
        // The window is where the text lands; the task is which conversation
        // should be in front of the wearer when it does. Both are needed - the
        // bundle id above cannot name a conversation, and the desktop could
        // only guess at one.
        // An explicit Watch selection names a conversation to restore. Without
        // one, the task supplies only the trusted host; the desktop keeps the
        // conversation that is already active inside the selected application.
        if (explicitlySelected) _voice_target.conversation_id = targetSession;
        _voice_target_valid = true;
        _voice_target_explicit = explicitlySelected;
        return _voice_target_valid;
    }
    _voice_target_valid = false;
    _voice_target = {};
    _voice_target_explicit = false;
    return false;
}

void AppVibeCoding::reconcileVoiceTargetAfterSnapshot()
{
    // Recording and Review own a frozen destination until that Voice session
    // reaches a terminal state. Rebinding in either screen could paste reviewed
    // text into a conversation different from the one shown when recording began.
    if (!_voice_target_explicit || _screen == Screen::Recording || _screen == Screen::Review) return;

    const auto match = vibecoding::findExactVoiceTarget(
        _bridge_state.tasks.data(), _bridge_state.task_count, _voice_target.provider,
        _voice_target.host_id.c_str(), vibecoding::voiceTargetTaskIdentity(
            _voice_target.active_window, _voice_target.session_id,
            _voice_target.conversation_id).c_str());
    if (match.provider_index != vibecoding::kNoVoiceTarget) {
        // Snapshot sorting can move the selected row. Keep the highlight on the
        // same identity rather than letting its old numeric index point at a
        // different conversation.
        if (_provider == _voice_target.provider && match.provider_index <= 0xff) {
            _selected_task_index = static_cast<uint8_t>(match.provider_index);
        }
        return;
    }

    // Preserve the selection while an entire provider is temporarily absent.
    // Once a healthy snapshot contains other tasks for that provider, however,
    // the missing identity is stale. Clear it so Voice follows the currently
    // active desktop conversation instead of failing every submit forever.
    if (!match.provider_present) return;
    _selected_task_index = 0xff;
    _voice_target = {};
    _voice_target_valid = false;
    _voice_target_explicit = false;
}

AppVibeCoding::PetAssetId AppVibeCoding::currentPetAssetId() const
{
    const char* assetId = currentProviderSummary().pet.asset_id.data();
    if (std::strcmp(assetId, "claude.buddy.default") == 0) {
        return PetAssetId::ClaudeBuddyDefault;
    }
    if (std::strcmp(assetId, "codex.pet.redpanda") == 0) {
        return PetAssetId::CodexRedPanda;
    }
    if (std::strcmp(assetId, "dsh.pet.whale") == 0) {
        return PetAssetId::DshWhale;
    }
    // Unknown asset ids (including an older Bridge's "codex.pet.default" for DSH
    // and any "codex.pet.custom.<name>" a Codex pet profile produces) fall back
    // to the Provider's own pet.
    if (_provider == vibecoding::ProviderId::Claude) return PetAssetId::ClaudeBuddyDefault;
    if (_provider == vibecoding::ProviderId::Dsh) return PetAssetId::DshWhale;
    return PetAssetId::CodexRedPanda;
}

const lv_image_dsc_t* AppVibeCoding::resolvePetAsset(PetAssetId assetId) const
{
    switch (assetId) {
        case PetAssetId::ClaudeBuddyDefault:
#if VIBECODING_LOCAL_CLAUDE_PET
            // Private local override, compiled only when present (see main/CMakeLists.txt).
            return &pet_claude_local;
#else
            return &pet_claude_buddy;
#endif
        case PetAssetId::DshWhale:
            return &pet_dsh_whale;
        case PetAssetId::CodexRedPanda:
        default:
            return &pet_codex_redpanda;
    }
}

int AppVibeCoding::petYOffset() const
{
    // The whale assets use a taller 144 px canvas (room for the tap hearts) with
    // the feet near its bottom; lift them so the feet land near the other pets'.
    return currentPetAssetId() == PetAssetId::DshWhale ? petIdleYOffset - 12 : petIdleYOffset;
}

const lv_image_dsc_t* AppVibeCoding::resolvePetReactionAsset(PetAssetId assetId, uint32_t& durationMs) const
{
    // Pets with a dedicated tap animation play it once instead of the scale pulse.
    switch (assetId) {
        case PetAssetId::DshWhale:
            durationMs = pet_dsh_whale_tap_loop_ms;
            return &pet_dsh_whale_tap;
        default:
            durationMs = 0;
            return nullptr;
    }
}

const char* AppVibeCoding::petReactionPhrase(PetAssetId assetId, uint8_t index) const
{
    (void)assetId;
    const auto& pet = currentProviderSummary().pet;
    if (pet.phrase_count == 0) {
        return _provider == vibecoding::ProviderId::Codex ? "READY TO CODE!"
             : _provider == vibecoding::ProviderId::Dsh ? "DSH READY!" : "READY!";
    }
    return pet.phrases[index % pet.phrase_count].data();
}

vibecoding::ProviderId AppVibeCoding::bridgeProvider() const
{
    return _provider;
}

const vibecoding::ProviderSummary& AppVibeCoding::currentProviderSummary() const
{
    return vibecoding::providerSummary(_bridge_state, bridgeProvider());
}

std::size_t AppVibeCoding::visibleTaskCount() const
{
    std::size_t count = 0;
    for (std::size_t i = 0; i < _bridge_state.task_count; ++i) {
        if (_bridge_state.tasks[i].provider == bridgeProvider()) {
            ++count;
        }
    }
    return count;
}

const vibecoding::TaskRow* AppVibeCoding::visibleTask(std::size_t index) const
{
    std::size_t visible = 0;
    for (std::size_t i = 0; i < _bridge_state.task_count; ++i) {
        const auto& task = _bridge_state.tasks[i];
        if (task.provider != bridgeProvider()) {
            continue;
        }
        if (visible == index) {
            return &task;
        }
        ++visible;
    }
    return nullptr;
}

void AppVibeCoding::finishVoiceSession()
{
    vibecoding::GetWatchBridgeReceiver().clearVoiceUpload();
    GetHAL().discardVoiceCapture();
    _voice_target_valid = false;
    setScreen(Screen::Home);
}

void AppVibeCoding::queueDesktopInputCommand(vibecoding::DeviceCommandType type)
{
    // Addressed with the same target the dictation used, so Reset and Enter act
    // on the field that text was delivered into rather than on a fresh guess.
    if (!_voice_target_valid) return;
    vibecoding::DeviceCommand command;
    command.type = type;
    command.provider = _voice_target.provider;
    command.controller_lease_epoch = _voice_target.controller_lease_epoch;
    command.host_id = _voice_target.host_id;
    command.session_id = _voice_target.session_id;
    const bool queued = vibecoding::GetWatchBridgeReceiver().queueCommand(command);
    mclog::tagInfo(getAppInfo().name, "desktop input {}: {}",
                   type == vibecoding::DeviceCommandType::DesktopInputClear ? "clear" : "submit",
                   queued ? "queued" : "rejected");
    GetHAL().vibrate(queued ? 40 : 120);
}

bool AppVibeCoding::requestDesktopFocus(const char* source, vibecoding::ProviderId provider,
                                        const char* sourceId, const char* hostId, const char* sessionId)
{
    const char* providerText = vibecoding::providerIdName(provider);
    vibecoding::DeviceCommand command;
    command.type = vibecoding::DeviceCommandType::DesktopFocus;
    command.provider = provider;
    command.controller_lease_epoch = _bridge_state.controller_lease_epoch;
    command.host_id = hostId;
    command.session_id = sessionId;
    command.source = source;
    command.source_id = sourceId;
    const bool queued = vibecoding::GetWatchBridgeReceiver().queueCommand(command);
    // Session, task and host identifiers stay off the serial console.
    mclog::tagInfo(getAppInfo().name, "desktop focus {}: source={}, provider={}",
                   queued ? "queued" : "rejected", source, providerText);
    GetHAL().vibrate(queued ? 55 : 120, queued ? 32 : 65);
    return queued;
}

bool AppVibeCoding::queueApprovalCommand(vibecoding::DeviceCommandType type)
{
    // A panel may be older than the one-second UI poll. Do not redirect its tap
    // to a replacement request (or to a new controller lease).
    uint32_t bridgeRevision = 0;
    if (vibecoding::GetWatchBridgeReceiver().copySnapshotIfNew(
            _last_bridge_revision, _bridge_state, bridgeRevision)) {
        // Leave the UI revision unconsumed so the regular poll also repaints any
        // changed prompt text/capabilities if this action is refused.
        approvalUi.observe(_bridge_state.approval, _bridge_state.controller_lease_epoch, GetHAL().millis());
        reconcileVoiceTargetAfterSnapshot();
    }
    const auto& approval = _bridge_state.approval;
    if (_screen != Screen::Approval ||
        !approvalUi.canAct(approval, _bridge_state.controller_lease_epoch)) {
        GetHAL().vibrate(120, 65);
        return false;
    }
    if (type == vibecoding::DeviceCommandType::ApprovalAll && !approval.allow_approve_all) {
        GetHAL().vibrate(120, 65);
        return false;
    }
    if (type == vibecoding::DeviceCommandType::Interrupt && !approval.has_turn_id) {
        GetHAL().vibrate(120, 65);
        return false;
    }
    vibecoding::DeviceCommand command;
    command.type = type;
    command.provider = approval.provider;
    command.controller_lease_epoch = _bridge_state.controller_lease_epoch;
    command.host_id = approval.host_id.data();
    command.session_id = approval.session_id.data();
    command.request_id = approval.request_id.data();
    command.turn_id = approval.turn_id.data();
    command.local_seq = nextCommandSeq();
    const bool queued = vibecoding::GetWatchBridgeReceiver().queueCommand(command);
    if (queued) {
        // Followed so the session leaves "needs you" here once the Bridge accepts.
        _approval_seq = command.local_seq;
        _approval_provider = approval.provider;
        std::snprintf(_approval_session.data(), _approval_session.size(), "%s", approval.session_id.data());
        approvalUi.commandQueued(GetHAL().millis());
        _attention.settleRequest(approval.provider, approval.session_id.data(), approval.request_id.data());
    }
    GetHAL().vibrate(queued ? 70 : 120, queued ? 45 : 65);
    return queued;
}

void AppVibeCoding::startPetReaction()
{
    const uint8_t reaction = static_cast<uint8_t>(_pet_reaction_index % 3);
    _pet_reaction_index = static_cast<uint8_t>((reaction + 1) % 3);
    uint32_t reactionMs = 0;
    const lv_image_dsc_t* reactionAsset = resolvePetReactionAsset(currentPetAssetId(), reactionMs);
    _pet_reaction_until_ms = GetHAL().millis() + (reactionAsset ? reactionMs : 1200);
    _last_pet_update_ms = 0;
    GetHAL().vibrate(65, 38);

    LvglLockGuard lock;
    if (reactionAsset && _pet_image) {
        // Same canvas height and character mapping as the idle GIF, so centre
        // alignment keeps the figure in place; only the decode buffer swaps.
        if (_pet_reaction_asset == reactionAsset) {
            lv_gif_restart(_pet_image);
        } else {
            lv_gif_set_src(_pet_image, reactionAsset);
            _pet_reaction_asset = reactionAsset;
        }
        lv_image_set_scale(_pet_image, petIdleScale);
        lv_obj_align(_pet_image, LV_ALIGN_CENTER, 0, petYOffset());
    }
    if (_active_label) {
        lv_label_set_text(_active_label, petReactionPhrase(currentPetAssetId(), reaction));
        lv_obj_set_style_text_color(_active_label, lv_color_hex(colorForProvider(_provider)), 0);
        layoutHomeStatusRow();
    }
}

void AppVibeCoding::updatePetReaction()
{
    if (_pet_reaction_until_ms == 0 || !_pet_image || !_active_label) {
        return;
    }

    const uint32_t now = GetHAL().millis();
    if (now - _last_pet_update_ms < 33) {
        return;
    }
    _last_pet_update_ms = now;

    LvglLockGuard lock;
    if (now >= _pet_reaction_until_ms) {
        _pet_reaction_until_ms = 0;
        if (_pet_reaction_asset) {
            _pet_reaction_asset = nullptr;
            lv_gif_set_src(_pet_image, resolvePetAsset(currentPetAssetId()));
        }
        lv_image_set_scale(_pet_image, petIdleScale);
        lv_obj_align(_pet_image, LV_ALIGN_CENTER, 0, petYOffset());
        char active[24] = {};
        std::snprintf(active, sizeof(active), "%u RUNNING",
                      static_cast<unsigned>(currentProviderSummary().active_count));
        lv_label_set_text(_active_label, active);
        lv_obj_set_style_text_color(_active_label, lv_color_hex(colorWhite), 0);
        layoutHomeStatusRow();
        return;
    }

    if (_pet_reaction_asset) {
        return;  // the reaction GIF carries its own motion
    }
    const float phase = static_cast<float>(now % 520) / 520.0f * 6.2831853f;
    const float pulse = std::abs(std::sin(phase));
    lv_image_set_scale(_pet_image, static_cast<uint32_t>(petIdleScale + petPulseDelta * pulse));
    lv_obj_align(_pet_image, LV_ALIGN_CENTER, 0, petYOffset() - static_cast<int>(5.0f * pulse));
}

void AppVibeCoding::setScreen(Screen screen)
{
    if (_screen == screen) {
        return;
    }
    _screen = screen;
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::cycleProvider(int direction)
{
    // Physical order around the compact stack. A right swipe advances from DSH
    // to Codex to Claude and wraps to DSH; a left swipe walks it backwards.
    constexpr std::array<vibecoding::ProviderId, vibecoding::kProviderCount> order = {{
        vibecoding::ProviderId::Dsh,
        vibecoding::ProviderId::Codex,
        vibecoding::ProviderId::Claude,
    }};
    std::size_t current = 0;
    while (current + 1 < order.size() && order[current] != _provider) ++current;
    const int count = static_cast<int>(order.size());
    const int next = (static_cast<int>(current) + direction + count) % count;
    _provider = order[static_cast<std::size_t>(next)];
    _selected_task_index = 0xFF;
    _task_page = 0;
    _voice_target = {};
    _voice_target_valid = false;
    _voice_target_explicit = false;
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::handleLeftAction()
{
    switch (_screen) {
        case Screen::Home:
            if (vibecoding::homeDestination(vibecoding::HomeShoulder::Left) ==
                vibecoding::HomeDestination::Tasks) {
                _task_page = 0;
                setScreen(Screen::Tasks);
            }
            break;
        case Screen::Recording:
            if (vibecoding::voiceCancelAction(
                    _voice_finish_timed_out ? vibecoding::VoiceUiPhase::Failed
                                            : vibecoding::VoiceUiPhase::Recording) ==
                vibecoding::VoiceCancelAction::Retry) {
                beginVoiceRetry();
            } else {
                GetHAL().cancelVoiceCapture();
                GetHAL().discardVoiceCapture();
                setScreen(Screen::Home);
            }
            break;
        case Screen::Review:
            if (const auto status = vibecoding::GetWatchBridgeReceiver().voiceUploadSnapshot().status;
                status == vibecoding::VoiceUploadStatus::Uploading ||
                status == vibecoding::VoiceUploadStatus::Processing ||
                status == vibecoding::VoiceUploadStatus::Queued ||
                status == vibecoding::VoiceUploadStatus::SubmitQueued) {
                vibecoding::GetWatchBridgeReceiver().cancelVoiceUpload();
            } else if (status == vibecoding::VoiceUploadStatus::Submitting) {
                break;
            } else if (status == vibecoding::VoiceUploadStatus::Submitted) {
                queueDesktopInputCommand(vibecoding::DeviceCommandType::DesktopInputClear);
                finishVoiceSession();
            } else {
                vibecoding::GetWatchBridgeReceiver().clearVoiceUpload();
                GetHAL().discardVoiceCapture();
                _voice_target_valid = false;
                setScreen(Screen::Home);
            }
            break;
        case Screen::Tasks:
        case Screen::Notifications:
        case Screen::Settings:
            setScreen(Screen::Home);
            break;
        case Screen::Connection:
        case Screen::Hosts:
            setScreen(Screen::Settings);
            break;
        case Screen::Pairing:
            vibecoding::GetWatchBridgePairingService().cancel();
            setScreen(Screen::Settings);
            break;
        case Screen::Approval:
            if (queueApprovalCommand(vibecoding::DeviceCommandType::Reject)) {
                setScreen(Screen::Home);
            }
            break;
        case Screen::Question:
            if (_question_submitting) break;
            if (_question_error || !_question_wizard.active()) {
                closeQuestion(true);
            } else if (_question_wizard.back() == vibecoding::WizardStep::Close) {
                // Closing is not answering: the question stays pending upstream.
                closeQuestion(true);
            } else {
                LvglLockGuard lock;
                rebuild();
            }
            break;
        case Screen::Alert:
            closeAlert();
            break;
    }
}

void AppVibeCoding::handleRightAction()
{
    switch (_screen) {
        case Screen::Home:
            prepareVoiceTarget();
            if (vibecoding::homeDestination(vibecoding::HomeShoulder::Right) ==
                vibecoding::HomeDestination::Recording) {
                setScreen(Screen::Recording);
            }
            break;
        case Screen::Recording:
            beginVoiceFinish();
            break;
        case Screen::Tasks:
            // Rows open with a tap; the shoulder only turns the page.
            if (listPageCount(visibleTaskCount()) > 1) {
                _task_page = static_cast<uint8_t>((_task_page + 1) % listPageCount(visibleTaskCount()));
                LvglLockGuard lock;
                rebuild();
            }
            break;
        case Screen::Notifications: {
            const std::size_t history = std::min<std::size_t>(_bridge_state.notification_count,
                                                              _bridge_state.notifications.size());
            vibecoding::collectPending(_bridge_state, _inbox);
            vibecoding::InboxLayout layout;
            vibecoding::layoutInbox(_inbox, _inbox_read, layout);
            const std::size_t pages = vibecoding::inboxPageCount(layout.pending(), history);
            if (pages > 1) {
                _notification_page = static_cast<uint8_t>((_notification_page + 1) % pages);
                LvglLockGuard lock;
                rebuild();
            }
            break;
        }
        case Screen::Review:
            if (const auto upload = vibecoding::GetWatchBridgeReceiver().voiceUploadSnapshot();
                upload.status == vibecoding::VoiceUploadStatus::Idle ||
                upload.status == vibecoding::VoiceUploadStatus::Failed ||
                upload.status == vibecoding::VoiceUploadStatus::Cancelled) {
                prepareVoiceTarget();
                _voice_queue_result = vibecoding::GetWatchBridgeReceiver().queueVoiceUpload(_voice_target);
                if (_voice_queue_result == vibecoding::VoiceQueueResult::Queued) {
                    _last_voice_upload_status = vibecoding::VoiceUploadStatus::Idle;
                }
                LvglLockGuard lock;
                rebuild();
            } else if (upload.status == vibecoding::VoiceUploadStatus::Submitted) {
                // The text is already in the desktop field; Enter submits it there.
                queueDesktopInputCommand(vibecoding::DeviceCommandType::DesktopInputSubmit);
                // Nothing further is decided on this screen either way, and staying
                // on it left no way back out.
                finishVoiceSession();
            } else if (upload.status == vibecoding::VoiceUploadStatus::Complete) {
                _voice_submit_rejected = false;
                if (prepareVoiceTarget() &&
                    vibecoding::GetWatchBridgeReceiver().queueVoiceSubmit(_voice_target)) {
                    LvglLockGuard lock;
                    rebuild();
                } else {
                    _voice_submit_rejected = true;
                    GetHAL().vibrate(120, 65);
                    LvglLockGuard lock;
                    rebuild();
                }
            } else if (upload.status == vibecoding::VoiceUploadStatus::Submitted ||
                       upload.status == vibecoding::VoiceUploadStatus::SubmitFailed) {
                vibecoding::GetWatchBridgeReceiver().clearVoiceUpload();
                GetHAL().discardVoiceCapture();
                _voice_target_valid = false;
                GetHAL().vibrate(120, 65);
                setScreen(Screen::Home);
            }
            break;
        case Screen::Settings:
            if (vibecoding::GetWatchBridgePairingService().startWifiMaintenance() ||
                vibecoding::GetWatchBridgePairingService().active()) {
                setScreen(Screen::Pairing);
            }
            break;
        case Screen::Hosts:
            if (_selected_host_index < _host_profiles.count) {
                if (vibecoding::GetWatchBridgeReceiver().selectHostProfile(_selected_host_index)) {
                    setScreen(Screen::Settings);
                }
            } else if (_host_profiles.count < vibecoding::kMaxBridgeHostProfiles &&
                       (vibecoding::GetWatchBridgePairingService().start() ||
                        vibecoding::GetWatchBridgePairingService().active())) {
                setScreen(Screen::Pairing);
            }
            break;
        case Screen::Pairing:
            if (!vibecoding::GetWatchBridgePairingService().active()) {
                setScreen(Screen::Settings);
            }
            break;
        case Screen::Approval:
            if (queueApprovalCommand(vibecoding::DeviceCommandType::ApprovalOnce)) {
                setScreen(Screen::Home);
            }
            break;
        case Screen::Question: {
            if (_question_submitting) break;
            if (_question_error) {
                if (_question_retry_allowed) submitQuestion();
                break;
            }
            // Only answerable on the computer: the right shoulder has no action;
            // a tap on the screen brings that conversation forward.
            if (!_question_wizard.active()) break;
            switch (_question_wizard.next()) {
                case vibecoding::WizardStep::NeedSelection:
                    GetHAL().vibrate(60, 50);
                    break;
                case vibecoding::WizardStep::Submit:
                    submitQuestion();
                    break;
                case vibecoding::WizardStep::Moved: {
                    LvglLockGuard lock;
                    rebuild();
                    break;
                }
                default:
                    break;
            }
            break;
        }
        default:
            break;
    }
}

void AppVibeCoding::openTask(std::size_t index)
{
    const vibecoding::TaskRow* task = visibleTask(index);
    if (!task) return;
    // A task waiting on a decision the Watch can make opens it here.
    if (task->status == vibecoding::TaskStatus::Attention) {
        const char* session = task->session_id.data();
        if (task->attention_kind == vibecoding::AttentionKind::Question) {
            if (openQuestionFor(task->provider, session)) return;
        } else if (task->attention_kind == vibecoding::AttentionKind::Approval ||
                   task->attention_kind == vibecoding::AttentionKind::None) {
            if (openApprovalFor(task->provider, session)) return;
        }
    }
    prepareVoiceTarget(task);
    const bool focusQueued = requestDesktopFocus(
        "task", task->provider, task->id.data(),
        task->host_id.data(), task->session_id.data());
    if (vibecoding::exitTaskListAfterOpen(focusQueued)) {
        // The explicit Voice target was frozen above. Return directly
        // to Home so the wearer can dictate without an extra Back tap;
        // Voice still re-confirms this exact task before delivery.
        setScreen(Screen::Home);
    }
}

void AppVibeCoding::openNotification(std::size_t index)
{
    if (index >= _bridge_state.notification_count || index >= _bridge_state.notifications.size()) return;
    const auto& notice = _bridge_state.notifications[index];
    requestDesktopFocus("notification", notice.provider, notice.id.data(),
                        notice.host_id.data(), notice.session_id.data());
}

void AppVibeCoding::openPendingItem(std::size_t index)
{
    if (index >= _inbox.count) return;
    const vibecoding::PendingItem& item = _inbox.items[index];
    // A finished run needs nothing: the tap only marks it seen, so it leaves
    // the inbox and the Home count. The computer is not asked to switch.
    if (vibecoding::tapOnlyMarksSeen(item.kind)) {
        _inbox_read.markRead(item.key);
        // A Bridge that takes read marks clears it for good (and in Desktop);
        // the row comes back if it refuses. An older Bridge is not asked: it
        // would refuse, and the local mark is all it ever had.
        if (_bridge_state.bridge_notice_read) {
            vibecoding::DeviceCommand command;
            command.type = vibecoding::DeviceCommandType::NoticeRead;
            command.provider = item.provider;
            command.controller_lease_epoch = _bridge_state.controller_lease_epoch;
            command.host_id = item.host;
            command.session_id = item.session;
            command.local_seq = nextCommandSeq();
            const bool queued = vibecoding::GetWatchBridgeReceiver().queueCommand(command);
            if (queued) _notice_read.begin(item.key, command.local_seq);
            mclog::tagInfo(getAppInfo().name, "notice read {}", queued ? "queued" : "local only");
        }
        LvglLockGuard lock;
        rebuild();
        return;
    }
    // A decision opens its page here (even one left for later); anything else
    // brings the conversation forward on the computer and counts as read.
    vibecoding::AttentionAlert& alert = _scratch_alert;
    alert = {};
    alert.valid = true;
    alert.kind = item.kind;
    alert.provider = item.provider;
    std::snprintf(alert.host_id.data(), alert.host_id.size(), "%s", item.host);
    std::snprintf(alert.session_id.data(), alert.session_id.size(), "%s", item.session);
    std::snprintf(alert.title.data(), alert.title.size(), "%s", item.title);
    std::snprintf(alert.task_id.data(), alert.task_id.size(), "%s", item.task_id);
    std::snprintf(alert.request_id.data(), alert.request_id.size(), "%s", item.request_id);
    if (openAlertOnWatch(alert, false)) return;
    const uint64_t key = item.key;
    const bool queued = requestDesktopFocus("task", alert.provider,
                                            alert.task_id[0] != '\0' ? alert.task_id.data() : alert.session_id.data(),
                                            alert.host_id.data(), alert.session_id.data());
    if (queued) _inbox_read.markRead(key);
    LvglLockGuard lock;
    rebuild();
}

void AppVibeCoding::handleTap(const lv_point_t& point)
{
    if (_screen == Screen::Tasks && point.x >= 60 && point.x <= 406 && point.y >= 128) {
        // Rows are 53 tall on a 60 pitch. Requiring the touch to land inside the
        // drawn pill left the 6px between every pair of rows inert, so a tenth of
        // the list produced no selection, no haptic and no log. The pitch is the
        // target instead: each row owns its full 60px.
        const int row = (point.y - 128) / 60;
        const std::size_t total = visibleTaskCount();
        const std::size_t first = listPageStart(_task_page, total);
        const std::size_t index = first + static_cast<std::size_t>(row);
        if (row >= 0 && row < static_cast<int>(listPageRows) && index < total) {
            _selected_task_index = static_cast<uint8_t>(index);
            openTask(index);
            // A rejected queue keeps the list open; only then redraw the newly
            // selected row. Successful opens already rebuilt the Home screen.
            if (_screen == Screen::Tasks) {
                LvglLockGuard lock;
                rebuild();
            }
        }
    } else if (_screen == Screen::Notifications) {
        // Rows are hit-tested where they were drawn; the gap between two rows
        // belongs to the nearer one.
        int hit = -1;
        {
            LvglLockGuard lock;
            for (std::size_t i = 0; i < _inbox_row_count; ++i) {
                if (!_inbox_rows[i]) continue;
                lv_area_t area = {};
                lv_obj_get_coords(_inbox_rows[i], &area);
                if (point.x >= area.x1 && point.x <= area.x2 && point.y >= area.y1 - 4 && point.y <= area.y2 + 4) {
                    hit = static_cast<int>(i);
                }
            }
        }
        if (hit >= 0) {
            const vibecoding::InboxRow entry = _inbox_page_rows[static_cast<std::size_t>(hit)];
            if (entry.pending) {
                openPendingItem(entry.index);
            } else if (entry.index < _bridge_state.notification_count) {
                _selected_notification_index = static_cast<uint8_t>(entry.index);
                _provider = _bridge_state.notifications[entry.index].provider;
                {
                    LvglLockGuard lock;
                    rebuild();
                }
                openNotification(entry.index);
            }
        }
    } else if (_screen == Screen::Approval) {
        const auto within = [&point](lv_obj_t* target, int slop) {
            if (!target) return false;
            lv_area_t area = {};
            lv_obj_get_coords(target, &area);
            return point.x >= area.x1 - slop && point.x <= area.x2 + slop && point.y >= area.y1 - slop &&
                   point.y <= area.y2 + slop;
        };
        bool details = false;
        bool all = false;
        bool interrupt = false;
        {
            LvglLockGuard lock;
            // The DETAILS link is small text; give it a finger-sized target.
            details = within(_approval_details_btn, 16);
            all = within(_approval_allow_btn, 0);
            interrupt = within(_approval_interrupt_btn, 0);
        }
        if (details) {
            _approval_details_open = !_approval_details_open;
            GetHAL().vibrate(30, 30);
            LvglLockGuard lock;
            rebuild();
        } else if (all) {
            // Only drawn when the broader grant is offered.
            if (_bridge_state.approval.allow_approve_all &&
                queueApprovalCommand(vibecoding::DeviceCommandType::ApprovalAll)) {
                setScreen(Screen::Home);
            }
        } else if (interrupt) {
            if (queueApprovalCommand(vibecoding::DeviceCommandType::Interrupt)) {
                setScreen(Screen::Home);
            }
        }
    } else if (_screen == Screen::Settings && point.x >= 60 && point.x <= 406 && point.y >= 128) {
        const int index = (point.y - 128) / 60;
        const int rowTop = 128 + index * 60;
        if (index == 0 && point.y <= rowTop + 53) {
#if VIBECODING_BLE_RUNTIME
            // A hidden toggle that redrew to the same words read as a dead
            // control; the choice is now an explicit screen.
            setScreen(Screen::Connection);
#else
            if (vibecoding::GetWatchBridgePairingService().startWifiMaintenance() ||
                vibecoding::GetWatchBridgePairingService().active()) setScreen(Screen::Pairing);
#endif
        } else if (index == 1 && point.y <= rowTop + 53) {
            _selected_host_index = 0xFF;
            setScreen(Screen::Hosts);
        }
    } else if (_screen == Screen::Connection && point.x >= 60 && point.x <= 406 && point.y >= 128) {
        const int index = (point.y - 128) / 60;
        const int rowTop = 128 + index * 60;
        if (index >= 0 && index <= 2 && point.y <= rowTop + 53) {
            vibecoding::GetWatchBridgeReceiver().setTransportPreference(
                static_cast<vibecoding::TransportPreference>(index));
            setScreen(Screen::Settings);
        }
    } else if (_screen == Screen::Hosts && point.x >= 60 && point.x <= 406 && point.y >= 128) {
        const int index = (point.y - 128) / 60;
        const int rowTop = 128 + index * 60;
        if (index >= 0 && index <= static_cast<int>(_host_profiles.count) && index < 4 &&
            point.y <= rowTop + 53) {
            _selected_host_index = static_cast<uint8_t>(index);
            {
                LvglLockGuard lock;
                rebuild();
            }
            handleRightAction();
        }
    } else if (_screen == Screen::Home) {
        constexpr int switchLeft = 134;
        constexpr int switchRight = 332;
        if (point.x >= switchLeft && point.x <= switchRight && point.y >= 68 && point.y <= 106) {
            const int localX = point.x - switchLeft;
            const int segment = localX < 71 ? 0 : localX < 128 ? 1 : 2;
            const auto selected = static_cast<vibecoding::ProviderId>(segment);
            if (selected != _provider) {
                _provider = selected;
                _selected_task_index = 0xFF;
                _task_page = 0;
                _voice_target = {};
                _voice_target_valid = false;
                _voice_target_explicit = false;
                LvglLockGuard lock;
                rebuild();
            }
        } else if (point.x >= 133 && point.x <= 333 && point.y >= 129 && point.y <= 329) {
            startPetReaction();
        }
    }
}

void AppVibeCoding::updateTouchGesture()
{
    lv_indev_t* indev = GetHAL().lvTouchpad;
    if (!indev) {
        return;
    }

    const lv_indev_state_t state = lv_indev_get_state(indev);
    lv_point_t point              = {};
    lv_indev_get_point(indev, &point);

    if (state == LV_INDEV_STATE_PR && _last_touch_state == LV_INDEV_STATE_REL) {
        _touch_start    = point;
        _touch_tracking = true;
    } else if (state == LV_INDEV_STATE_REL && _last_touch_state == LV_INDEV_STATE_PR && _touch_tracking) {
        const int dx = point.x - _touch_start.x;
        const int dy = point.y - _touch_start.y;
        _touch_tracking = false;
        const bool guarded = static_cast<int32_t>(_input_guard_until_ms - GetHAL().millis()) > 0;
        const bool tapped = std::abs(dx) < 18 && std::abs(dy) < 18;
        const bool swipeDown = dy > 55 && dy > std::abs(dx);

        if (guarded) {
            // Misfire guard: a reminder or a decision screen just took over
            // the screen; a touch already under way belongs to what was there.
        } else if ((_screen == Screen::Approval || _screen == Screen::Question) && swipeDown) {
            // Pulling down inside the command text or the question page (or
            // with it already scrolled) is reading, not leaving.
            bool reading = false;
            if (_scroll_area) {
                LvglLockGuard lock;
                lv_area_t area = {};
                lv_obj_get_coords(_scroll_area, &area);
                reading = lv_obj_get_scroll_y(_scroll_area) > 0 ||
                          (_touch_start.x >= area.x1 && _touch_start.x <= area.x2 &&
                           _touch_start.y >= area.y1 && _touch_start.y <= area.y2);
            }
            if (!reading && _screen == Screen::Approval) {
                // Later: leave without deciding; the request is not offered again by itself.
                leaveApprovalUndecided();
                setScreen(Screen::Home);
            } else if (!reading && !_question_submitting) {
                closeQuestion(true);
            }
        } else if (_screen == Screen::Question) {
            // The page scrolls once a drag passes LVGL's 10 px limit, so only a
            // press that stayed inside it is a tap.
            const bool still = std::abs(dx) < 10 && std::abs(dy) < 10;
            const auto& question = _bridge_state.question;
            if (!still || _question_submitting) {
                // Scrolling, or waiting for the answer's receipt.
            } else if (!_question_wizard.active()) {
                // Only answerable on the computer: the screen is the target.
                if (question.present && question.request_id == _question_request) {
                    _attention.settleRequest(question.provider, question.session_id.data(),
                                             question.request_id.data());
                    _question_request = {};
                    openOnComputer(question.provider, question.request_id.data(), question.host_id.data(),
                                   question.session_id.data());
                }
            } else if (!_question_error) {
                int hit = -1;
                {
                    LvglLockGuard lock;
                    lv_area_t page = {};
                    if (_scroll_area) lv_obj_get_coords(_scroll_area, &page);
                    const bool onPage = _scroll_area && _touch_start.x >= page.x1 && _touch_start.x <= page.x2 &&
                                        _touch_start.y >= page.y1 && _touch_start.y <= page.y2;
                    for (std::size_t i = 0; onPage && i < _question_rows.size(); ++i) {
                        if (!_question_rows[i]) continue;
                        lv_area_t row = {};
                        lv_obj_get_coords(_question_rows[i], &row);
                        if (_touch_start.x >= row.x1 && _touch_start.x <= row.x2 &&
                            _touch_start.y >= row.y1 && _touch_start.y <= row.y2) {
                            hit = static_cast<int>(i);
                        }
                    }
                }
                if (hit >= 0 && _question_wizard.toggle(static_cast<uint8_t>(hit))) {
                    GetHAL().vibrate(30, 30);
                    refreshQuestionSelection();
                }
            }
        } else if (_screen == Screen::Alert && swipeDown) {
            closeAlert();
        } else if (_screen == Screen::Alert) {
            if (tapped) activateAlert();
        } else if (_screen == Screen::Notifications && dy < -55 && std::abs(dy) > std::abs(dx)) {
            setScreen(Screen::Home);
        } else if (_screen == Screen::Settings && dy > 55 && std::abs(dy) > std::abs(dx)) {
            setScreen(Screen::Home);
        } else if (_screen == Screen::Home && std::abs(dx) > 55 && std::abs(dx) > std::abs(dy)) {
            cycleProvider(dx > 0 ? 1 : -1);
        } else if (_screen == Screen::Home && _touch_start.y <= 30 && dy > 55 && dy > std::abs(dx)) {
            _notification_page = 0;
            setScreen(Screen::Notifications);
        } else if (_screen == Screen::Home && _touch_start.y >= 436 && dy < -55 && -dy > std::abs(dx)) {
            setScreen(Screen::Settings);
        } else {
            // Only these three screens tell a tap from a swipe, and their swipe
            // branches above have already claimed anything that qualified.
            // Elsewhere there is no gesture to confuse a tap with, so demanding
            // the finger stay inside 18px - about 4% of the screen - discarded
            // presses that were plainly taps. The press point is the target:
            // it is what the wearer aimed at.
            const bool usesSwipe = _screen == Screen::Home ||
                                   _screen == Screen::Notifications ||
                                   _screen == Screen::Settings;
            if (!usesSwipe || (std::abs(dx) < 18 && std::abs(dy) < 18)) {
                handleTap(_touch_start);
            }
        }
    }

    _last_touch_state = state;
}
