# Selected Task voice recovery

## Confirmed failures

- A retained Start request addressed `provider=window`, `sessionId=codex`, and
  `conversationId=codex`. The last field should have named the selected Task.
- `prepareVoiceTarget()` froze the delivery alias as the Task identity on its
  next invocation. Snapshot reconciliation used the same wrong field.
- A failed Start-time desktop preparation permanently refused later Input
  attempts before the existing exact-task verification could run.

The first observed recording completed ASR and refinement; delivery failed with
`window_focus_changed / conversation_not_focused`. Another recording sent Start
but zero audio chunks, then expired after about 16.7 seconds. The latter's
capture/transport cause is not established by these logs; it is not proof of
slow ASR and must be checked separately in physical acceptance.

## Minimal production changes

- Window Task identity comes from `conversation_id`; native-provider Task
  identity comes from `session_id`. The window delivery alias is unchanged.
- The production identity helper is used by both Voice re-entry and snapshot
  reconciliation. Missing window conversation identity is not manufactured
  from a provider alias.
- Each Input attempt may recover a failed Start-time preparation by verifying
  the same frozen Task again. Failed verification still prevents all paste.
- Canonical host/provider/Task/lease identity checks and pre-paste focus checks
  remain in place. Retries do not redirect recorded speech or duplicate paste.

No DSH package, model profile, pairing configuration, NVS schema, Mac desktop
adapter, microphone encoder, UI layout or transport preference was changed.

## Test evidence

- New recovery tests first failed for all three providers because the exact
  Task verifier was never reached. They passed after the submit-order fix.
- The native identity test first failed at `taskIdentity == conversation`, then
  passed after choosing the correct production identity field.
- Focused Bridge regression: 117 passed, final exit code 0.
- Additional single-Router Codex -> Claude -> Codex regression passed; a healthy
  snapshot showing only a different Task cannot redirect frozen speech.
- Native host fixtures: 18 passed, final exit code 0.
- These tests use in-memory ASR and controlled desktop adapters, not a physical
  Watch or live Windows composer. They are not end-to-end voice acceptance.

## Backup and deployment boundary

Source/config/log backup:
`%LOCALAPPDATA%/VibeCoding/backups/voice-task-recovery-20261103-121039`.

The same-device 16 MiB rollback backup from
`<local backup dir>/<timestamp>/flash-backup-manifest.json` was rechecked
for freshness, SHA-256, size and MAC. The guarded flash command must revalidate
it and the live device again. Only the app partition may be written.

Full firmware review passed: 673 automated tests, 18 native fixtures, exit code
0; reserve 722,320 bytes. The additional single-Router round-trip test was
verified separately after the full test runner started. The deployed app SHA is
`3958a77c9a9e8d7c6cf07567da509cba4bae6cc215f928114a906f3555c4ead5`.

Guarded app-only flash verified the same device and write hash and reset, exit
code 0. Bridge restart exited 0; the replacement Bridge observed authenticated
Watch traffic and published a fresh snapshot. Runtime, voice, devices, Companion
and TLS configuration hashes remained unchanged. No DSH restart was performed.

Passive post-flash observation ran for 65 seconds with DTR/RTS deasserted and no
extra reset (exit code 0, 9,547 bytes). No fatal diagnostic matched. Startup
checkpoints were not captured, so this is not complete boot acceptance.

Physical Watch voice acceptance is pending. Test the actual path: choose Task -> Voice -> Finish -> correct
composer; retry after a focus failure; Codex -> Claude -> Codex; unselected Voice
keeps the currently active conversation; transport loss must not leave an
indefinite wait or redirect any speech.
