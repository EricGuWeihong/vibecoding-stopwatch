import assert from "node:assert/strict";
import test from "node:test";

import { parseBleHilFlashArguments, validateReviewedBleHilManifest } from "../src/firmware/ble-hil-safety.ts";
import { MINIMUM_APP_RESERVE_BYTES, STOPWATCH_APP_PARTITION_BYTES } from "../src/firmware/firmware-safety.ts";

const EXAMPLE_MAC = "02:00:00:00:00:01";

function manifest() {
  const created = new Date("2026-08-14T08:00:00.000Z");
  const binaryBytes = STOPWATCH_APP_PARTITION_BYTES - MINIMUM_APP_RESERVE_BYTES;
  return { version: 2, status: "passed", profile: "experimental-ble-hil",
    createdAt: created.toISOString(), expiresAt: new Date(created.getTime() + 60 * 60 * 1000).toISOString(),
    appOffset: 0x20000, appPartitionBytes: STOPWATCH_APP_PARTITION_BYTES,
    binaryPath: `/reviewed-hil/candidate-${"a".repeat(64)}.bin`, binaryBytes, binarySha256: "a".repeat(64),
    automatedTests: 199, hostFixtures: 11, reserveBytes: MINIMUM_APP_RESERVE_BYTES,
    testScope: "full", testBase: null, selectedTestFiles: 125, selectedFixtures: 11 } as const;
}

test("experimental BLE manifest records the test scope and rejects records without it", () => {
  const now = new Date("2026-08-14T08:30:00.000Z");
  const { testScope: _scope, ...legacy } = manifest();
  assert.throws(() => validateReviewedBleHilManifest(legacy, now), /fields/);
  assert.throws(() => validateReviewedBleHilManifest({ ...manifest(), selectedFixtures: "11" }, now), /fields/);
  const base = "d".repeat(40);
  const change = { ...manifest(), testScope: "change", testBase: base, automatedTests: 0, selectedTestFiles: 0,
    hostFixtures: 2, selectedFixtures: 2 };
  assert.equal(validateReviewedBleHilManifest(change, now).testScope, "change");
  assert.equal(validateReviewedBleHilManifest({ ...manifest(), testScope: "feature", testBase: base }, now).testBase, base);
  for (const invalid of [
    { ...manifest(), testBase: base },
    { ...manifest(), testScope: "change" },
    { ...change, hostFixtures: 3 },
    { ...change, automatedTests: 5 },
    { ...manifest(), automatedTests: 0, selectedTestFiles: 0 },
    { ...manifest(), hostFixtures: 0, selectedFixtures: 0 },
  ]) {
    assert.throws(() => validateReviewedBleHilManifest(invalid, now), /experimental gate/);
  }
});

test("experimental BLE manifest is strict, expiring and never a stable profile", () => {
  assert.equal(validateReviewedBleHilManifest(manifest(), new Date("2026-08-14T08:30:00.000Z")).profile,
    "experimental-ble-hil");
  assert.throws(() => validateReviewedBleHilManifest({ ...manifest(), profile: "stable-no-ble-runtime" },
    new Date("2026-08-14T08:30:00.000Z")), /fields/);
  assert.throws(() => validateReviewedBleHilManifest({ ...manifest(), targetMac: EXAMPLE_MAC },
    new Date("2026-08-14T08:30:00.000Z")), /fields/);
  assert.throws(() => validateReviewedBleHilManifest(manifest(), new Date("2026-08-14T09:01:00.000Z")), /expired/);
});

test("BLE HIL execution requires a separate explicit profile acknowledgement", () => {
  assert.deepEqual(parseBleHilFlashArguments([]), { execute: false, experimentalBleHil: false,
    port: undefined, expectedMac: undefined, confirmSha256: undefined });
  assert.throws(() => parseBleHilFlashArguments(["--execute"]), /experimental-ble-hil/);
  assert.equal(parseBleHilFlashArguments(["--experimental-ble-hil", "--execute", "--port", "COM3",
    "--expected-mac", EXAMPLE_MAC, "--confirm-sha256", "a".repeat(64)]).execute, true);
});
