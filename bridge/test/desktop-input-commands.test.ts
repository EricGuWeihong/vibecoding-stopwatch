import assert from "node:assert/strict";
import test from "node:test";

import {
  BRIDGE_PROTOCOL_VERSION,
  isMutatingWatchCommand,
  isWatchCommand,
} from "../src/protocol/watch-command.ts";

const base = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "cmd-1",
  createdAt: new Date().toISOString(),
  target: { hostId: "mac", provider: "claude", sessionId: "s-1", leaseEpoch: 7 },
};

test("the two desktop input follow-ups are accepted commands", () => {
  assert.ok(isWatchCommand({ ...base, action: "desktop.input.clear" }));
  assert.ok(isWatchCommand({ ...base, action: "desktop.input.submit" }));
});

test("both change the desktop, so both are treated as mutating", () => {
  // Submitting presses Return in someone's editor and clearing destroys what is
  // in the field; neither may bypass the lease and replay rules that focus does.
  assert.ok(isMutatingWatchCommand({ ...base, action: "desktop.input.submit" }));
  assert.ok(isMutatingWatchCommand({ ...base, action: "desktop.input.clear" }));
});

test("a follow-up may name the dictation it belongs to, as bounded text", () => {
  // The Watch names the voice session whose draft the wearer was looking at, so
  // a follow-up that arrives late cannot act on the next draft in that window.
  assert.ok(isWatchCommand({ ...base, action: "desktop.input.submit", voiceSessionId: "voice-1700000000-1" }));
  assert.ok(isWatchCommand({ ...base, action: "desktop.input.clear", voiceSessionId: "v" }));
  assert.ok(!isWatchCommand({ ...base, action: "desktop.input.submit", voiceSessionId: "" }));
  assert.ok(!isWatchCommand({ ...base, action: "desktop.input.submit", voiceSessionId: "x".repeat(65) }));
  assert.ok(!isWatchCommand({ ...base, action: "desktop.input.clear", voiceSessionId: "line\nbreak" }));
  assert.ok(!isWatchCommand({ ...base, action: "desktop.input.clear", voiceSessionId: 7 }));
});

test("an unknown desktop action is still refused", () => {
  assert.ok(!isWatchCommand({ ...base, action: "desktop.input.explode" }));
});

import { lastDeliveryTest } from "../src/input/active-window-adapter.ts";

// Counted in grapheme clusters, because that is what one Delete keypress removes.
// Counting UTF-16 units would leave half of every emoji behind, and counting
// code points would leave the pieces of a combined one.
test("a delivery is measured in the units a Delete keypress removes", () => {
  assert.equal(lastDeliveryTest.measure("你好"), 2);
  assert.equal(lastDeliveryTest.measure("hi"), 2);
  assert.equal(lastDeliveryTest.measure("👍"), 1);
  assert.equal(lastDeliveryTest.measure("👨‍👩‍👧"), 1);
  assert.equal(lastDeliveryTest.measure("é"), 1);
  assert.equal(lastDeliveryTest.measure(""), 0);
});
