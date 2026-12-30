# DSH Companion runtime compatibility recovery

## Confirmed cause

On 2026-11-02, the installed official Desktop plugin manager reported that
Companion 0.1.3 remained installed but was denied at startup: its exact
`engines.dsh` requirement was 0.2.1-rc.2, while Desktop was 0.2.1-rc.3.
Bridge therefore received `ECONNREFUSED 127.0.0.1:27971`. An absent Companion
entry in the user override files alone is not proof of lost activation:
official plugin bundles supply their own insertion patches.

## Scoped recovery

- Obtain explicit repair authorization and ensure Desktop is fully quit.
- Back up the private Desktop profile and Bridge configuration, including
  installed packages, activation metadata and the legacy linked source.
- Build only in an isolated development checkout; never build inside the directory linked into the live Desktop profile.
- Release Companion 0.1.4 for the exact 0.2.1-rc.3 runtime and the five matching
  public client/controller APIs. Validate their installed versions in tests.
- Use the official bundled `dsh.cmd plugin --profile desktop add <archive>`.
- Do not grant `allow-version --accept-risk` or broaden the supported range.
- Verify model overrides, credentials, paired devices and Bridge configuration
  against backups. Do not change Watch firmware or the Wi-Fi/BLE choice.
- Require authenticated health, a fresh renderer snapshot and live sessions;
  offline tests or package installation alone are not Watch acceptance.

The repair does not change Companion protocol 2, task binding, drafting,
clearing, submitting, or Codex/Claude implementations. Future Desktop upgrades
remain fail-closed until their exact runtime APIs have been validated.

## Verification results

- Typecheck, build, 67 tests across 11 files, pack and official offline install
  completed with exit code 0.
- Installed dependency changed only from Companion 0.1.3 to 0.1.4; other
  declared dependencies were unchanged. No exact-version exemption was granted.
- After reopening Desktop, authenticated health and three subsequent samples
  were ready/fresh with 32 live sessions. The running Bridge recovered to ready
  without a restart. One combined direct discovery check took 42 ms; this is
  not an end-to-end Watch latency measurement.
- After reopening, both Desktop override files and runtime/devices/voice/BLE/
  Companion configuration and HTTP token remained byte-identical to backups.
- Private backup: `%LOCALAPPDATA%/VibeCoding/backups/dsh-companion-recovery-20261102-2045`.
- Physical Watch task list, navigation and voice delivery remain user acceptance
  checks; no Watch acceptance is inferred from these computer-side results.
