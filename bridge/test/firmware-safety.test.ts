import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import {
  BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
  BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES,
  BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES,
} from "../src/firmware/ble-memory-budget.ts";

import {
  BANNED_FIRMWARE_SHA256,
  buildReviewedWriteFlashArguments,
  MINIMUM_APP_RESERVE_BYTES,
  STOPWATCH_APP_OFFSET,
  STOPWATCH_APP_PARTITION_BYTES,
  reviewBootLog,
  reviewFirmwareCandidate,
  parseEspToolMac,
  parseFirmwareFlashArguments,
  validateFlashRequest,
  validateReviewedManifest,
  verifyFirmwareBytes,
  type FirmwareCandidateFacts,
  type ReviewedFirmwareManifest,
} from "../src/firmware/firmware-safety.ts";

// Documentation-range example identities (locally administered), never a real device.
const EXAMPLE_MAC = "02:00:00:00:00:01";
const OTHER_MAC = "02:00:00:00:00:02";

function validFacts(): FirmwareCandidateFacts {
  return {
    projectName: "StopWatch-UserDemo", target: "esp32s3", appOffset: STOPWATCH_APP_OFFSET,
    appPartitionBytes: STOPWATCH_APP_PARTITION_BYTES,
    binaryBytes: STOPWATCH_APP_PARTITION_BYTES - MINIMUM_APP_RESERVE_BYTES,
    binarySha256: "a".repeat(64), binaryMtimeMs: 2000, newestSourceMtimeMs: 1000,
    bleRuntimeConfigured: true, bleStartLinked: true, bleMemoryTelemetryLinked: true, audioInputReadCallsites: 1,
    automatedTests: 120, automatedTestsPassed: true,
    hostFixtures: 4, hostFixturesPassed: true, buildPassed: true, testScope: "full",
  };
}

function validManifest(bytes = Buffer.alloc(STOPWATCH_APP_PARTITION_BYTES - MINIMUM_APP_RESERVE_BYTES, 0x5a)): ReviewedFirmwareManifest {
  const created = new Date("2026-08-12T08:00:00.000Z");
  return {
    version: 4, status: "passed", createdAt: created.toISOString(),
    expiresAt: new Date(created.getTime() + 60 * 60 * 1000).toISOString(),
    appOffset: STOPWATCH_APP_OFFSET,
    appPartitionBytes: STOPWATCH_APP_PARTITION_BYTES,
    binaryPath: `/reviewed/candidate-${createHash("sha256").update(bytes).digest("hex")}.bin`,
    binaryBytes: bytes.byteLength, binarySha256: createHash("sha256").update(bytes).digest("hex"),
    review: { profile: "standard-ble-runtime", automatedTests: 120, hostFixtures: 4,
      reserveBytes: MINIMUM_APP_RESERVE_BYTES, bleStaticDiramDeltaBytes: 16_440,
      bleRuntimeDiramFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES + 6_221,
      bleRequiredDiramFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
      testScope: "full", testBase: null, selectedTestFiles: 120, selectedFixtures: 4 },
  };
}

test("firmware candidate requires fresh artifacts, reserve and the BLE runtime configured and linked", () => {
  assert.equal(reviewFirmwareCandidate(validFacts()).passed, true);
  const unsafe = reviewFirmwareCandidate({
    ...validFacts(), binaryMtimeMs: 999, binaryBytes: STOPWATCH_APP_PARTITION_BYTES - MINIMUM_APP_RESERVE_BYTES + 1,
    bleRuntimeConfigured: false, bleStartLinked: false,
  });
  assert.equal(unsafe.passed, false);
  assert.deepEqual(unsafe.violations, [
    "insufficient-app-reserve", "stale-build-artifact", "ble-runtime-not-configured", "ble-runtime-not-linked",
  ]);
  // A cache that says ON with no start() in the ELF, or the reverse, is not enough.
  assert.deepEqual(reviewFirmwareCandidate({ ...validFacts(), bleStartLinked: false }).violations,
    ["ble-runtime-not-linked"]);
  assert.deepEqual(reviewFirmwareCandidate({ ...validFacts(), bleRuntimeConfigured: false }).violations,
    ["ble-runtime-not-configured"]);
});

test("firmware candidate requires exactly one audio input read callsite", () => {
  assert.deepEqual(reviewFirmwareCandidate({
    ...validFacts(), audioInputReadCallsites: 2,
  }).violations, ["audio-input-not-single-owner"]);
  assert.deepEqual(reviewFirmwareCandidate({
    ...validFacts(), audioInputReadCallsites: 0,
  }).violations, ["audio-input-not-single-owner"]);
});

test("firmware candidate allows zero tests or fixtures only in change scope", () => {
  assert.deepEqual(reviewFirmwareCandidate({ ...validFacts(), automatedTests: 0, hostFixtures: 0 }).violations,
    ["automated-tests-not-passed", "host-fixtures-not-passed"]);
  assert.deepEqual(reviewFirmwareCandidate({ ...validFacts(), testScope: "feature", hostFixtures: 0 }).violations,
    ["host-fixtures-not-passed"]);
  assert.equal(reviewFirmwareCandidate({ ...validFacts(), testScope: "change", automatedTests: 0, hostFixtures: 0 }).passed,
    true);
});

test("review manifest records the test scope and rejects records without it", () => {
  const now = new Date("2026-08-12T08:30:00.000Z");
  const manifest = validManifest();
  const { testScope: _scope, ...withoutScope } = manifest.review;
  assert.throws(() => validateReviewedManifest({ ...manifest, review: withoutScope }, now), /review fields/);
  assert.throws(() => validateReviewedManifest({ ...manifest, review: { ...manifest.review, testScope: "quick" } }, now),
    /review fields/);
  const base = "c".repeat(40);
  assert.equal(validateReviewedManifest({ ...manifest, review: { ...manifest.review, testScope: "change", testBase: base,
    automatedTests: 0, selectedTestFiles: 0, hostFixtures: 0, selectedFixtures: 0 } }, now).review.testScope, "change");
  assert.equal(validateReviewedManifest({ ...manifest, review: { ...manifest.review, testScope: "feature", testBase: base } },
    now).review.testBase, base);
  for (const review of [
    { ...manifest.review, testBase: base },
    { ...manifest.review, testScope: "feature" },
    { ...manifest.review, testScope: "feature", testBase: "HEAD~1" },
    { ...manifest.review, selectedFixtures: 3 },
    { ...manifest.review, selectedTestFiles: 0 },
    { ...manifest.review, testScope: "feature", testBase: base, automatedTests: 0, selectedTestFiles: 0 },
  ]) {
    assert.throws(() => validateReviewedManifest({ ...manifest, review }, now), /firmware gate/);
  }
});

test("firmware candidate requires linked read-only BLE memory telemetry", () => {
  assert.deepEqual(reviewFirmwareCandidate({
    ...validFacts(), bleMemoryTelemetryLinked: false,
  }).violations, ["ble-memory-telemetry-not-linked"]);
});

test("Watch approval UI renders the exact operation before offering a decision", async () => {
  const source = await readFile(resolve(
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/app_vibe_coding.cpp",
  ), "utf8");
  const approval = source.slice(source.indexOf("void AppVibeCoding::buildApproval()"),
    source.indexOf("void AppVibeCoding::updateStatusText()"));
  assert.match(approval, /approval\.detail\.data\(\)/u);
  assert.match(approval, /LV_LABEL_LONG_WRAP/u);
  assert.match(approval, /LV_OBJ_FLAG_SCROLLABLE/u);
  assert.ok(approval.includes("ALLOW FOR SESSION"));
  assert.ok(approval.indexOf("approval.detail.data()") < approval.indexOf("ALLOW FOR SESSION"));
});

test("BLE response path roots trust in the paired key, not in the link layer", async () => {
  const source = await readFile(resolve(
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_ble.cpp",
  ), "utf8");
  // Comments are stripped before matching. The previous version of this test
  // asserted the link-layer requirement by grepping the raw source, so once the
  // requirement was removed it went on passing against the comments left behind
  // to explain the removal - the identifiers it looked for were right there in
  // the prose. A guard that a rationale paragraph can satisfy guards nothing.
  const code = source.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/[^\n]*/gu, " ");
  // The real gate: only the current connection may write at all, a connection
  // must complete the handshake keyed by the USB-paired key before exchange()
  // sends or accepts anything, and every response must open as a record under
  // the keys that handshake produced - never under a static key.
  assert.match(code, /connectionHandle != self\._connection_handle/u);
  assert.match(code, /_session_generation\.load\(\) != generation && !authenticateLink\(generation\)/u);
  assert.match(code, /decodeBleSecureRecord\([\s\S]*?_session_keys\.bridge_to_watch/u);
  assert.match(code, /BleRecordDirection::BridgeToWatch/u);
  assert.doesNotMatch(code, /authKey,\s*BleRecordDirection/u);
  // Until that handshake completes the reassembler is held to handshake size,
  // and an unauthenticated connection is dropped at the deadline.
  assert.match(code, /setMaximumMessageBytes\(kBleHandshakeMaximumBytes\)/u);
  assert.match(code, /enforceAuthenticationDeadline/u);
  // The advertised name no longer comes from the hardware address.
  assert.doesNotMatch(code, /esp_read_mac/u);
  // Link-layer encryption stays out of the write path. Demanding it here cost
  // the project three debugging rounds: the watch does not initiate encryption,
  // so sec_state.encrypted is always zero and every downlink write is refused
  // with ATT 0x05 - silently, and with macOS raising a pairing prompt each time.
  assert.doesNotMatch(code, /sec_state\.encrypted/u);
  assert.doesNotMatch(code, /sec_state\.bonded/u);
  assert.doesNotMatch(code, /BLE_GATT_CHR_F_WRITE_ENC/u);
  assert.doesNotMatch(code, /ble_gap_security_initiate/u);
});

test("review manifest rejects expiry, unknown fields and post-review binary changes", () => {
  const bytes = Buffer.alloc(STOPWATCH_APP_PARTITION_BYTES - MINIMUM_APP_RESERVE_BYTES, 0x5a);
  const manifest = validManifest(bytes);
  const checked = validateReviewedManifest(manifest, new Date("2026-08-12T08:30:00.000Z"));
  verifyFirmwareBytes(checked, bytes);
  assert.throws(() => verifyFirmwareBytes(checked, Buffer.from("tampered firmware")), /changed after review/);
  assert.throws(() => validateReviewedManifest({ ...manifest, extra: true }, new Date("2026-08-12T08:30:00.000Z")), /fields/);
  assert.throws(() => validateReviewedManifest({ ...manifest, binaryPath: "/reviewed/app.bin" }, new Date("2026-08-12T08:30:00.000Z")), /content-addressed/);
  // The former BLE HIL (v2) and no-BLE (v3) candidates are refused with a pointer to the new review.
  assert.throws(() => validateReviewedManifest({ ...manifest, version: 2 }, new Date("2026-08-12T08:30:00.000Z")),
    /version 2 predates[\s\S]*firmware:review/);
  assert.throws(() => validateReviewedManifest({ ...manifest, version: 3, review: { ...manifest.review,
    profile: "stable-no-ble-runtime" } }, new Date("2026-08-12T08:30:00.000Z")), /version 3 predates/);
  assert.throws(() => validateReviewedManifest({ ...manifest, version: 5 }, new Date("2026-08-12T08:30:00.000Z")), /fields/);
  assert.throws(() => validateReviewedManifest({ ...manifest, review: { ...manifest.review, profile: "stable-no-ble-runtime" } },
    new Date("2026-08-12T08:30:00.000Z")), /review fields/);
  // Reviewed manifests describe an image, never a device: a pinned target MAC is an unknown field.
  assert.throws(() => validateReviewedManifest({ ...manifest, targetMac: EXAMPLE_MAC }, new Date("2026-08-12T08:30:00.000Z")), /fields/);
  assert.throws(() => validateReviewedManifest({
    ...manifest, review: { ...manifest.review, bleRuntimeDiramFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES - 1 },
  }, new Date("2026-08-12T08:30:00.000Z")), /firmware gate/);
  assert.throws(() => validateReviewedManifest(manifest, new Date("2026-08-12T10:00:00.000Z")), /expired/);
  // At most two hours between review and expiry; the former 24-hour allowance is gone.
  const created = Date.parse(manifest.createdAt);
  assert.equal(validateReviewedManifest({ ...manifest, expiresAt: new Date(created + 2 * 60 * 60 * 1000).toISOString() },
    new Date("2026-08-12T08:30:00.000Z")).version, 4);
  assert.throws(() => validateReviewedManifest({ ...manifest, expiresAt: new Date(created + 2 * 60 * 60 * 1000 + 1).toISOString() },
    new Date("2026-08-12T08:30:00.000Z")), /expired/);
  const bannedSha = [...BANNED_FIRMWARE_SHA256][0]!;
  assert.throws(() => validateReviewedManifest({
    ...manifest,
    binarySha256: bannedSha,
    binaryPath: `/reviewed/candidate-${bannedSha}.bin`,
  }, new Date("2026-08-12T08:30:00.000Z")), /permanently blocked/);
});

test("flash execution binds operator MAC, backup MAC and live MAC, plus port and full SHA", () => {
  const manifest = validManifest();
  assert.equal(validateFlashRequest({ execute: false }, manifest), "dry-run");
  const request = { execute: true, port: "/dev/cu.usbmodem1101", expectedMac: EXAMPLE_MAC,
    confirmSha256: manifest.binarySha256 };
  assert.equal(validateFlashRequest(request, manifest, EXAMPLE_MAC, EXAMPLE_MAC), "execute");
  assert.equal(validateFlashRequest({ ...request, expectedMac: "02-00-00-00-00-01" }, manifest,
    EXAMPLE_MAC.toUpperCase(), EXAMPLE_MAC), "execute");
  assert.throws(() => validateFlashRequest({ execute: true }, manifest, EXAMPLE_MAC, EXAMPLE_MAC), /explicit StopWatch USB port/);
  assert.throws(() => validateFlashRequest({ ...request, expectedMac: undefined }, manifest, EXAMPLE_MAC, EXAMPLE_MAC), /--expected-mac/);
  assert.throws(() => validateFlashRequest({ ...request, expectedMac: "not-a-mac" }, manifest, EXAMPLE_MAC, EXAMPLE_MAC), /--expected-mac/);
  assert.throws(() => validateFlashRequest(request, manifest, undefined, EXAMPLE_MAC), /full Flash backup/);
  assert.throws(() => validateFlashRequest(request, manifest, OTHER_MAC, EXAMPLE_MAC), /full Flash backup/);
  assert.throws(() => validateFlashRequest(request, manifest, EXAMPLE_MAC, OTHER_MAC), /does not match the expected MAC/);
  assert.throws(() => validateFlashRequest(request, manifest, EXAMPLE_MAC), /does not match the expected MAC/);
  assert.throws(() => validateFlashRequest({ ...request, confirmSha256: manifest.binarySha256.slice(0, 12) }, manifest, EXAMPLE_MAC, EXAMPLE_MAC), /full reviewed/);
});

test("flash safety sources carry no compiled-in device identity", async () => {
  for (const file of ["firmware-safety.ts", "review-firmware.ts", "review-ble-memory.ts",
    "flash-reviewed-firmware.ts", "backup-flash.ts", "flash-backup.ts"]) {
    const source = await readFile(resolve("bridge/src/firmware", file), "utf8");
    assert.doesNotMatch(source, /EXPECTED_STOPWATCH_MAC/u, file);
    assert.doesNotMatch(source, /["'`][0-9a-f]{2}(?:[:-][0-9a-f]{2}){5}["'`]/iu, file);
  }
});

test("reviewed write command can only write the immutable app candidate at the fixed OTA offset", () => {
  const manifest = validManifest();
  const args = buildReviewedWriteFlashArguments(manifest, "/dev/cu.usbmodem1101");
  assert.deepEqual(args.slice(args.indexOf("--baud"), args.indexOf("--after")), ["--baud", "460800"]);
  assert.deepEqual(args.slice(-2), ["0x20000", manifest.binaryPath]);
  assert.equal(args.filter((value) => value === "write_flash").length, 1);
  assert.equal(args.filter((value) => /^0x[0-9a-f]+$/iu.test(value)).length, 1);
  assert.equal(args.includes("erase_flash"), false);
  assert.equal(args.includes("bootloader.bin"), false);
  assert.equal(args.includes("partition-table.bin"), false);
  assert.deepEqual(args.slice(args.indexOf("--after"), args.indexOf("--after") + 2), ["--after", "hard_reset"]);
  assert.deepEqual(args.slice(args.indexOf("--flash_size"), args.indexOf("--flash_size") + 2), ["--flash_size", "16MB"]);
  assert.equal(args.includes("no_reset"), false);
  assert.throws(() => buildReviewedWriteFlashArguments(manifest, "/dev/cu.not-the-watch"), /unsupported port/);
});

test("flash CLI is dry-run by default and parses one unambiguous esptool identity", () => {
  assert.deepEqual(parseFirmwareFlashArguments([]), {
    execute: false, port: undefined, expectedMac: undefined, confirmSha256: undefined,
  });
  assert.deepEqual(parseFirmwareFlashArguments([
    "--execute", "--port", "COM3", "--expected-mac", EXAMPLE_MAC,
    "--confirm-sha256", "b".repeat(64),
  ]), {
    execute: true, port: "COM3", expectedMac: EXAMPLE_MAC, confirmSha256: "b".repeat(64),
  });
  assert.throws(() => parseFirmwareFlashArguments(["--execute", "--execute"]), /Duplicate/);
  assert.throws(() => parseFirmwareFlashArguments(["--manifest", "unsafe.json"]), /Invalid/);
  // The former separate BLE flasher's switch points at the standard flow instead of a generic error.
  assert.throws(() => parseFirmwareFlashArguments(["--execute", "--experimental-ble-hil"]),
    /standard firmware[\s\S]*firmware:review[\s\S]*firmware:flash/);
  assert.equal(parseEspToolMac("MAC: 02:00:00:00:00:01\nMAC: 02:00:00:00:00:01\n"), EXAMPLE_MAC);
  assert.throws(() => parseEspToolMac("MAC: 02:00:00:00:00:01\nMAC: 02:00:00:00:00:02\n"), /exactly one/);
});

test("boot log gate requires all native apps, sixty seconds and zero fatal reset evidence", () => {
  const apps = ["AlarmClock", "WatchFace", "Stopwatch", "Badge", "IMU", "Audio.FFT", "LuckyWheel", "Settings", "VibeCoding"];
  const healthy = ["ESP-ROM:esp32s3", "[Launcher] on create", "[Launcher] on open",
    ...apps.map((app) => `[${app}] on create`),
    "I VibeBleMem: BLE_MEMORY checkpoint=hal_ready native_apps=0 wifi_started=0 largest_internal=150000 free_internal=200000 gate=native_apps_not_ready",
    "I VibeBleMem: BLE_MEMORY checkpoint=receiver_started native_apps=0 wifi_started=1 largest_internal=120000 free_internal=180000 gate=native_apps_not_ready",
    "I VibeBleMem: BLE_MEMORY checkpoint=native_apps_ready native_apps=1 wifi_started=1 largest_internal=90000 free_internal=150000 gate=wifi_already_started",
  ].join("\n");
  assert.equal(reviewBootLog(healthy, 60_000).passed, true);
  assert.deepEqual(reviewBootLog(`${healthy}\nGuru Meditation Error\nESP-ROM:esp32s3`, 59_999).violations, [
    "observation-window-too-short", "reset-loop-detected", "fatal-log:Guru Meditation Error",
  ]);
  const repeated = `${healthy}\n[Launcher] on create\n[Launcher] on open\n[Settings] on create`;
  assert.deepEqual(reviewBootLog(repeated, 65_000).violations, [
    "launcher-not-ready", "startup-sequence-repeated",
  ]);
  assert.deepEqual(reviewBootLog(`${healthy}\nRebooting...`, 65_000).violations, [
    "fatal-log:Rebooting\\.\\.\\.",
  ]);
  assert.deepEqual(reviewBootLog(healthy.replace("gate=wifi_already_started", "gate=ready"), 65_000).violations, [
    "ble-memory-checkpoint-invalid:native_apps_ready",
  ]);
  assert.deepEqual(reviewBootLog(healthy.replace(/^.*checkpoint=receiver_started.*\n/mu, ""), 65_000).violations, [
    "ble-memory-checkpoints-missing",
  ]);
  // The boot-log review applies the firmware's own thresholds: the gate is
  // "ready" from exactly the required largest block and free memory upward.
  const lastLine = (largest: number, free: number, gate: string) => healthy.replace(
    /checkpoint=native_apps_ready .*$/mu,
    `checkpoint=native_apps_ready native_apps=1 wifi_started=0 largest_internal=${largest} free_internal=${free} gate=${gate}`,
  ).replace(/checkpoint=receiver_started native_apps=0 wifi_started=1/u, "checkpoint=receiver_started native_apps=0 wifi_started=0");
  const required = BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES;
  const minimumFree = BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES;
  assert.equal(reviewBootLog(lastLine(required, minimumFree, "ready"), 65_000).passed, true);
  assert.equal(reviewBootLog(lastLine(required - 1, minimumFree, "largest_block_insufficient"), 65_000).passed, true);
  assert.equal(reviewBootLog(lastLine(required, minimumFree - 1, "free_internal_insufficient"), 65_000).passed, true);
  assert.deepEqual(reviewBootLog(lastLine(required - 1, minimumFree, "ready"), 65_000).violations,
    ["ble-memory-checkpoint-invalid:native_apps_ready"]);
});
