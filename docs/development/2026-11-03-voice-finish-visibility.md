# Voice transcript visibility after Finish

## Scope

The Watch recording screen hid its transcript only by starting with empty text.
Streaming ASR later filled that label while capture was still active, covering
the waveform. The transcript label now starts hidden and is populated only
after an explicit Finish. Retry hides and clears the previous transcript.

No capture, upload, streaming ASR, refinement, Task binding, desktop delivery,
transport preference, Mac adapter or pairing/configuration logic changed.

## Evidence

- The new recording-visibility assertion first failed against the previous
  always-visible behavior (native fixture compiler exit code 1).
- With the visibility policy fixed, all 18 native fixtures passed, exit code 0.
- Full firmware review passed: 674 automated tests, 18 native fixtures,
  stable/BLE builds, 7 managed components / 1,364 files, exit code 0.
- Application partition reserve: 722,208 bytes.
- Reviewed app SHA-256:
  `252420b9fab8fab3dc00cb3bcc5335b373de57cc36f67d5f830350220836dc5a`.
- Guarded dry-run and app-only COM11 flash passed, exit code 0. The gate checked
  the same-device 16 MiB backup, live MAC and write hash before resetting.
- Source baseline and previous accepted firmware manifest are backed up under
  `%LOCALAPPDATA%/VibeCoding/backups/voice-finish-display-20261103-124458`.
- Passive serial observation ran for 65 seconds without another reset:
  7,844 bytes, no fatal matches or boot markers, exit code 0. Startup
  checkpoints were not captured; complete boot HIL acceptance remains unproven.
- Bridge remained running, GATT ready, Watch authentication succeeded and a
  fresh snapshot was published after flashing. Eleven checked runtime/config
  and untouched routing-source hashes remained identical. No Bridge or DSH
  restart was performed.

## Physical acceptance

Pending user verification: speak continuously while watching the waveform;
no recognized text should appear before Finish. After Finish, text should
appear and retain the existing correct-app/Task desktop delivery behavior.
Retry/new recording must not retain text over the waveform. Repeat for Codex,
Claude and DSH. Offline fixtures and a verified flash do not prove this UI
acceptance or complete boot HIL acceptance.
