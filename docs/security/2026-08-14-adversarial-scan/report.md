# Security Review: M5 StopWatch VibeCoding

> 已被取代：BLE 已并入标准固件，独立的实验固件与 HIL 审查/刷写工具已删除。现行流程见 [固件开发与真机刷新安全门](../../development/firmware-safety-gates.md)。

## Scope

Single-pass adversarial review of the VibeCoding Watch app, desktop Bridge, native BLE helpers, voice boundary and simulator state projection.

- Scan mode: scoped_path
- Target kind: directory_snapshot
- Target ID: vibecoding-stopwatch-2026-08-14
- Snapshot digest: codex-security-snapshot/v1:sha256:881f7e020123312ae02e5d6f7585841ae2f50d206ada9ea4b88c311c92d4dd06
- Inventory strategy: scoped_path
- Included paths: bridge/src/, bridge/native/macos/, bridge/native/windows/, firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/, firmware/vibecoding-stopwatch/main/hal/hal_audio.cpp, firmware/vibecoding-stopwatch/main/hal/hal.h, simulator/src/
- Excluded paths: firmware/vibecoding-stopwatch/main/hal/utils/config_ap/, firmware/vibecoding-stopwatch/main/hal/hal_badge.cpp
- Runtime or test status: 214 automated tests, 11 firmware Host fixtures, stable and BLE HIL Xtensa builds passed; physical Watch and managed Windows device HIL intentionally not run.

Limitations and exclusions:
- The StopWatch remained powered off and USB was not accessed by instruction.
- Windows MSIX build, enterprise Bluetooth policy and runtime ACL enforcement require a managed Windows 11 host.
- RF denial of service, physical power and battery measurements require hardware instrumentation.
- Excluded firmware/vibecoding-stopwatch/main/hal/utils/config_ap/\*\* and hal_badge.cpp: Unmodified upstream Badge editor is outside the VibeCoding product scope and the user explicitly prohibited changes to original firmware apps.
- Excluded firmware/toolchains/\*\* and firmware/vibecoding-stopwatch/managed_components/\*\*: Vendored toolchains and upstream dependencies were integrity-checked against locked checksums, not re-audited as product source.

### Scan Summary

| Field | Value |
| --- | --- |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | complete |
| Validation mode | Static source validation plus automated fault injection and offline production builds. |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Protect provider approvals, reviewed voice prompts, paired Watch control and host secrets against malicious repositories/model output, nearby BLE peers, LAN peers, compromised cloud streams and other local principals.

### Assets

- Codex and Claude execution authority
- Watch controller lease and pairing keys
- TLS private key and Bailian/Claude credentials
- Voice recordings, transcripts and reviewed prompts
- Bridge availability and exactly-once command delivery

### Trust Boundaries

- Watch to Bridge over Wi-Fi HTTPS or BLE GATT
- Bridge to Codex App Server and Claude CLI/Hook
- Bridge to Bailian WebSocket and HTTPS services
- Bridge to current-user native BLE helper
- Persistent current-user configuration to runtime process

### Attacker Capabilities

- Influence repository prompts or provider-generated approval requests
- Join the same LAN or transmit nearby BLE traffic
- Return excessive but protocol-valid cloud events
- Act as another unprivileged local principal where operating-system ACLs permit

### Security Objectives

- Never approve a hidden or broader operation than the user saw
- Only the current controller may mutate an exact managed session
- Bound all externally controlled memory, time and subprocess output
- Keep credentials private and reject replaceable sensitive files
- Never silently replay ambiguous provider submissions

### Assumptions

- The operating system, logged-in user account and official provider binaries are trusted administrative boundaries.
- The configured Bailian endpoint is authenticated by TLS but may fail or emit hostile valid data.
- Physical possession and RF availability are tested separately in HIL.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Watch Wi-Fi/BLE transport authentication, encryption and replay control | not recorded | No issue found | HMAC envelopes, lease epochs, replay guards, BLE AES-GCM records, encrypted bonded GATT writes and single-connection checks were reviewed. |
| Codex and Claude approval, session grant and interrupt authorization | not recorded | No issue found | Approval decisions are bound to request, host, provider, session, lease and controller; absent Codex decisions no longer invent session approval and Claude session suggestions require exact visible scope. |
| Human-visible Watch approval confirmation | not recorded | No issue found | The Watch renders the exact bounded operation detail in a wrapped scrollable area before exposing approval actions. |
| Voice capture, Bailian WebSocket and transcript refinement | not recorded | No issue found | PCM sizes, event queue bytes/count, sentence IDs/count, aggregate transcript and absolute completion time are bounded; API keys are not logged. |
| Runtime TLS, paired Watch, Claude Hook and Bailian secret files | not recorded | No issue found | Sensitive reads reject symlinks, non-regular files, ownership/mode violations and open-time replacement; Windows ACL checks run on Windows. |
| Native BLE helper process boundary | not recorded | No issue found | The helper is absolute-path configured, SHA-256 pinned and revalidated before initial launch and supervised restart; process calls do not invoke a shell. |
| Parser, queue and subprocess resource bounds | not recorded | No issue found | Snapshot, command, voice, BLE fragment, helper control, provider stdout and cloud event paths have explicit size/count/deadline bounds. |
