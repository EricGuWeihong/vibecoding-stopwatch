import assert from "node:assert/strict";
import test from "node:test";

import { canonicalizeBridgeJson } from "../src/protocol/bridge-envelope.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";

const generatedAt = "2026-08-21T04:00:00.000Z";

/**
 * The envelope carries `payloadLength` and the device recomputes it by
 * canonicalizing the payload with ArduinoJson. A number JavaScript prints as
 * 0.08999999999999997 and ArduinoJson prints as 0.09 makes the two disagree by
 * 15 bytes, so the device rejects the envelope outright - every snapshot, on
 * both transports. The ratio therefore has to be quantised before it is sent.
 */
test("projected quota ratios never carry more digits than the device can reproduce", () => {
  const snapshot = projectWatchDataSnapshot({
    generatedAt,
    sessions: [],
    tasks: [],
    quotas: {
      claude: {
        // Exactly what 1 - 0.91 produces, and what the live endpoint returned.
        left: { mode: "remaining", label: "5H", valueText: "9% LEFT", remainingRatio: 1 - 0.91 },
        right: { mode: "remaining", label: "WEEK", valueText: "39% LEFT", remainingRatio: 1 - 0.61 },
      },
    },
  });

  const canonical = canonicalizeBridgeJson(snapshot);
  const longNumbers = canonical.match(/-?\d+\.\d{4,}/gu) ?? [];

  assert.deepEqual(longNumbers, [],
    `canonical payload carries numbers the device will re-serialise differently: ${longNumbers.join(", ")}`);
});

test("quantising a quota ratio keeps the value the arc actually draws", () => {
  const snapshot = projectWatchDataSnapshot({
    generatedAt,
    sessions: [],
    tasks: [],
    quotas: {
      claude: {
        left: { mode: "remaining", label: "5H", valueText: "9% LEFT", remainingRatio: 1 - 0.91 },
        right: { mode: "remaining", label: "WEEK", valueText: "39% LEFT", remainingRatio: 0.39 },
      },
    },
  });

  const claude = snapshot.providers.claude;
  assert.equal(claude?.leftQuota.mode, "remaining");
  assert.equal(claude?.leftQuota.mode === "remaining" ? claude.leftQuota.remainingRatio : null, 0.09);
  assert.equal(claude?.rightQuota.mode === "remaining" ? claude.rightQuota.remainingRatio : null, 0.39);
});
