import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

test("macOS BLE helper retains its CoreBluetooth delegate for the run-loop lifetime", async () => {
  const source = await readFile(resolve("bridge/native/macos/VibeCodingBleHelper.swift"), "utf8");
  assert.match(source, /static var helper: BleHelper\?/u);
  assert.match(source, /helper = BleHelper\(expectedName: expectedName\)/u);
  assert.doesNotMatch(source, /_ = BleHelper\(expectedName: expectedName\)/u);
});
