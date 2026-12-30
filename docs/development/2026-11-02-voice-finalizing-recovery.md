# Voice Finalizing recovery fix

## Observed failure

The Bridge repeatedly acknowledged `voice.start` with 37 chunks and 22,802
bytes. No `voice.finish` arrived. The wearer eventually cancelled the stalled
session. An offline reproduction stayed recording for five simulated minutes
because each resume renewed the idle deadline without receiving new audio.

## Minimal changes

- Bridge deadlines now track accepted audio only. Repeated Start and duplicate
  chunk ACKs do not keep a stalled upload alive; the existing first-chunk and
  streaming budgets remain unchanged. Continuous rolling audio has no new
  duration limit.
- A lost chunk ACK now replays exactly the acknowledged byte delta. Reading an
  entire 8 KiB buffer could include newer Opus packets and never match the ACK.
- The Watch allows at most three consecutive failures without progress, with
  a 500 ms reconnect backoff and a 30-second upload no-progress budget.
- Finish and status failures retry Finish/status, not Start. The finalized
  digest, session identity, confirmed cursor and remote spool are retained.
- An explicit user Retry renews retry budgets. Automatic retries do not extend
  the existing cloud-processing watchdog. Cancellation takes priority.
- The encoder's normal Finishing transition is not a failed packet read.
- Permanent cursor/prefix mismatches are surfaced rather than endlessly retried.

No Provider navigation, DSH plugin, model credentials, ASR settings, pairing,
NVS schema, transport preference or UI layout changes are included.

## Verification and deployment boundary

- Bridge focused regression: 73 passed, exit code 0; Codex/Claude/DSH covered.
- Native host fixtures: 18 passed, exit code 0, including exact Opus replay.
- First BLE-capable firmware build: exit code 0.
- Full firmware safety review: 670 automated tests and 18 host fixtures passed,
  exit code 0; app reserve 722,304 bytes. Managed-component verification covered
  7 components and 1,364 files. Stable and BLE builds both succeeded.
- Reviewed/deployed app SHA-256:
  `8bda9d7ddd0eed0cf369d5cd71a242314eee2ed8e952c9b000f45da84b7d02ec`.
- Fresh full Flash backup: 16,777,216 bytes, same-device MAC verified, exit code 0.
  Manifest: `<local backup dir>/<timestamp>/flash-backup-manifest.json` (kept on the
  development machine, never committed). Backup SHA-256 recorded in that manifest.
  The initial single-16-MiB transfer failed with a corrupt USB packet; the
  successful job used 1-MiB chunks at 230400 baud, with bounded chunk retries.
- Guarded app-only flash: target `02:00:00:00:00:01`, offset `0x20000`, hash
  verified and reset, exit code 0. Bootloader, partition table and NVS were not
  written. The Bridge was restarted successfully and received a Watch exchange
  with HTTP 200 after flashing. Runtime/voice/devices/Companion configuration
  hashes remained unchanged. DSH was not modified or restarted in this fix.
- Post-flash passive serial observation: 65 seconds, exit code 0, 1,361 bytes
  captured, no matching panic/watchdog/abort/reboot diagnostics. DTR/RTS were
  deasserted before opening and no extra reset was performed. No startup
  checkpoints were captured, so this is not complete boot acceptance.
- Offline passes and flash verification are not physical voice acceptance.
  End-to-end Watch retesting remains pending; do not promote this experimental
  image on the strength of build, startup or HTTP exchange evidence alone.
- Physical checks: short and longer Codex dictation; Finish reaches review and
  the intended composer; interrupt/recover transport during recording; repeat
  with each Provider; ensure stalled sessions terminate with retained recording
  rather than remaining indefinitely in Finalizing.

Source and configuration backup:
`%LOCALAPPDATA%/VibeCoding/backups/voice-finalizing-20261102-215619`.
Restore only the affected source files if needed; never overwrite newer profiles
or conversation data with an entire directory backup.
