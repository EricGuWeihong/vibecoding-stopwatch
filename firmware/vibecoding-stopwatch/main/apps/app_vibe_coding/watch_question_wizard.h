/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_command.h"
#include "watch_bridge_state.h"

#include <array>
#include <cstdint>
#include <cstring>

namespace vibecoding {

enum class WizardStep : uint8_t {
    /** Nothing changed (no active question). */
    None,
    /** Moved to another item; redraw. */
    Moved,
    /** Right on the last item with a choice made: send the answers. */
    Submit,
    /** Left on the first item: close without answering; the question stays pending. */
    Close,
    /** Right with nothing chosen on this item: refuse with a short buzz. */
    NeedSelection,
};

/**
 * One-item-per-page answer flow for a snapshot question. Holds only indices
 * and bitmasks, so a snapshot refresh cannot reshuffle the wearer's choices;
 * `matches()` tells the caller when the question itself changed underneath.
 */
class QuestionWizard {
public:
    bool begin(const QuestionPrompt& prompt)
    {
        *this = QuestionWizard{};
        if (!prompt.present || !prompt.answerable || prompt.item_count == 0 ||
            prompt.item_count > kMaxQuestionItems) {
            return false;
        }
        _active = true;
        _count = prompt.item_count;
        _request_id = prompt.request_id;
        for (uint8_t i = 0; i < _count; ++i) {
            const QuestionItem& item = prompt.items[i];
            _multi[i] = item.multi;
            _options[i] = item.option_count;
            _masks[i] = item.default_mask;
        }
        return true;
    }

    /** Same request id and shape as when the wizard began. */
    bool matches(const QuestionPrompt& prompt) const
    {
        if (!_active || !prompt.present || !prompt.answerable || prompt.item_count != _count ||
            prompt.request_id != _request_id) {
            return false;
        }
        for (uint8_t i = 0; i < _count; ++i) {
            if (prompt.items[i].option_count != _options[i] || prompt.items[i].multi != _multi[i]) return false;
        }
        return true;
    }

    /** Tap on a row: single choice selects it (tapping it again clears); multi toggles. */
    bool toggle(uint8_t option)
    {
        if (!_active || option >= _options[_index]) return false;
        const uint8_t bit = static_cast<uint8_t>(1U << option);
        if (_multi[_index]) {
            _masks[_index] = static_cast<uint8_t>(_masks[_index] ^ bit);
        } else {
            _masks[_index] = _masks[_index] == bit ? static_cast<uint8_t>(0) : bit;
        }
        return true;
    }

    WizardStep next()
    {
        if (!_active) return WizardStep::None;
        if (_masks[_index] == 0) return WizardStep::NeedSelection;
        if (_index + 1 < _count) {
            ++_index;
            return WizardStep::Moved;
        }
        return WizardStep::Submit;
    }

    WizardStep back()
    {
        if (!_active) return WizardStep::None;
        if (_index > 0) {
            --_index;
            return WizardStep::Moved;
        }
        return WizardStep::Close;
    }

    /** Fills the answer fields of a QuestionAnswer command. */
    bool fillAnswers(DeviceCommand& command) const
    {
        if (!_active) return false;
        command.answer_count = _count;
        for (uint8_t i = 0; i < kMaxQuestionItems; ++i) {
            command.answer_masks[i] = i < _count ? _masks[i] : 0;
            if (i < _count && _masks[i] == 0) return false;
        }
        return true;
    }

    bool active() const { return _active; }
    uint8_t index() const { return _index; }
    uint8_t count() const { return _count; }
    bool isLast() const { return _active && _index + 1 == _count; }
    bool selected(uint8_t option) const { return _active && (_masks[_index] & (1U << option)) != 0; }
    uint8_t mask(uint8_t item) const { return item < kMaxQuestionItems ? _masks[item] : 0; }
    const std::array<char, 161>& requestId() const { return _request_id; }

private:
    bool _active = false;
    uint8_t _index = 0;
    uint8_t _count = 0;
    std::array<bool, kMaxQuestionItems> _multi = {};
    std::array<uint8_t, kMaxQuestionItems> _options = {};
    std::array<uint8_t, kMaxQuestionItems> _masks = {};
    std::array<char, 161> _request_id = {};
};

}  // namespace vibecoding
