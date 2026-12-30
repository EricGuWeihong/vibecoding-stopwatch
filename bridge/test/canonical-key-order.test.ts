import assert from "node:assert/strict";
import test from "node:test";

import { canonicalizeBridgeJson } from "../src/protocol/bridge-envelope.ts";

/**
 * The firmware canonicalises with strcmp (byte order). Sorting with
 * localeCompare here disagrees whenever two keys share a prefix and then differ
 * in case, which silently produces a different canonical form on each side -
 * and therefore a different payloadLength and HMAC. Observed live as
 * `authentication_failed` after adding deviceCaptureStatus/deviceCapturedBytes.
 */
test("keys are ordered by byte value, matching the firmware", () => {
  const canonical = canonicalizeBridgeJson({
    deviceCapturedBytes: 0,
    deviceCaptureStatus: 1,
  });
  // 'S' (0x53) sorts before 'd' (0x64); localeCompare would invert this.
  assert.equal(canonical, '{"deviceCaptureStatus":1,"deviceCapturedBytes":0}');
});

test("uppercase keys sort before lowercase ones at the same position", () => {
  const canonical = canonicalizeBridgeJson({ aa: 1, aB: 2, ab: 3, aA: 4 });
  assert.equal(canonical, '{"aA":4,"aB":2,"aa":1,"ab":3}');
});

test("plain lowercase keys are unaffected", () => {
  const canonical = canonicalizeBridgeJson({ type: "x", reason: "y", sessionId: "z" });
  assert.equal(canonical, '{"reason":"y","sessionId":"z","type":"x"}');
});

test("nested objects use the same ordering", () => {
  const canonical = canonicalizeBridgeJson({ outer: { deviceCapturedBytes: 0, deviceCaptureStatus: 1 } });
  assert.equal(canonical, '{"outer":{"deviceCaptureStatus":1,"deviceCapturedBytes":0}}');
});
