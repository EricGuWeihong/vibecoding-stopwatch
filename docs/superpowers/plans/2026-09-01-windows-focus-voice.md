# Windows Voice and Desktop Focus Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Configure Bailian Voice and enable exact Codex/Claude conversation focus from the Watch on Windows.

**Architecture:** Preserve the existing provider-neutral command router and deep-link adapters. Add only a platform-aware native URI opener and Windows adapter wiring, then configure Voice through the existing user-scoped CLI.

**Tech Stack:** Node.js 24, TypeScript, Node test runner, Windows URI protocol handlers, existing VibeCoding Bridge configuration.

## Global Constraints

- Do not modify macOS behavior or the Wi-Fi transport.
- Do not write or print the DashScope API key.
- Keep Codex and Claude profiles independent.
- Use shell-free child-process execution.

---

### Task 1: Configure Voice

**Files:**
- Runtime output: `%LOCALAPPDATA%\VibeCoding\voice.json`

**Interfaces:**
- Consumes: user-level `DASHSCOPE_API_KEY`, workspace id `<workspace-id>`.
- Produces: valid version-2 Voice configuration.

- [ ] Confirm the user-level environment variable exists without printing it.
- [ ] Run `npm.cmd run bridge:voice-config -- --workspace-id <workspace-id> --api-key-env DASHSCOPE_API_KEY` with the variable injected into that process.
- [ ] Validate the generated configuration without displaying credentials.

### Task 2: Add Windows Deep-Link Tests

**Files:**
- Modify: `bridge/test/codex-deep-link-focus.test.ts`

**Interfaces:**
- Consumes: `createPlatformDeepLinkOpener()` and `defaultDesktopFocusAdapters()`.
- Produces: regression coverage for native Windows URI handling.

- [ ] Add a test expecting Windows to launch `rundll32.exe url.dll,FileProtocolHandler` with the exact validated URI.
- [ ] Add a test expecting Windows defaults to expose both Codex and Claude adapters.
- [ ] Run the focused test and confirm it fails for missing Windows support.

### Task 3: Implement Windows Deep-Link Focus

**Files:**
- Modify: `bridge/src/desktop/codex-deep-link-focus.ts`
- Modify: `bridge/src/desktop/claude-deep-link-focus.ts`

**Interfaces:**
- Produces: `createPlatformDeepLinkOpener(platform, spawnProcess)` and Windows-capable default adapters.

- [ ] Implement shell-free Windows URI opening with `rundll32.exe url.dll,FileProtocolHandler`.
- [ ] Preserve `/usr/bin/open` on macOS and fail closed elsewhere.
- [ ] Inject a Windows-safe unsupported fallback into the Claude adapter.
- [ ] Run focused desktop-focus tests and confirm they pass.

### Task 4: Runtime and Hardware Verification

**Files:**
- No additional source files.

**Interfaces:**
- Consumes: configured Voice profile and Windows focus adapters.
- Produces: live Bridge evidence from the paired Watch.

- [ ] Stop the current Bridge and retain its final exit result.
- [ ] Run the related Bridge test set and `git diff --check`.
- [ ] Restart Bridge with the user-level API key injected.
- [ ] Confirm Voice is enabled, BLE snapshots continue, and a Watch tap opens the selected desktop conversation.
