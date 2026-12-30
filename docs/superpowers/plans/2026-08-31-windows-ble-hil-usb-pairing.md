# Windows BLE HIL and USB Pairing Implementation Plan

> 已被取代：BLE 已并入标准固件，独立的实验固件与 HIL 审查/刷写工具已删除。现行流程见 [固件开发与真机刷新安全门](../../development/firmware-safety-gates.md)。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Provide a Windows BLE runtime path for a corporate network that isolates
the StopWatch from desktop Wi-Fi, while preserving all Watch Profiles and making
any experimental BLE firmware write contingent on a verified full-Flash backup.

**Architecture:** Keep the current BLE/Wi-Fi lifecycle and macOS implementation
unchanged. Add Windows-specific boundary adapters: a verified Flash backup gate,
a WinRT Helper that discovers an advertising unbonded Watch and becomes ready
only after GATT subscription, and a native serial pairing transport that probes
before credentials. The existing Security2 pairing, encrypted BLE records,
current-user config contract, and experimental HIL review/flash gate remain the
authorities.

**Tech Stack:** Node.js 24 TypeScript, `serialport@13.0.0`, Windows 11 WinRT
GATT/C# (.NET 8), ESP-IDF v5.5.4, esptool, C++23 host fixtures, pnpm.

## Global Constraints

- Base all production changes on `origin/main` commit `89bae2c`; do not copy or
  cherry-pick the old Windows worktree.
- Modify Windows paths only. Do not change macOS source, helper, configuration
  paths, tests, or Wi-Fi runtime behavior.
- Do not erase Flash/NVS, write eFuses, or restore a backup. Restoring requires
  separate explicit authorization.
- Require a fresh 16 MiB (`0x1000000`) full-Flash SHA-256 verified backup for
  MAC `02:00:00:00:00:01` before any `experimental-ble-hil` write.
- The only permitted firmware write is the reviewed app image at `0x20000` via
  `firmware:flash-ble-hil -- --experimental-ble-hil --execute`; it must retain
  the existing `profiles_v4` NVS records.
- Pairing prompts for one-time credentials only after a Windows `proto-ver`
  preflight succeeds. Never log secrets, config contents, session IDs, auth
  keys, raw Flash bytes, or Wi-Fi credentials.
- Keep the Helper config at version 2: absolute executable path plus pinned
  SHA-256. `bridge:doctor --json` must distinguish configured, unsupported,
  and HIL-unavailable states.

---

### Task 1: Enforce full-Flash backup attestation before experimental writes

**Files:**
- Create: `bridge/src/firmware/flash-backup.ts`
- Create: `bridge/src/firmware/backup-flash.ts`
- Create: `bridge/test/flash-backup.test.ts`
- Modify: `bridge/src/firmware/flash-ble-hil-firmware.ts`
- Modify: `package.json`
- Modify: `docs/development/firmware-safety-gates.md`

**Interfaces:**
- Produces `FlashBackupManifest`, a public type with `version`, `createdAt`,
  `targetMac`, `flashBytes`, `flashSha256`, `backupPath`, and `toolVersion`.
- Produces `validateFlashBackupManifest(value, now)` and
  `validateBackupForTarget(manifest, expectedMac, now)` for the HIL flasher.
- Produces `firmware:backup` with required `--port COMn`; it reads, hashes, and
  records a 16 MiB backup but never writes the device.
- Changes `firmware:flash-ble-hil` to require `--backup-manifest <absolute path>`
  only when `--execute` is present; dry-run remains serial-free.

- [ ] **Step 1: Write failing pure-validation tests**

Create `bridge/test/flash-backup.test.ts` with fixtures that exercise all safety
edges without opening a serial port:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { validateBackupForTarget, validateFlashBackupManifest } from "../src/firmware/flash-backup.ts";

const NOW = new Date("2026-08-31T08:00:00.000Z");
const good = {
  version: 1, createdAt: "2026-08-31T07:50:00.000Z", targetMac: "02:00:00:00:00:01",
  flashBytes: 0x1000000, flashSha256: "a".repeat(64),
  backupPath: "C:\\private\\watch-full-16mb.bin", toolVersion: "esptool 4.12.0",
};

test("backup manifest accepts only a fresh full-flash backup for the target", () => {
  assert.deepEqual(validateBackupForTarget(validateFlashBackupManifest(good, NOW), "02:00:00:00:00:01", NOW), good);
});
test("backup manifest rejects wrong size, MAC, hash and stale timestamp", () => {
  assert.throws(() => validateFlashBackupManifest({ ...good, flashBytes: 1 }, NOW), /size/u);
  assert.throws(() => validateBackupForTarget(validateFlashBackupManifest(good, NOW), "02:00:00:00:00:02", NOW), /MAC/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, flashSha256: "x" }, NOW), /SHA/u);
  assert.throws(() => validateFlashBackupManifest({ ...good, createdAt: "2026-08-30T00:00:00.000Z" }, NOW), /fresh/u);
});
```

- [ ] **Step 2: Run the new test and verify it fails because the module is absent**

Run: `node --test bridge/test/flash-backup.test.ts`
Expected: FAIL with module-not-found for `flash-backup.ts`.

- [ ] **Step 3: Implement the pure backup contract**

Create `bridge/src/firmware/flash-backup.ts` with the exact validation shape:

```ts
export const FULL_STOPWATCH_FLASH_BYTES = 0x1000000;
export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export interface FlashBackupManifest {
  readonly version: 1; readonly createdAt: string; readonly targetMac: string;
  readonly flashBytes: number; readonly flashSha256: string;
  readonly backupPath: string; readonly toolVersion: string;
}
export function validateFlashBackupManifest(value: unknown, now = new Date()): FlashBackupManifest;
export function validateBackupForTarget(manifest: FlashBackupManifest, expectedMac: string, now = new Date()): FlashBackupManifest;
```

Reject non-absolute backup paths, anything except exactly `0x1000000` bytes,
non-64-hex hashes, invalid MACs, future timestamps, and timestamps older than
24 hours. Do not read or return backup bytes.

- [ ] **Step 4: Add the read-only CLI and connect it to the HIL flasher**

Create `backup-flash.ts` so its execution sequence is exactly:

```ts
const mac = parseEspToolMac((await execFileAsync(PYTHON, ["-m", "esptool", "--chip", "esp32s3", "--port", port, "chip_id"])).stdout);
await execFileAsync(PYTHON, ["-m", "esptool", "--chip", "esp32s3", "--port", port, "--baud", "921600", "read_flash", "0x0", "0x1000000", binaryPath]);
const bytes = await readFile(binaryPath);
if (bytes.byteLength !== FULL_STOPWATCH_FLASH_BYTES) throw new Error("Full Flash backup size mismatch");
await atomicPrivateWrite(manifestPath, JSON.stringify({ version: 1, createdAt: new Date().toISOString(), targetMac: mac, flashBytes: bytes.byteLength, flashSha256: createHash("sha256").update(bytes).digest("hex"), backupPath: binaryPath, toolVersion }, null, 2) + "\n");
```

Use a timestamped child directory below the local, git-ignored backup directory
(at the time `firmware/backups/`), name the manifest
`flash-backup-manifest.json`, create files with current-user-only modes, and
print only the manifest path, MAC, byte count, and SHA-256. In
`flash-ble-hil-firmware.ts`, parse the new argument only for
execution, load the manifest, rehash the named binary, and call
`validateBackupForTarget` before invoking `write_flash`.

- [ ] **Step 5: Add script/docs and test the green path**

Add to `package.json`:

```json
"firmware:backup": "node bridge/src/firmware/backup-flash.ts"
```

Document the exact command and its read-only nature in
`docs/development/firmware-safety-gates.md`. Run:

```powershell
node --test bridge/test/flash-backup.test.ts
git diff --check
```

Expected: all new backup tests pass; no whitespace errors.

- [ ] **Step 6: Commit the backup safety boundary**

```powershell
git add bridge/src/firmware/flash-backup.ts bridge/src/firmware/backup-flash.ts bridge/src/firmware/flash-ble-hil-firmware.ts bridge/test/flash-backup.test.ts package.json docs/development/firmware-safety-gates.md
git commit -m "feat: require verified Flash backup for BLE HIL"
```

### Task 2: Correct Windows WinRT BLE discovery and readiness semantics

**Files:**
- Modify: `bridge/native/windows/VibeCodingBleHelper/Program.cs`
- Create: `bridge/test/windows-ble-helper-source.test.ts`
- Modify: `bridge/test/native-ble-adapter.test.ts`
- Modify: `bridge/src/transport/native-ble-adapter.ts`
- Modify: `docs/architecture/ble-transport-lifecycle.md`

**Interfaces:**
- The Helper still accepts exactly one argument: `VibeCoding-[0-9A-F]{6}`.
- It emits one `{"event":"ready","maxFrameBytes":N}` only after GATT
  service/characteristic validation and successful Notify subscription.
- It keeps the current `frame`, `write`, `error`, and `disconnected` JSON lines.

- [ ] **Step 1: Write source-contract and adapter tests**

Create a source test that checks the Windows helper imports
`Windows.Devices.Bluetooth.Advertisement`, creates a
`BluetoothLEAdvertisementWatcher`, matches `eventArgs.Advertisement.LocalName`,
uses `FromBluetoothAddressAsync`, and has exactly one ready emission after the
subscription result. Add an adapter fixture which emits `ready` only after a
delayed timer and assert `NativeBleTransportAdapter.open()` does not resolve
early.

```ts
test("Windows Helper discovers an unbonded advertised Watch before ready", async () => {
  const source = await readFile("bridge/native/windows/VibeCodingBleHelper/Program.cs", "utf8");
  assert.match(source, /BluetoothLEAdvertisementWatcher/u);
  assert.match(source, /Advertisement\.LocalName == expectedName/u);
  assert.match(source, /FromBluetoothAddressAsync/u);
  assert.equal((source.match(/@event = "ready"/gu) ?? []).length, 1);
});
```

- [ ] **Step 2: Run focused tests and record the red state**

Run: `node --test bridge/test/windows-ble-helper-source.test.ts bridge/test/native-ble-adapter.test.ts`
Expected: source-contract test fails because main still imports
`Windows.Devices.Enumeration` and emits readiness twice.

- [ ] **Step 3: Reimplement Windows discovery against current main**

Replace only the paired-device enumeration block in `Program.cs` with a bounded
`FindDeviceAsync(expectedName, cancellationToken)` implementation. It must:

```csharp
if (eventArgs.IsConnectable && eventArgs.Advertisement.LocalName == expectedName)
    found.TrySetResult((eventArgs.BluetoothAddress, eventArgs.BluetoothAddressType));
device = await BluetoothLEDevice.FromBluetoothAddressAsync(address, addressType);
```

Always detach event handlers and stop the watcher in `finally`. Remove the
initial 20-byte ready emission. Retain MaxFrameBytes bounds, GATT UUID checks,
Notify subscription, write-with-response, and current-user/no-elevation model.

- [ ] **Step 4: Make the Node supervisor enforce one usable ready event**

In `native-ble-adapter.ts`, track a `readySeen` boolean per launched child.
Reject a duplicate `ready` event with `BLE helper emitted duplicate readiness`;
retain the max-frame value only for the first successful ready. Capture the
child passed to `#sendOne()` before awaiting `drain` so a dead/restarted child
cannot satisfy a drain handler belonging to another process.

```ts
const child = this.#process;
if (!child.stdin.write(line, "utf8")) await new Promise<void>((resolve, reject) => {
  child.stdin.once("drain", resolve);
  child.stdin.once("error", reject);
});
```

- [ ] **Step 5: Run Windows-focused tests and update lifecycle facts**

Run:

```powershell
node --test bridge/test/windows-ble-helper-source.test.ts bridge/test/native-ble-adapter.test.ts bridge/test/ble-helper-config.test.ts bridge/test/optional-ble-transport.test.ts
```

Update `docs/architecture/ble-transport-lifecycle.md` to state that Windows
unbonded discovery and delayed readiness are implemented code paths, but Windows
Bluetooth policy and experimental firmware remain HIL gates.

- [ ] **Step 6: Commit the Windows BLE boundary**

```powershell
git add bridge/native/windows/VibeCodingBleHelper/Program.cs bridge/src/transport/native-ble-adapter.ts bridge/test/windows-ble-helper-source.test.ts bridge/test/native-ble-adapter.test.ts docs/architecture/ble-transport-lifecycle.md
git commit -m "fix: make Windows BLE helper readiness usable"
```

### Task 3: Add native Windows USB pairing transport with credential-safe preflight

**Files:**
- Create: `bridge/src/pairing/windows-usb-transport.ts`
- Create: `bridge/src/pairing/open-usb-pairing-transport.ts`
- Create: `bridge/src/pairing/windows-pairing-preflight.ts`
- Modify: `bridge/src/pairing/pair-watch.ts`
- Modify: `bridge/src/pairing/pair-cli.ts`
- Modify: `bridge/test/pair-watch.test.ts`
- Modify: `bridge/test/pairing-cli.test.ts`
- Create: `bridge/test/windows-usb-transport.test.ts`
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

**Interfaces:**
- `openUsbPairingTransport(path, platform = process.platform): Promise<PairingRequestTransport>`
- `probeWatchPairing(transport): Promise<{ deviceId: string }>`
- `WindowsUsbPairingTransport.open(port, options?): Promise<WindowsUsbPairingTransport>`

- [ ] **Step 1: Write failing Windows transport and preflight tests**

Use an injected serial-port factory to assert 115200/8N1/no flow control,
`autoOpen: false`, and the exact post-open line state `{ dtr: false, rts: false
}`. Test that a `proto-ver` failure occurs before `promptSetup`, `ensureTls`,
`upsertPairedWatchDevice`, `atomicPrivateWrite`, or `vibe-config` can run.

```ts
assert.deepEqual(factory.calls[0], { path: "COM11", baudRate: 115200, dataBits: 8, stopBits: 1, parity: "none", rtscts: false, xon: false, xoff: false, xany: false, autoOpen: false });
await assert.rejects(() => preflightWindowsPairing(transport), /proto-ver/u);
assert.equal(secretPrompted, false);
assert.equal(tlsWritten, false);
```

- [ ] **Step 2: Run the focused tests and confirm red**

Run: `node --test bridge/test/windows-usb-transport.test.ts bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts`
Expected: FAIL because Windows classes and `probeWatchPairing()` do not exist.

- [ ] **Step 3: Implement platform selection and native serial semantics**

Add `serialport@13.0.0`. Implement a `PairingRequestTransport` with the current
USB frame codec/session matching semantics, exactly one pending request, bounded
open/set/write/drain/response deadlines, and safe close. Non-Windows selection
must return `NodeUsbPairingTransport.open(path)` without changing its behavior.

```ts
export async function openUsbPairingTransport(path: string, target = process.platform): Promise<PairingRequestTransport> {
  return target === "win32" ? WindowsUsbPairingTransport.open(path) : NodeUsbPairingTransport.open(path);
}
```

- [ ] **Step 4: Split probe from authenticated pairing and reorder CLI effects**

Extract the current first request from `pairWatch()` into:

```ts
export async function probeWatchPairing(transport: PairingRequestTransport): Promise<{ deviceId: string }> {
  return { deviceId: parseDeviceInfo(await transport.request("proto-ver", Buffer.alloc(0))).hardwareId };
}
```

`pairWatch()` calls this function for compatibility. In `pair-cli.ts`, open the
transport, run `probeWatchPairing`, then prompt credentials, then call
`ensureTls`, then call the authenticated pairing function with the already
probed device ID. Keep `--update-wifi` on the same transport opener but do not
prompt for a pairing code there.

- [ ] **Step 5: Green tests and dependency verification**

Run:

```powershell
corepack pnpm install --frozen-lockfile
node --test bridge/test/windows-usb-transport.test.ts bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts
git diff --check
```

Expected: focused tests pass; package lock records `serialport@13.0.0`; no macOS
pairing expectations change.

- [ ] **Step 6: Commit the safe Windows pairing transport**

```powershell
git add package.json pnpm-lock.yaml bridge/src/pairing bridge/test/windows-usb-transport.test.ts bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts
git commit -m "fix: preflight Windows USB pairing safely"
```

### Task 4: Prove `profiles_v4` retains the original two host records

**Files:**
- Create: `firmware/vibecoding-stopwatch/tests/watch_bridge_profiles_v4_nvs_test.cpp`
- Create: `firmware/vibecoding-stopwatch/tests/nvs_fixture/include/nvs.h`
- Create: `firmware/vibecoding-stopwatch/tests/nvs_fixture/include/esp_err.h`
- Create: `firmware/vibecoding-stopwatch/tests/nvs_fixture/include/esp_log.h`
- Create: `firmware/vibecoding-stopwatch/tests/nvs_fixture/include/hal/utils/settings/settings.h`
- Modify: `firmware/vibecoding-stopwatch/scripts/run_host_fixtures.sh`

**Interfaces:**
- Test-only in-memory NVS implements the subset used by
  `watch_bridge_config_nvs.cpp`: `nvs_open`, `nvs_get_blob`, `nvs_set_blob`,
  `nvs_get_u8`, `nvs_set_u8`, `nvs_erase_key`, `nvs_commit`, and `nvs_close`.
- No production NVS/Profile source changes are permitted in this task.

- [ ] **Step 1: Write the failing Profile-retention fixture**

Create three valid `BridgeHostProfile` instances for `mac-a`, `mac-b`, and
`windows-c`. Seed the fake NVS by calling `upsertBridgeHostProfile` twice, copy
the raw `prof_v4_0` and `prof_v4_1` byte arrays, then add the Windows host and
assert exact preservation:

```cpp
assert(upsertBridgeHostProfile(macA, true) == ESP_OK);
assert(upsertBridgeHostProfile(macB, true) == ESP_OK);
const auto beforeA = fake_nvs::blob("prof_v4_0");
const auto beforeB = fake_nvs::blob("prof_v4_1");
assert(upsertBridgeHostProfile(windowsC, true) == ESP_OK);
assert(fake_nvs::blob("prof_v4_0") == beforeA);
assert(fake_nvs::blob("prof_v4_1") == beforeB);
BridgeHostProfiles profiles;
assert(loadBridgeHostProfiles(profiles) == BridgeConfigStatus::Ready);
assert(profiles.count == 3 && profiles.active_index == 2);
assert(profiles.profiles[0].host_id == "mac-a");
assert(profiles.profiles[1].host_id == "mac-b");
assert(profiles.profiles[2].host_id == "windows-c");
```

- [ ] **Step 2: Register and run it red**

Add a fixture command after `watch_bridge_config_test.cpp` in
`run_host_fixtures.sh`, with test fake headers before production include paths:

```sh
"$CXX_BIN" -std=c++23 -Wall -Wextra -Werror -I"$PROJECT_DIR/tests/nvs_fixture/include" -I"$PROJECT_DIR/main" -I"$PROJECT_DIR/components/ArduinoJson/src" "$PROJECT_DIR/tests/watch_bridge_profiles_v4_nvs_test.cpp" "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_config.cpp" "$PROJECT_DIR/main/apps/app_vibe_coding/watch_bridge_config_nvs.cpp" -o "$TMP_DIR/profiles-v4-nvs-test"
```

Expected: FAIL until the fake NVS API covers every production call.

- [ ] **Step 3: Implement only the fake NVS compatibility layer**

Implement blobs as `std::map<std::string, std::vector<uint8_t>>` and bytes as
`std::map<std::string, uint8_t>`. Return `ESP_ERR_NVS_NOT_FOUND` for absent
keys, copy only when caller-provided lengths are sufficient, and treat
`nvs_commit` as `ESP_OK`. Stub `ESP_LOG*` as no-ops and provide `Settings` only
for the integer methods linked from the production file. Do not alter
`watch_bridge_config_nvs.cpp`.

- [ ] **Step 4: Run profile fixture green**

Run: `firmware/vibecoding-stopwatch/scripts/run_host_fixtures.sh`
Expected: `HOST_FIXTURES=17` and zero compiler warnings/errors.

- [ ] **Step 5: Commit the Profile safety net**

```powershell
git add firmware/vibecoding-stopwatch/tests firmware/vibecoding-stopwatch/scripts/run_host_fixtures.sh
git commit -m "test: preserve existing v4 host profiles"
```

### Task 5: Integrate, establish the Windows baseline, and complete offline gates

**Files:**
- Modify only if test diagnostics require Windows-specific assertions: the
  focused test files changed in Tasks 1-4.
- Modify: `docs/architecture/watch-nvs-profile-storage.md` only if the actual
  fixture count or backup command changes documented facts.

- [ ] **Step 1: Record pre-change and post-change test classifications**

Run `corepack pnpm test` before resolving any unrelated failure. Compare the
post-change failures against the recorded main baseline: ACL expectations,
Windows separator expectations, unavailable external executable fixtures, and
native helper readiness timeouts are not declared fixed unless their focused
test has a new green result.

- [ ] **Step 2: Run all changed test families**

```powershell
node --test bridge/test/flash-backup.test.ts bridge/test/windows-ble-helper-source.test.ts bridge/test/native-ble-adapter.test.ts bridge/test/windows-usb-transport.test.ts bridge/test/pair-watch.test.ts bridge/test/pairing-cli.test.ts bridge/test/firmware-safety.test.ts
firmware/vibecoding-stopwatch/scripts/run_host_fixtures.sh
```

Expected: all listed tests pass, host fixture count is 17, and no test outputs
credential-bearing values.

- [ ] **Step 3: Run full repository evidence commands**

```powershell
corepack pnpm test
corepack pnpm firmware:review-ble-hil
git diff --check
git status --short --branch
```

Record exact pass/fail counts. A full-suite failure outside changed behavior is
reported as a pre-existing Windows baseline only if it matches the recorded
failure identity; otherwise stop and diagnose before hardware work.

- [ ] **Step 4: Commit integration evidence and documentation only if needed**

```powershell
git add docs/architecture/watch-nvs-profile-storage.md bridge/test
git commit -m "test: document Windows BLE HIL verification"
```

Skip this commit when no tracked file changed in this task.

### Task 6: Execute the authorized device backup and experimental HIL run

**Files:**
- Creates private ignored artifacts in the local backup directory (at the time `firmware/backups/`).
- Creates ignored reviewed candidate/manifest below
  `firmware/vibecoding-stopwatch/build-ble-probe/reviewed-hil/`.
- Does not alter source files.

**Preconditions:** Tasks 1-5 are green for the changed scope; the Watch is the
single detected USB device and reports MAC `02:00:00:00:00:01`; the user has
already authorized the experimental HIL write but has not authorized erase or
restore.

- [ ] **Step 1: Verify port and execute the read-only backup**

```powershell
corepack pnpm bridge:doctor -- --json
corepack pnpm firmware:backup -- --port COM11
```

Use the actual unique `COM` port reported by Doctor if it is not `COM11`.
Verify the manifest records exactly 16,777,216 bytes, the expected MAC, and a
64-hex SHA-256; verify the binary with `git check-ignore -v <backup-bin>`.

- [ ] **Step 2: Build a fresh experimental candidate and inspect dry-run**

```powershell
corepack pnpm firmware:review-ble-hil
corepack pnpm firmware:flash-ble-hil
```

Expected: a fresh two-hour experimental manifest, exact MAC/offset/SHA output,
and no serial-port access from dry-run. Stop if review reports a baseline or
toolchain failure.

- [ ] **Step 3: Perform the single restricted application write**

Within the reviewed manifest validity window, run:

```powershell
$port = "COM11"
$backupManifest = (Get-ChildItem <backup-dir> -Recurse -Filter flash-backup-manifest.json | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
$hilManifest = "firmware/vibecoding-stopwatch/build-ble-probe/reviewed-hil/firmware-manifest.json"
$sha = (Get-Content -Raw $hilManifest | ConvertFrom-Json).binarySha256
corepack pnpm firmware:flash-ble-hil -- --experimental-ble-hil --execute --port $port --expected-mac 02:00:00:00:00:01 --confirm-sha256 $sha --backup-manifest $backupManifest
```

Expected: `Hash of data verified.` and the flasher's experimental HIL message.
Do not retry a failure, erase NVS, or substitute a direct `idf.py flash` call.

- [ ] **Step 4: Perform staged HIL observation**

Inspect the Watch Computers UI first: both existing Profiles must remain visible
before adding Windows. Configure the pinned Windows Helper, run
`bridge:doctor --json`, start Bridge, and observe advertisement, unbonded
discovery, Notify subscription, encrypted snapshot/command exchange, and the
corporate-network BLE fallback. Record capability outcomes only; do not claim
stability unless every HIL item passes.

- [ ] **Step 5: Commit no private artifacts and report exact evidence**

Run:

```powershell
git status --short --branch
git check-ignore -v (Get-ChildItem <backup-dir> -Recurse -Filter *.bin | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
```

Expected: backup binary/manifest remain untracked-and-ignored or external to
Git; source commits contain no backup bytes, credentials, or device secrets.
