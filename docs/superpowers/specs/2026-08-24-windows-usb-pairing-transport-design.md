# Windows USB Pairing Transport Repair Design

## Objective

Repair first-time StopWatch pairing on Windows without changing the user-facing `bridge:pair` command, USB pairing model, Security2 protocol, firmware, or runtime BLE Helper boundary.

Success requires a real Watch to complete USB pairing, create the current-user `devices.json` and `runtime.json`, pass `bridge:doctor --json`, start Bridge, connect over BLE, and exchange an authenticated Snapshot.

## Confirmed Failure

`NodeUsbPairingTransport` currently opens `\\.\COM11` with Node ordinary file APIs. On this Windows host, `fs.open()` can open the ESP32-S3 USB CDC path, but `FileHandle.write()` blocks indefinitely. The response timer starts before the write but cannot interrupt the blocked write, so the CLI consumes an expiring code and appears silent.

## Scope and Boundaries

- Keep `npm run bridge:pair -- --port COM11 --skip-wifi` unchanged.
- Keep USB as the first-time pairing transport.
- Keep BLE Helper limited to runtime BLE connectivity.
- Keep Security2, USB framing, device registry, runtime config, and firmware contracts unchanged.
- Preserve all pre-existing uncommitted BLE Helper and adapter changes.
- Do not flash, erase, reset, or modify firmware.

## Architecture

`NodeUsbPairingTransport` remains the public pairing transport. Internally it selects a platform backend:

- Windows uses the `serialport` package and its native asynchronous Windows serial binding.
- macOS and Linux retain the existing file-backed implementation.

The Windows backend opens the selected COM port at 115200 baud, 8 data bits, no parity, one stop bit, no flow control, and explicitly deasserts DTR and RTS. It exposes only byte reads, complete byte writes, drain, close, and error events to the pairing transport.

The backend is injectable so automated tests can simulate open failures, blocked writes, fragmented reads, timeouts, and close behavior without hardware.

There is no fallback from Windows serial I/O to ordinary `fs.open/fs.write`. If the native serial dependency is unavailable, pairing fails before credentials are requested.

## Pairing Flow

1. Parse CLI arguments and select the exact USB port.
2. Load and validate the Windows serial backend.
3. Open the port with a bounded deadline and verify `proto-ver` before requesting credentials.
4. Prompt locally for username and the hidden one-time code.
5. Run Security2 `prov-session` and submit `vibe-config`.
6. Require the authenticated `{ "ok": true }` acknowledgement.
7. Atomically write `devices.json` and `runtime.json`.
8. Start Bridge using the new runtime configuration.

No device registry or runtime file is written before authenticated acknowledgement.

## Deadlines and Diagnostics

Open, write, drain, and response each have bounded deadlines. A request timeout covers the complete write-and-response operation, not only the response promise. Timeout or serial failure closes the port, rejects the pending request once, clears decoder state, and exits with a non-zero status.

Permitted diagnostics are stage-only messages such as:

- `Opening Watch USB transport`
- `Watch USB transport ready`
- `Watch protocol verified`
- `Security2 rejected`
- `Watch configuration committed`

Logs must never include username, one-time code, Wi-Fi password, certificates, authentication keys, session IDs, payload bytes, or provider content.

## Automated Tests

- Windows backend configures 115200/8N1, no flow control, DTR off, and RTS off.
- Dependency/open failure occurs before any credential prompt.
- Open, write, drain, and response timeouts are independently observable and bounded.
- Fragmented responses are reassembled through the existing frame decoder.
- Serial errors and close events reject one pending request and clean up once.
- macOS/Linux continue to use the existing file-backed path.
- Existing USB frame, Security2, pairing, registry, runtime, BLE Helper, and full Bridge suites remain green.

## Hardware Acceptance

1. Confirm the target is the single ESP32-S3 VID/PID `303A:1001` USB device and record its current COM port.
2. Prove `proto-ver` before consuming a fresh code.
3. Complete Security2 pairing and confirm `devices.json` plus `runtime.json` exist with private permissions.
4. Run `npm run bridge:doctor -- --json`; Node, platform, runtime, Watch, and BLE must be ready. Voice and Claude Hook may remain optional/missing.
5. Start Bridge and confirm one Node runtime plus one BLE Helper instance.
6. Put the Watch on BLE and observe Helper `scanning` followed by `ready`.
7. Confirm an authenticated Snapshot request and response without disconnect, replay, or duplicate command execution.

## Non-Goals

- No BLE Helper USB mode.
- No firmware changes or flashing.
- No pairing-protocol redesign.
- No new administrator service or machine-wide installation.
- No automatic retries of side-effecting Watch commands.
