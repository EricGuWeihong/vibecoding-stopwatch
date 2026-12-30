/*
 * SPDX-FileCopyrightText: 2026 M5Stack Technology CO LTD
 *
 * SPDX-License-Identifier: MIT
 */
#pragma once
#include <lvgl.h>

LV_FONT_DECLARE(MontserratSemiBold26);
LV_FONT_DECLARE(CommissionerMedium64);
LV_FONT_DECLARE(CommissionerMedium108);
LV_FONT_DECLARE(lv_font_maple_mono_medium_24);
LV_FONT_DECLARE(lv_font_maple_mono_medium_28);
LV_FONT_DECLARE(lv_font_maple_mono_medium_48);
/** Single CJK face; the review transcript is read, so it sets the size. */
LV_FONT_DECLARE(vibecoding_cjk_22);

LV_IMG_DECLARE(icon_indicator_left);
LV_IMG_DECLARE(icon_indicator_right);
LV_IMG_DECLARE(icon_clock);
LV_IMG_DECLARE(icon_setup);
LV_IMG_DECLARE(icon_imu);
LV_IMG_DECLARE(icon_fft);
LV_IMG_DECLARE(icon_stopwatch);
LV_IMG_DECLARE(icon_badge);
LV_IMG_DECLARE(icon_lucky_wheel);
LV_IMG_DECLARE(icon_watch_face);
LV_IMG_DECLARE(icon_vibe_coding);
LV_IMG_DECLARE(pet_codex_redpanda);
LV_IMG_DECLARE(pet_claude_buddy);
#if VIBECODING_LOCAL_CLAUDE_PET
/** Optional private art from assets/images/local/ (git-ignored); see main/CMakeLists.txt. */
LV_IMG_DECLARE(pet_claude_local);
#endif
LV_IMG_DECLARE(pet_dsh_whale);
LV_IMG_DECLARE(pet_dsh_whale_tap);
/** One loop of the tap reaction; generated next to the asset. */
extern const uint32_t pet_dsh_whale_tap_loop_ms;

LV_IMG_DECLARE(classic_hour_hand);
LV_IMG_DECLARE(classic_minute_hand);
LV_IMG_DECLARE(classic_second_hand);
LV_IMG_DECLARE(lucky_wheel_pointer);
LV_IMG_DECLARE(alarm_icon);
LV_IMG_DECLARE(icon_edit_badge);
LV_IMG_DECLARE(icon_bat_lightning);
