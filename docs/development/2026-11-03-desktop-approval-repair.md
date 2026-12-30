# Desktop approval repair - 2026-11-03

## Scope and boundaries

- Windows Desktop requests, not independent CLI replays. Existing macOS code,
  profiles, credentials, Wi-Fi/BLE selection and voice pipeline are unchanged.
- Never automatically approve a real request. Watch decisions remain authenticated
  and bound to the current controller lease, host, provider, task and request.
- Do not confuse mocked SDK acceptance, IPC delivery, tool execution and physical
  Watch acceptance. They are separate verification levels.

## Implemented paths

| Path | Implementation | Acceptance boundary |
| --- | --- | --- |
| Snapshot | Overlay the current approval during voice suspension without expensive catalog refresh | Covered by cache/voice regression tests |
| Watch popup | Idle input guard; display on safe screens, defer while recording/reviewing; re-check the exact context before a button acts | Native fixtures pass; full firmware gate and physical acceptance required |
| Codex Desktop | Existing local owner/follower IPC, version-pinned stream, exact owner/request checks and new snapshot before/after a decision | Read-only live subscription verified; no real approval sent during diagnostics |
| Codex recovery | New transport on bounded reconnect; cancel stale broker requests; never buffer/replay a decision | Mocked disconnect/recovery tests |
| DSH Desktop | Additive Companion 0.1.5 endpoints; published pending-value SDK, retained exact SessionBinding generation, explicit one-shot allow/deny | Isolated plugin 114 tests pass; live installation/Watch acceptance pending |
| Claude Desktop | Current signed renderer boundary has no verified authorized external approval connection | Unsupported, not disguised as CLI Hook coverage |

### Exact review context

Codex operation is JSON-encoded so line breaks and repeated spaces in a command
are not changed by the existing Watch free-text sanitizer. DSH shows an intent
title (for example "执行命令 · <conversation>") and a detail made of the operation
itself (command, path or URL) followed by every other tool argument as compact
JSON; only the agent's own `description` label is left out, and when two keys
could each be the operation (`command` and `script`) both are shown by name. All
opaque IDs and sequence data stay bound to the hash of the full original
observation. Both routes fail closed when the complete operation and its
arguments exceed the existing 512-byte Watch detail capacity: such an approval
is not offered on the Watch and can only be answered on the computer. A future
larger/paged review UI must be a separate change; this repair does not silently
shorten commands or extend shared/macOS schema.

Live inspection of the current Codex task found a 7,541,688-byte snapshot, not a
small request list. The observer now caches only `requests` when the transcript
exceeds 1 MiB, applying only request patches while still checking all stream
revisions/owners. This keeps command approvals available without retaining the
whole chat. File approvals requiring missing correlated history are unavailable
in that reduced mode. The transport frame ceiling remains 8 MiB, never unbounded.

Codex success requires a native IPC success from the exact owner AND removal of
the exact request from a newly sampled owner state. A delivery-only or uncertain
write is never retried. DSH success confirms the exact SDK pending value accepted
the response; it does not assert that its privileged tool completed successfully.

### DSH release

- Installed version remains 0.1.4 until separately deployed with the app fully quit.
- Candidate 0.1.5: isolated `integrations/dsh-companion/release/0.1.5-20261103-141200/`.
- SHA-256: `f46c5e0ebf10c81bbbb8349a78a78374aa68698ff86c6bb238281bfda472d315`.
- Protocol 2 focus/draft/clear/submit contract is unchanged.
- Public session declarations are pinned to SDK 0.2.1-rc.3. The shipped approval
  `.d.ts` is absent; tests use the exact shipped pending-value implementation.
- Upgrade requires a full Desktop profile backup and the bundled official plugin
  manager. Do not build/install the legacy linked 0.1.0 sibling package.

## Physical acceptance (not replaced by computer-use)

1. Trigger a real, harmless approval request in an existing Desktop task whose
   permissions require approval. A full-access task may generate no request.
2. On Watch Home/Tasks/Settings, verify provider and complete operation, then press
   Approve once. Verify the matching Desktop request ends; unrelated tasks stay unchanged.
3. Repeat with Reject. Session-wide permission must appear only if advertised by
   the native request; DSH offers no broad grant or unverified interrupt.
4. During Watch voice recording/review, create a pending request. Verify no popup
   interrupts capture/review; the still-current request appears on returning Home.
5. Resolve/replace the request on Desktop before pressing Watch: old context must
   not authorize the replacement. Repeat after controller/connection renewal.
6. Disconnect/reconnect the Desktop/Bridge. Pending identity is cleared and the
   observer recovers; no approval decision is resent automatically.
7. Regression: Codex and DSH task selection, voice focus, UTF-8 paste, Reset/Send;
   transcript stays hidden until Finish. Recheck Wi-Fi/BLE independently.

## Rollback / release gates

- Source/config baseline: `%LOCALAPPDATA%/VibeCoding/backups/desktop-approval-20261103-134719`.
- Retain the prior reviewed firmware manifest and Nov 2 full 16-MiB Watch backup.
- Required: final full-review exit 0, current firmware hash, app reserve/memory
  bounds, known Watch MAC and fresh verified full backup before app-only flash.
- Never write NVS, bootloader, partition table or an unreviewed image.
- Reboot/connection smoke is not approval or full end-to-end acceptance.

## Release status

Full firmware review finished with exit 0: 775 tests, 18 fixture groups, 721,280
bytes app reserve, 7 managed components / 1,364 integrity-checked files. Firmware
`e797803f65ae3a886e9f3cf574562c3a011d218e9dbd0e4df1a31cf5c7b4dea3`
was app-only flashed to COM11 with live MAC and full-backup verification, exit 0.
The subsequent 65-second passive observation read 1,525 bytes, with zero fatal or
reset markers. Startup checkpoints were not captured; this is stability evidence,
not a full boot/approval HIL pass.

Additional native numeric-ID, uncertain-receipt, large-conversation and context-
change fixes were regression-tested separately after that firmware review; no
firmware source or image changed. Latest combined Bridge subset: 108 tests, exit 0.
Live native read-only snapshot subscription succeeded, and Watch reauthentication/
snapshot publication recovered after Bridge restart. No real approval was sent.
DSH Companion installation and physical approve/reject acceptance remain pending;
Claude Desktop external approval integration remains unavailable.
