import assert from "node:assert/strict";
import test from "node:test";

import { bleTransportEnabled } from "../src/runtime/optional-ble-transport.ts";

test("BLE is on by default so a configured helper keeps working", () => {
  assert.equal(bleTransportEnabled({}), true);
  assert.equal(bleTransportEnabled({ VIBECODING_BLE: "on" }), true);
  assert.equal(bleTransportEnabled({ VIBECODING_BLE: "1" }), true);
});

test("BLE can be turned off without deleting the pairing configuration", () => {
  // Deleting ble-helper.json was previously the only way to stop the helper
  // from launching, which also discards its pinned executable hash.
  for (const value of ["off", "0", "false", "OFF", "False", " off "]) {
    assert.equal(bleTransportEnabled({ VIBECODING_BLE: value }), false, value);
  }
});

test("an unrecognised value leaves BLE on rather than silently disabling it", () => {
  assert.equal(bleTransportEnabled({ VIBECODING_BLE: "maybe" }), true);
  assert.equal(bleTransportEnabled({ VIBECODING_BLE: "" }), true);
});
