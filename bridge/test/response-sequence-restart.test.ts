import assert from "node:assert/strict";
import test from "node:test";

import { initialResponseSequence } from "../src/service/watch-exchange-service.ts";

/**
 * The Watch rejects a response whose sequence is not above the highest it has
 * already seen, and reports that rejection as AUTH ERROR - which is sticky.
 * Restarting the Bridge therefore locked the device out until it rebooted,
 * because the counter restarted at 1 while the device still held the old high
 * water mark.
 */
test("a restart starts above the previous run", () => {
  const first = initialResponseSequence(() => 1_700_000_000_000);
  const later = initialResponseSequence(() => 1_700_000_060_000);
  assert.ok(later > first, `${later} must exceed ${first}`);
});

test("the seed fits the 32-bit sequence field", () => {
  const now = initialResponseSequence(() => Date.now());
  assert.ok(Number.isSafeInteger(now));
  assert.ok(now > 0 && now <= 0xffff_ffff, `${now} must fit in uint32`);
});

test("two restarts inside the same second repeat the seed", () => {
  // Documented limit: a restart faster than one second reuses the value, so the
  // device would reject the first response of the new run. It recovers on the
  // next second, unlike the old behaviour which never recovered at all.
  const a = initialResponseSequence(() => 1_700_000_000_000);
  const b = initialResponseSequence(() => 1_700_000_000_999);
  assert.equal(a, b);
});

test("the seed leaves room for a long-running session to keep incrementing", () => {
  // A session emitting one response per second for a week must not overflow.
  const seed = initialResponseSequence(() => Date.now());
  assert.ok(0xffff_ffff - seed > 7 * 24 * 60 * 60, "not enough headroom for a week");
});
