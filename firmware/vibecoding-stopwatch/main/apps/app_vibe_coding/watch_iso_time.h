/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

/**
 * Days from 1970-01-01 to the given proleptic Gregorian date.
 * Algorithm: Howard Hinnant, days_from_civil ("chrono-Compatible Low-Level Date
 * Algorithms", http://howardhinnant.github.io/date_algorithms.html), public domain.
 */
inline int64_t daysFromCivil(int year, int month, int day)
{
    year -= month <= 2 ? 1 : 0;
    const int64_t era = (year >= 0 ? year : year - 399) / 400;
    const int64_t yearOfEra = year - era * 400;
    const int64_t dayOfYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1;
    const int64_t dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear;
    return era * 146097 + dayOfEra - 719468;
}

/**
 * Parses the Bridge's timestamps, "YYYY-MM-DDTHH:MM:SS[.fff](Z|+HH:MM|-HH:MM)",
 * into Unix seconds. Anything else is refused rather than guessed at: the
 * result only feeds an optional "5m" age, and no age beats a wrong one.
 */
inline bool parseIsoSeconds(const char* text, int64_t& out)
{
    if (!text) return false;
    const char* cursor = text;
    const auto number = [&cursor](int digits, int& value) {
        value = 0;
        for (int i = 0; i < digits; ++i) {
            if (*cursor < '0' || *cursor > '9') return false;
            value = value * 10 + (*cursor - '0');
            ++cursor;
        }
        return true;
    };
    const auto expect = [&cursor](char c) {
        if (*cursor != c) return false;
        ++cursor;
        return true;
    };
    int year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0;
    if (!number(4, year) || !expect('-') || !number(2, month) || !expect('-') || !number(2, day) ||
        !(expect('T') || expect('t') || expect(' ')) || !number(2, hour) || !expect(':') ||
        !number(2, minute) || !expect(':') || !number(2, second)) {
        return false;
    }
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return false;
    if (*cursor == '.') {
        ++cursor;
        if (*cursor < '0' || *cursor > '9') return false;
        while (*cursor >= '0' && *cursor <= '9') ++cursor;
    }
    int offset = 0;
    if (*cursor == 'Z' || *cursor == 'z') {
        ++cursor;
    } else if (*cursor == '+' || *cursor == '-') {
        const int sign = *cursor == '-' ? -1 : 1;
        ++cursor;
        int offsetHours = 0, offsetMinutes = 0;
        if (!number(2, offsetHours) || !expect(':') || !number(2, offsetMinutes) || offsetHours > 23 ||
            offsetMinutes > 59) {
            return false;
        }
        offset = sign * (offsetHours * 3600 + offsetMinutes * 60);
    } else {
        return false;
    }
    if (*cursor != '\0') return false;
    out = daysFromCivil(year, month, day) * 86400 + hour * 3600 + minute * 60 + second - offset;
    return true;
}

}  // namespace vibecoding
