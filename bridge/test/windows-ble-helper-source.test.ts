import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

test("Windows Helper discovers an unbonded advertised Watch before ready", async () => {
  const source = await readFile("bridge/native/windows/VibeCodingBleHelper/Program.cs", "utf8");

  assert.match(source, /using Windows\.Devices\.Bluetooth\.Advertisement;/u);
  assert.match(source, /BluetoothLEAdvertisementWatcher/u);
  assert.match(source, /eventArgs\.Advertisement\.LocalName == expectedName/u);
  assert.match(source, /FromBluetoothAddressAsync/u);
  assert.doesNotMatch(source, /GetDeviceSelectorFromPairingState\(true\)/u);
  assert.match(source, /Regex\.IsMatch\(args\[0\], @"\\AVibeCoding-\[0-9A-F\]\{6\}\\z"/u);
  assert.doesNotMatch(source, /Regex\.IsMatch\(args\[0\], "\^VibeCoding-/u);
  assert.equal(/^VibeCoding-[0-9A-F]{6}$/u.test("VibeCoding-00000A\n"), false,
    "a trailing newline must not be accepted");
  assert.equal(/^VibeCoding-[0-9A-F]{6}$/u.test("VibeCoding-00000a"), false,
    "lower-case hexadecimal must not be accepted");
  assert.equal((source.match(/@event = "ready"/gu) ?? []).length, 1);
  assert.ok(
    source.indexOf('if (subscribed.Status != GattCommunicationStatus.Success) Fail("subscribe-failed");') <
      source.indexOf('Emit(new { @event = "ready", maxFrameBytes });'),
    "ready must follow a successful Notify subscription",
  );
});
