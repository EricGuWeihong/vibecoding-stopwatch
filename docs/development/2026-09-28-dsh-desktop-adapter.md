# Historical third-party adapter (superseded)

The third-party DSH Desktop target described below is retired. Do not apply its
installation steps or cold-start reload workaround to official DeepSeek Harness.
See [the official replacement](2026-09-30-official-deepseek-harness-adapter.md).

## DSH Desktop Adapter Development Plan

Date: 2026-09-28

## Goal

Add DeepSeek Harness Desktop as a third desktop application while preserving the existing Codex, Claude Desktop, macOS, Wi-Fi, BLE, profile, and firmware behavior.

The integration must select the exact DSH session shown on the Watch before it focuses the application or mutates the composer. A command that cannot prove this binding fails closed.

## Architecture

1. **Read-only session discovery**
   - Read `%USERPROFILE%\.dsh\storages\session_projcache\sessions\*.json`.
   - Use the filename UUID as the stable session ID.
   - Project only title, working directory, last prompt time, and whether `openStep` is active.
   - Do not project or return transcript/message content.
   - Report DSH unavailable when DSH Desktop is not running or the cache is absent.

2. **DSH Companion plugin**
   - Runs inside the supported DSH plugin/profile environment.
   - Selects and verifies the visible session by exact session ID.
   - Owns renderer-local composer focus, draft, clear, and submit operations.
   - Connects to the Host through a separate authenticated loopback WebSocket relay.
   - Never reuses or bypasses DSH Desktop's private renderer credential.

3. **Bridge Companion client**
   - Sends a versioned request containing `commandId`, operation, and exact session ID.
   - Gives every command a short absolute expiry so delayed work cannot mutate the UI later.
   - Uses UTF-8 JSON with bounded payloads.
   - Accepts success only when the response echoes the command and confirms the actual active session ID.
   - Treats target changes, malformed responses, timeouts, and unavailable UI APIs as delivery failure.

4. **Watch/provider expansion**
   - Deferred until desktop end-to-end validation passes.
   - Then update ProviderId, snapshot parsing, Watch UI, command routing, renderer, and firmware together.
   - Do not add a new computer profile; DSH is an app provider on the already paired computer.

## Delivery gates

### Gate 0 - Git checkpoint

- [x] Existing Windows BLE/voice/focus work committed as `9f0a092`.
- [x] Checkpoint pushed to `origin/codex/windows-usb-main-refactor`.
- [x] DSH work isolated on `codex/dsh-desktop-adapter`.

### Gate 1 - Offline desktop adapter

- [x] Strict DSH projection-cache parser.
- [x] Process/cache availability checks.
- [x] Bounded Companion client protocol.
- [x] Exact target-confirmation checks.
- [x] Companion plugin builds against the installed DSH 0.1.7-rc.2 API packages.
- [x] Exact session-selection and composer APIs identified and wired.
- [x] Add an authenticated Host-to-Renderer relay compatible with external DSH plugins.
- [x] Build the Client artifact in DSH's module-loader format.

Exit condition: all DSH adapter tests pass without changing the running DSH profile or firmware.

### Gate 2 - Local DSH Desktop test

- [x] Back up the active DSH profile patch/configuration and verify both archive listings and SHA-256 manifest.
- [x] Install the Companion only after DSH has no active task.
- [x] Restart DSH Desktop once.
- [x] Verify exact session focus for at least two distinct sessions.
- [x] Verify UTF-8 draft and clear.
- [ ] Verify explicit submit from the Watch after firmware integration.
- [x] Change the active window/session during delivery and verify fail-closed behavior.
- [ ] Verify no fallback opens Search or writes to another session.

Exit condition: repeated local tests return the exact requested and actual session ID, with no cross-session text delivery.

### Gate 3 - Bridge integration

- [x] Add DSH runtime configuration and health reporting.
- [x] Merge DSH discovery into the Bridge snapshot only when the Companion is healthy.
- [x] Route focus and input through the exact DSH session binding.
- [x] Preserve current Codex and Claude behavior in the full Bridge regression suite.

Exit condition: Bridge integration tests pass and an unavailable DSH Desktop shows unavailable rather than historical tasks.

### Gate 4 - Watch/provider integration

- [x] Expand the provider protocol and firmware data structures together.
- [x] Recheck flash, static RAM, and BLE snapshot/build reserve.
- [x] Build and review firmware before flashing.
- [ ] Validate on the physical Watch; desktop automation is not a substitute.

Exit condition: physical-Watch task switching and voice delivery pass for Codex, Claude, and DSH without regressions.

## Current validation note

- Reviewed firmware manifest: `firmware/vibecoding-stopwatch/build/reviewed/firmware-manifest.json`.
- Reviewed firmware SHA-256: `a9bd4dca6b4410eaf4ce95e5ff32f5346963f6f628968720c108939b8e2e5bbb`.
- Bridge regression: 569 tests, 567 passed, 2 skipped, 0 failed.
- DSH Companion: 30 tests passed; exact live focus, UTF-8 draft, and clear confirmed.
- DSH Desktop 2.0.15 can start its Host plugin after the first Renderer boot. The Companion now performs one boot-ID-scoped automatic page reload when its client module did not activate; the cold-start test reached `ready` without manual refresh and clears the reload marker after activation.
- Physical Watch validation is blocked until the USB serial device is connected; only Bluetooth COM8/COM9 were visible at the last check.

## Rollback

- Disable/remove only the DSH Companion profile entry.
- Remove DSH runtime configuration from the Bridge.
- Keep the existing Codex/Claude provider paths unchanged.
- Do not modify paired-computer profiles or NVS data for a desktop-only rollback.
