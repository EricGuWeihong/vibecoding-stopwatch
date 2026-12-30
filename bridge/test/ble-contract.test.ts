import assert from "node:assert/strict";
import test from "node:test";

import {
  expectedBleDeviceName,
  legacyBleDeviceName,
  vibeCodingBleContract,
} from "../src/transport/ble-contract.ts";

test("BLE contract uses stable UUIDs and bounds what is buffered before authentication", () => {
  assert.equal(vibeCodingBleContract.serviceUuid, "7d2ea28a-f7bd-485a-bd9d-92ad6ecfe93e");
  assert.equal(vibeCodingBleContract.protocolVersion, 2);
  assert.equal(vibeCodingBleContract.maximumRecordBytes,
    vibeCodingBleContract.maximumMessageBytes + 40);
  assert.ok(vibeCodingBleContract.maximumHandshakeBytes < 256);
});

test("the advertised name is derived from the pairing key, not from the hardware address", () => {
  const key = new Uint8Array(32).fill(0x5a);
  // Shared with the firmware host fixture.
  assert.equal(expectedBleDeviceName(key), "VibeCoding-DBBFAC");
  // The native helpers accept exactly this shape as their expected-name argument.
  assert.match(expectedBleDeviceName(key), /^VibeCoding-[0-9A-F]{6}$/u);
  assert.notEqual(expectedBleDeviceName(new Uint8Array(32).fill(0x5b)), expectedBleDeviceName(key));
  // A device id is not a key: passing one must fail loudly, not fall back to the old name.
  assert.throws(() => expectedBleDeviceName("stopwatch-020000000001" as never), /32 non-zero bytes/);
  assert.throws(() => expectedBleDeviceName(new Uint8Array(32)), /32 non-zero bytes/);
});

test("the retired MAC-derived name is still computable for diagnostics only", () => {
  assert.equal(legacyBleDeviceName("stopwatch-020000000001"), "VibeCoding-000001");
  assert.throws(() => legacyBleDeviceName("stopwatch-user-secret"), /Invalid/);
});
