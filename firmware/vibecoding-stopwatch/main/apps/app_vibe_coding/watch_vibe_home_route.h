/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include <cstdint>

namespace vibecoding {

enum class HomeShoulder : std::uint8_t {
    Left,
    Right,
};

enum class HomeDestination : std::uint8_t {
    Tasks,
    Recording,
};

// The labels on the Home screen are a navigation contract. In particular,
// Voice must remain reachable even when no Bridge task is currently eligible;
// the Recording screen owns the explicit "select a task" unavailable state.
constexpr HomeDestination homeDestination(HomeShoulder shoulder)
{
    return shoulder == HomeShoulder::Left ? HomeDestination::Tasks
                                          : HomeDestination::Recording;
}

}  // namespace vibecoding
