/*
 * SPDX-License-Identifier: MIT
 */
#pragma once

#include "watch_bridge_state.h"

#include <cstddef>
#include <cstring>
#include <string>

namespace vibecoding {

inline constexpr std::size_t kNoVoiceTarget = static_cast<std::size_t>(-1);

struct ExactVoiceTargetMatch {
    bool provider_present = false;
    std::size_t provider_index = kNoVoiceTarget;
};

enum class VoiceTargetRoute : uint8_t { None, ProviderSession, Window };

inline const std::string& voiceTargetTaskIdentity(bool activeWindow,
                                                 const std::string& deliverySession,
                                                 const std::string& conversation)
{
    // A window alias identifies the composer route, never a selected Task.
    // An absent conversation stays absent; do not manufacture one from alias.
    return activeWindow ? conversation : deliverySession;
}

inline constexpr VoiceTargetRoute selectVoiceTargetRoute(ProviderId provider,
                                                          bool providerTargetSupported,
                                                          bool exactTaskAvailable,
                                                          bool leaseAvailable,
                                                          bool windowTargetSupported,
                                                          bool windowHostAvailable)
{
    if (provider != ProviderId::Codex && provider != ProviderId::Claude &&
        provider != ProviderId::Dsh) return VoiceTargetRoute::None;
    if (providerTargetSupported && exactTaskAvailable && leaseAvailable) {
        return VoiceTargetRoute::ProviderSession;
    }
    // Windows cannot publish the macOS active-window watcher fields, but every
    // task already carries the authenticated host it belongs to. A selected or
    // default provider task is therefore sufficient to address window input;
    // requiring activeWindow.hostId made both Codex and Claude targetless even
    // immediately after the wearer selected a task.
    if (provider != ProviderId::Dsh && leaseAvailable && windowTargetSupported &&
        (exactTaskAvailable || windowHostAvailable)) return VoiceTargetRoute::Window;
    return VoiceTargetRoute::None;
}

inline std::size_t selectVoiceTargetIndex(const TaskRow* tasks, std::size_t count,
                                          ProviderId currentProvider,
                                          const char* selectedHost,
                                          const char* selectedSession)
{
    if (!tasks || count == 0) return kNoVoiceTarget;
    if (selectedHost && selectedSession && selectedHost[0] != '\0' && selectedSession[0] != '\0') {
        for (std::size_t index = 0; index < count; ++index) {
            if (tasks[index].provider == currentProvider &&
                std::strcmp(tasks[index].host_id.data(), selectedHost) == 0 &&
                std::strcmp(tasks[index].session_id.data(), selectedSession) == 0) return index;
        }
        // An explicit target belongs to the provider that was selected when the
        // wearer chose it. Never reinterpret a stale target as another provider.
        return kNoVoiceTarget;
    }

    // Two passes. Active work wins, because speaking to a task that is running
    // or waiting on the user is the common case. But a finished session is a
    // perfectly ordinary thing to talk to - it is how a conversation continues -
    // and requiring an active one left users with nothing selectable when every
    // session had completed.
    //
    // Within a pass the first match wins rather than the only one. The Bridge
    // sorts tasks by last activity, most recent first, so the first match is the
    // conversation the wearer is currently in - well defined, not arbitrary.
    // Refusing on ambiguity instead meant that having two sessions open for a
    // provider - the ordinary case - selected nothing at all, and every dictation
    // had to start by opening the list and picking the session that was already
    // in front of the wearer on the desktop.
    for (int pass = 0; pass < 2; ++pass) {
        const bool activeOnly = pass == 0;
        for (std::size_t index = 0; index < count; ++index) {
            const TaskRow& task = tasks[index];
            if (task.host_id[0] == '\0' || task.session_id[0] == '\0') continue;
            if (activeOnly && task.status != TaskStatus::Running &&
                task.status != TaskStatus::Attention) continue;
            if (task.provider == currentProvider) return index;
        }
    }
    return kNoVoiceTarget;
}

inline ExactVoiceTargetMatch findExactVoiceTarget(const TaskRow* tasks, std::size_t count,
                                                  ProviderId provider, const char* host,
                                                  const char* session)
{
    ExactVoiceTargetMatch result;
    if (!tasks || !host || !session || host[0] == '\0' || session[0] == '\0') return result;
    std::size_t providerIndex = 0;
    for (std::size_t index = 0; index < count; ++index) {
        const TaskRow& task = tasks[index];
        if (task.provider != provider) continue;
        result.provider_present = true;
        if (std::strcmp(task.host_id.data(), host) == 0 &&
            std::strcmp(task.session_id.data(), session) == 0) {
            result.provider_index = providerIndex;
            return result;
        }
        ++providerIndex;
    }
    return result;
}

}  // namespace vibecoding
