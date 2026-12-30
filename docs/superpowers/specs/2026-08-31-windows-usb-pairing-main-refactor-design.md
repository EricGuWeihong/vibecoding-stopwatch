# Windows BLE HIL and USB Pairing Refactor on Current Main

> 已被取代：BLE 已并入标准固件，独立的实验固件与 HIL 审查/刷写工具已删除。现行流程见 [固件开发与真机刷新安全门](../../development/firmware-safety-gates.md)。

**Date:** 2026-08-31
**Baseline:** `origin/main` at `89bae2c`
**Scope:** Windows BLE runtime adaptation, safe Windows USB pairing, and a
controlled experimental BLE HIL run for the designated StopWatch

## Objective

Enable the Windows desktop to communicate with the StopWatch over BLE when the
corporate guest network isolates devices from one another. macOS remains on its existing
Wi-Fi path. USB is used only for pairing, read-only backup, and the explicitly
authorized experimental firmware HIL procedure; it is not a runtime transport.

The work must preserve the two existing Watch host Profiles, avoid copying the
old Windows implementation, and retain the current-main architecture and
configuration ownership rules.

## Facts and Constraints

- The stable firmware candidate is `stable-no-ble-runtime`. The BLE data plane
  required for isolated corporate networks is the separately gated
  `experimental-ble-hil` candidate.
- The current Watch runs `profiles_v4`. Each host is stored in an independent
  firmware-owned `prof_v4_N` NVS record; `pindex_v4` is committed only after the
  referenced profile record. The maximum is three Profiles.
- Desktop `devices.json`, `runtime.json`, and `ble-helper.json` are current-user
  files. A desktop writes pairing files only after the Watch acknowledges an
  authenticated `vibe-config` request.
- `experimental-ble-hil` is an application-image procedure: the reviewed
  flasher writes only `ota_0` at `0x20000`. It must not erase the Flash, NVS,
  Wi-Fi credentials, or any Watch Profile.
- Current main documents Windows Helper discovery for both paired and unpaired
  devices, but the actual helper enumerates only paired Windows devices and
  emits an early readiness event before GATT subscription. This is the Windows
  behavior to refactor against current interfaces, not code to copy from the
  reference worktree.
- BLE transport trust continues to derive from the existing USB Security2
  pairing auth key plus secure BLE records. Windows OS pairing is not the trust
  root and is not a prerequisite for discovery.

## Non-Goals

- No macOS source, macOS helper, macOS configuration path, macOS tests, or
  Wi-Fi runtime behavior changes.
- No modification of the main BLE/Wi-Fi lifecycle architecture, Provider
  integrations, Watch profile format, NVS schema, or Watch UI.
- No erase command, NVS write, Secure Boot/eFuse operation, or automatic
  restoration of a Flash backup.
- No migration, copying, or overwriting of macOS private configuration into the
  Windows current-user configuration directory.
- No promotion of the experimental firmware to stable based solely on this
  Windows run.

## Design

### 1. Backup gate before every device write

Before generating a live BLE HIL flash command, the workflow must:

1. Detect the unique USB port and re-identify the connected ESP32-S3 as the
   fixed Watch MAC `02:00:00:00:00:01`.
2. Capture the full 16 MB Flash range (`0x0` through `0x1000000`) with the
   repository's locked esptool environment. This is read-only and contains the
   current NVS, Wi-Fi, and all three possible host-profile slots.
3. Verify the backup file length and SHA-256, then store a private manifest
   containing only the MAC, byte count, hash, tool version, and timestamp.
   The binary and manifest live in a local backup directory (at the time
   `firmware/backups/`), are ignored by Git,
   and have current-user-only access. Backup contents and pairing secrets are
   never printed or committed.
4. Copy any present Windows current-user Bridge configuration files to the same
   private backup set, preserving access restrictions and never exporting
   contents to logs.

The flash workflow accepts only a fresh, hash-verified backup manifest for the
same MAC. Backup creation does not imply permission to restore. Any restore,
erase, NVS change, or recovery operation requires a new explicit authorization.

### 2. Windows BLE Helper behavior

The Windows Helper remains a current-user WinRT GATT client behind the existing
native-helper JSON protocol. It is reimplemented from the current main source
to:

- discover an advertising, connectable `VibeCoding-XXXXXX` peripheral by its
  expected name without requiring an OS Bluetooth bond;
- connect using the discovered Bluetooth address and type;
- validate the existing service and request/response characteristic contract;
- subscribe to Watch notifications before declaring itself ready; and
- negotiate and enforce the existing bounded PDU/frame size.

The Helper emits exactly one usable `ready` event only after discovery, GATT
validation, and notification subscription succeed. Discovery, connection,
subscription, write, disconnect, and malformed-control-line failures remain
bounded and use the existing non-secret diagnostic protocol.

### 3. Desktop runtime and configuration boundary

The Node native adapter remains the process supervisor, preserving strict JSON
events, bounded readiness/write timeouts, restart behavior, and encrypted BLE
record handling. Windows-focused tests repair its process-fixture and path
assumptions instead of weakening validation for all platforms.

The existing `ble-helper.json` version-2 contract (absolute executable path and
pinned SHA-256) remains the configuration authority. `bridge:doctor --json`
reports a valid Helper configuration separately from a Windows Bluetooth policy
or HIL availability failure. It must never report BLE ready merely because a
file exists.

At Bridge startup, BLE helper failure remains contained to BLE. The Wi-Fi
server and macOS behavior are not removed or reconfigured. On the experimental
Watch firmware, the existing Watch transport lifecycle decides when sustained
Wi-Fi failure caused by corporate client isolation switches to BLE; it does not
run Wi-Fi and BLE as permanent parallel transports.

### 4. Safe Windows USB pairing

Introduce a narrow platform-specific pairing-transport opener. Windows uses a
native `serialport` transport; macOS and Linux keep the existing
`NodeUsbPairingTransport` unchanged. The public pairing transport contract,
Security2, USB frame codec, and `bridge:pair` CLI remain stable.

The Windows transport uses 115200 baud, 8 data bits, one stop bit, no parity,
no software/hardware flow control, and explicitly sets `DTR=false` and
`RTS=false` immediately after opening. Open, control-line application, write,
drain, and matching-response stages all have bounded timeouts.

The CLI probes `proto-ver` before prompting for a username, one-time code, or
Wi-Fi password, and before creating TLS files. Only an authenticated
`vibe-config` acknowledgement may update Windows `devices.json` or
`runtime.json`. A new Windows Profile intentionally becomes active; the two
existing Profiles remain stored and selectable on the Watch.

### 5. Experimental HIL execution and acceptance

After the backup gate passes, the repository must generate a fresh reviewed
`experimental-ble-hil` manifest. The manifest is content-addressed, expires in
two hours, binds the expected Watch MAC, app offset, binary size, SHA-256,
automated tests, host fixtures, and firmware reserve.

The only permitted live write is the existing explicit BLE HIL flash command
with `--experimental-ble-hil`, exact `COM` port, expected MAC, and the complete
reviewed SHA. It writes only `0x20000`, verifies the data hash, performs its
single bounded reset, and releases USB. If any precondition or hash check fails,
the run stops before a write.

Post-flash HIL is not a stability promotion. It must prove, on this Windows
machine, the retained Watch Profiles, BLE advertisement/discovery/GATT
subscription, authenticated snapshot and command exchange, corporate-network
isolation fallback, Voice path, no approval replay, bounded disconnect/reconnect
behavior, and no reset over the required observation interval. An incomplete
HIL result remains experimental and is reported as such.

### 6. Profile-preservation regression coverage

Add a firmware host-fixture regression that seeds two `profiles_v4` records,
adds a third Windows host record, and asserts the first two are byte-identical,
the count becomes three, and the new record becomes active. This test does not
change production Profile/NVS code.

## Test Plan

1. Backup tooling tests cover port/MAC mismatch, wrong Flash size, stale or
   tampered manifest, SHA mismatch, and refusal to issue a flash command.
2. Windows Helper source and protocol tests cover unpaired discovery,
   delayed-ready semantics, GATT contract validation, negotiated frame bounds,
   disconnected state, and secret-free diagnostics.
3. Native adapter tests cover Windows process launch, readiness timeout, write
   timeout, restart, helper checksum validation, and path handling without
   altering macOS expectations.
4. Windows USB pairing tests cover safe modem-line settings, pre-credential
   `proto-ver`, no side effects on preflight failure, and atomic desktop
   configuration writes only after authenticated success.
5. The firmware host fixture proves the two-existing-profile invariant. The
   full HIL review must pass its locked build, automated tests, host fixtures,
   component integrity, symbols, and memory gate before any device write.
6. Live acceptance is staged: read-only backup verification; dry-run review;
   explicit flash; Watch Profile inspection; Windows `bridge:doctor --json`;
   Helper build/config validation; advertisement/discovery/subscription;
   encrypted exchange; and corporate-network fallback testing.

## Acceptance and Exit Conditions

- A fresh, verified full-Flash backup exists for the target MAC before any
  write, and no backup content is committed or logged.
- The two original Watch Profiles remain visible and selectable after HIL
  flash; adding Windows produces three Profiles without overwriting either.
- Windows can run the BLE Helper without requiring OS Bluetooth pairing or
  administrator elevation, subject to documented organisational Bluetooth policy.
- Windows BLE HIL succeeds or fails with a precise capability report. It is
  never represented as stable unless all HIL gates are independently met.
- macOS files, macOS configuration paths, and macOS Wi-Fi behavior have no
  diff. The final change set is restricted to Windows BLE/USB adaptation,
  backup/HIL safety enforcement, relevant fixtures/tests, and documentation.

## Rollback

Before device write, rollback is a normal Git revert and the Watch is unchanged.
After a failed or rejected HIL run, the verified full-Flash backup enables a
separate recovery decision; it is not automatically written. After a successful
HIL run, the original Profiles remain selectable from the Watch Computers UI.
