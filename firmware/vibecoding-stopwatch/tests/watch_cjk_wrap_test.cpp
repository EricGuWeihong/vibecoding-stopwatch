#include "apps/app_vibe_coding/watch_cjk_wrap.h"

#include <cstdint>
#include <cstdio>
#include <string>

namespace {

// Chinese and its punctuation 10 px, a space 3 px, other ASCII 5 px.
int measure(std::uint32_t letter, std::uint32_t)
{
    if (letter == '\n' || letter == '\r') return 0;
    if (letter == ' ') return 3;
    return vibecoding::cjk_wrap::isCjkLike(letter) ? 10 : 5;
}

int failures = 0;

void expectWrap(const char* text, int width, const char* expected, int letterSpace = 0)
{
    const std::string actual = vibecoding::wrapCjkText(text, width, letterSpace, measure);
    if (actual != expected) {
        std::printf("FAIL width=%d\n  text:     [%s]\n  expected: [%s]\n  actual:   [%s]\n", width, text,
                    expected, actual.c_str());
        ++failures;
    }
}

}  // namespace

int main()
{
    // A line that is exactly full keeps its last character.
    expectWrap("一二三四五", 50, "一二三四五");
    expectWrap("一二三四五六七八九十", 50, "一二三四五\n六七八九十");
    // A comma or full stop never opens a line: the character before it moves down too.
    expectWrap("一二三四五，六七", 50, "一二三四\n五，六七");
    expectWrap("一二三四五。", 50, "一二三四\n五。");
    // Two closing marks in a row move two characters.
    expectWrap("甲乙丙丁。”己庚", 50, "甲乙丙\n丁。”己庚");
    expectWrap("甲乙丙丁戊……", 60, "甲乙丙丁\n戊……");
    // Closing bracket, ASCII closing bracket, percent.
    expectWrap("甲乙丙丁戊）己", 50, "甲乙丙丁\n戊）己");
    expectWrap("甲乙丙丁戊)己", 50, "甲乙丙丁\n戊)己");
    expectWrap("甲乙丙丁戊%", 50, "甲乙丙丁\n戊%");
    expectWrap("共计99%", 30, "共计\n99%");
    // An opening bracket or quote never ends a line.
    expectWrap("甲乙丙丁（戊己）", 50, "甲乙丙丁\n（戊己）");
    expectWrap("他说：“好的”", 40, "他说：\n“好的”");
    // English inside Chinese stays whole; it breaks at its edges.
    expectWrap("我们用TypeScript写代码", 80, "我们用TypeScript\n写代码");
    expectWrap("我们用TypeScript写代码", 60, "我们用\nTypeScript写\n代码");
    // English breaks at spaces, and the space at the break is dropped.
    expectWrap("hello world foo", 40, "hello\nworld\nfoo");
    expectWrap("hello   \nworld", 25, "hello\nworld");
    // A trailing ASCII comma stays with its word.
    expectWrap("run tests, then", 50, "run tests,\nthen");
    // A word longer than the line is cut where the line is full.
    expectWrap("abcdefghijklmnop", 30, "abcdef\nghijkl\nmnop");
    // A path breaks after a separator rather than inside a name.
    expectWrap("src/watch/app.cpp", 60, "src/watch/\napp.cpp");
    // Explicit line breaks are kept as they are.
    expectWrap("甲乙\n丙丁", 50, "甲乙\n丙丁");
    expectWrap("一二三四五\n六", 50, "一二三四五\n六");
    // Letter spacing counts between glyphs, not after the last one.
    expectWrap("一二三四五六", 52, "一二三四\n五六", 2);
    expectWrap("一二三四五六", 58, "一二三四五\n六", 2);
    // Nothing to wrap.
    expectWrap("", 50, "");
    if (!vibecoding::wrapCjkText(nullptr, 50, 0, measure).empty()) {
        std::printf("FAIL nullptr text\n");
        ++failures;
    }
    // Malformed UTF-8 passes through byte for byte.
    expectWrap("a\xFF" "b", 50, "a\xFF" "b");

    if (failures != 0) {
        std::printf("%d wrap case(s) failed\n", failures);
        return 1;
    }
    return 0;
}
