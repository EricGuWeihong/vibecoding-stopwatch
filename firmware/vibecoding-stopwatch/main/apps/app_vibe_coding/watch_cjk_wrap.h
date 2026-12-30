/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

namespace vibecoding {

/**
 * Line breaking for the CJK labels, with the Chinese typesetting rule LVGL
 * lacks (避头尾): a closing mark - ，。、；：！？）》」』】”’…—·% and ASCII
 * ,.;:!?)]}% - never starts a line, and an opening one - （《「『【“‘ and
 * ASCII ([{ - never ends one. LVGL breaks Chinese anywhere, so a comma that
 * did not fit was put at the head of the next line on its own.
 *
 * The text comes back with '\n' at every break. Each line is measured exactly
 * the way lv_text_get_next_line() measures it (advance of a glyph given the
 * next one, letter spacing between glyphs), so a LV_LABEL_LONG_WRAP label of
 * the same width takes the lines as they are and adds no breaks of its own.
 *
 * Rules, in order of preference at an overflow:
 *   1. break where a break is natural (next to a Chinese character, at a
 *      space, after - / \ _ , ; : ) ] } | &) and the marks above are honoured -
 *      in practice the last one or two characters move down with the mark;
 *   2. otherwise break inside a word (a path or identifier longer than the
 *      line), still honouring the marks;
 *   3. otherwise break where the line is full.
 * Spaces at a break are dropped; explicit '\n' and '\r' are kept as they are.
 */
namespace cjk_wrap {

struct Glyph {
    std::uint32_t codepoint;
    std::uint32_t offset;
    std::uint32_t size;
};

inline Glyph decodeAt(const char* text, std::size_t length, std::size_t at)
{
    const auto byte = [&](std::size_t index) { return static_cast<std::uint8_t>(text[index]); };
    const std::uint8_t lead = byte(at);
    const auto offset = static_cast<std::uint32_t>(at);
    if (lead < 0x80) return {lead, offset, 1};
    const std::size_t size = lead >= 0xF8 ? 0 : lead >= 0xF0 ? 4 : lead >= 0xE0 ? 3 : lead >= 0xC0 ? 2 : 0;
    if (size == 0 || at + size > length) return {0xFFFD, offset, 1};
    std::uint32_t codepoint = lead & (0x7Fu >> size);
    for (std::size_t i = 1; i < size; ++i) {
        const std::uint8_t next = byte(at + i);
        if ((next & 0xC0) != 0x80) return {0xFFFD, offset, 1};
        codepoint = (codepoint << 6) | (next & 0x3Fu);
    }
    return {codepoint, offset, static_cast<std::uint32_t>(size)};
}

/** Chinese characters and the punctuation set around them. */
inline bool isCjkLike(std::uint32_t c)
{
    return (c >= 0x2E80 && c <= 0x2FDF) || (c >= 0x3000 && c <= 0x30FF) || (c >= 0x31C0 && c <= 0x31EF) ||
           (c >= 0x3400 && c <= 0x4DBF) || (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0xF900 && c <= 0xFAFF) ||
           (c >= 0xFE10 && c <= 0xFE1F) || (c >= 0xFE30 && c <= 0xFE4F) || (c >= 0xFF00 && c <= 0xFFEF) ||
           c == 0x00B7 || c == 0x2014 || c == 0x2015 || c == 0x2018 || c == 0x2019 || c == 0x201C ||
           c == 0x201D || c == 0x2026;
}

/** May not be the first character of a line. */
inline bool noLineStart(std::uint32_t c)
{
    if (c < 0x80) return c != 0 && std::strchr(",.;:!?)]}%", static_cast<int>(c)) != nullptr;
    switch (c) {
        case 0xFF0C:  // ，
        case 0x3002:  // 。
        case 0x3001:  // 、
        case 0xFF1B:  // ；
        case 0xFF1A:  // ：
        case 0xFF01:  // ！
        case 0xFF1F:  // ？
        case 0xFF09:  // ）
        case 0xFF3D:  // ］
        case 0xFF5D:  // ｝
        case 0xFF05:  // ％
        case 0xFF0E:  // ．
        case 0x3009:  // 〉
        case 0x300B:  // 》
        case 0x300D:  // 」
        case 0x300F:  // 』
        case 0x3011:  // 】
        case 0x3015:  // 〕
        case 0x3017:  // 〗
        case 0x201D:  // ”
        case 0x2019:  // ’
        case 0x2026:  // …
        case 0x2014:  // —
        case 0x2015:  // ―
        case 0x00B7:  // ·
        case 0x30FB:  // ・
            return true;
        default:
            return false;
    }
}

/** May not be the last character of a line. */
inline bool noLineEnd(std::uint32_t c)
{
    if (c < 0x80) return c != 0 && std::strchr("([{", static_cast<int>(c)) != nullptr;
    switch (c) {
        case 0xFF08:  // （
        case 0xFF3B:  // ［
        case 0xFF5B:  // ｛
        case 0x3008:  // 〈
        case 0x300A:  // 《
        case 0x300C:  // 「
        case 0x300E:  // 『
        case 0x3010:  // 【
        case 0x3014:  // 〔
        case 0x3016:  // 〖
        case 0x201C:  // “
        case 0x2018:  // ‘
            return true;
        default:
            return false;
    }
}

/** Whether a line may end between `before` and `after` without splitting a word. */
inline bool naturalBreak(std::uint32_t before, std::uint32_t after)
{
    if (before == ' ' || after == ' ') return true;
    if (isCjkLike(before) || isCjkLike(after)) return true;
    return before < 0x80 && before != 0 && std::strchr("-/\\_,;:)]}|&", static_cast<int>(before)) != nullptr;
}

inline bool isHardBreak(std::uint32_t c)
{
    return c == '\n' || c == '\r';
}

}  // namespace cjk_wrap

/**
 * `measure(letter, next)` returns the advance of `letter` when followed by
 * `next` ('\n' at the end of a line), i.e. lv_font_get_glyph_width().
 */
template <typename Measure>
std::string wrapCjkText(const char* text, int maxWidth, int letterSpace, Measure&& measure)
{
    using cjk_wrap::Glyph;
    std::string out;
    if (text == nullptr || text[0] == '\0') return out;
    const std::size_t length = std::strlen(text);
    std::vector<Glyph> glyphs;
    glyphs.reserve(length);
    for (std::size_t at = 0; at < length;) {
        const Glyph glyph = cjk_wrap::decodeAt(text, length, at);
        glyphs.push_back(glyph);
        at += glyph.size;
    }
    const std::size_t count = glyphs.size();
    out.reserve(length + length / 8 + 4);

    const auto codepointAt = [&](std::size_t index) -> std::uint32_t {
        return index < count ? glyphs[index].codepoint : 0;
    };
    const auto advance = [&](std::size_t index, std::uint32_t next) {
        const int width = static_cast<int>(measure(glyphs[index].codepoint, next));
        return width > 0 ? width + letterSpace : 0;
    };
    // [first, end) set as one line that ends there, as lv_text_get_next_line() sums it.
    const auto lineWidth = [&](std::size_t first, std::size_t end) {
        int sum = 0;
        for (std::size_t i = first; i < end; ++i) {
            sum += advance(i, i + 1 < end ? glyphs[i + 1].codepoint : static_cast<std::uint32_t>('\n'));
        }
        return sum - letterSpace;
    };
    const auto emit = [&](std::size_t first, std::size_t end) {
        if (end <= first) return;
        const std::size_t from = glyphs[first].offset;
        const std::size_t to = glyphs[end - 1].offset + glyphs[end - 1].size;
        out.append(text + from, to - from);
    };

    std::size_t start = 0;
    while (start < count) {
        std::size_t hard = start;
        while (hard < count && !cjk_wrap::isHardBreak(glyphs[hard].codepoint)) ++hard;

        // Longest run that fits; a single glyph wider than the line still goes.
        std::size_t end = start;
        int prefix = 0;
        while (end < hard) {
            if (end > start && prefix + advance(end, '\n') - letterSpace > maxWidth) break;
            prefix += advance(end, codepointAt(end + 1));
            ++end;
        }
        if (end == hard) {
            emit(start, hard);
            if (hard < count) emit(hard, hard + 1);
            start = hard + 1;
            continue;
        }

        const auto firstVisible = [&](std::size_t at) {
            while (at < hard && glyphs[at].codepoint == ' ') ++at;
            return at;
        };
        const auto trimmedEnd = [&](std::size_t at) {
            while (at > start && glyphs[at - 1].codepoint == ' ') --at;
            return at;
        };
        const auto acceptable = [&](std::size_t at) {
            const std::size_t lineEnd = trimmedEnd(at);
            const std::size_t nextStart = firstVisible(at);
            if (lineEnd == start) return false;
            if (nextStart < hard && cjk_wrap::noLineStart(glyphs[nextStart].codepoint)) return false;
            if (cjk_wrap::noLineEnd(glyphs[lineEnd - 1].codepoint)) return false;
            return lineWidth(start, lineEnd) <= maxWidth;
        };
        std::size_t breakAt = 0;
        for (std::size_t at = end; at > start && breakAt == 0; --at) {
            if (cjk_wrap::naturalBreak(glyphs[at - 1].codepoint, glyphs[at].codepoint) && acceptable(at)) breakAt = at;
        }
        for (std::size_t at = end; at > start && breakAt == 0; --at) {
            if (acceptable(at)) breakAt = at;
        }
        if (breakAt == 0) breakAt = end;

        emit(start, trimmedEnd(breakAt));
        out.push_back('\n');
        start = firstVisible(breakAt);
        // A line break right after this one would only add an empty line.
        if (start == hard && hard < count) {
            if (glyphs[start].codepoint == '\r') ++start;
            if (start < count && glyphs[start].codepoint == '\n') ++start;
        }
    }
    return out;
}

}  // namespace vibecoding
