import assert from "node:assert/strict";
import test from "node:test";

import {
  projectRateLimitWindow,
  rateLimitWindowLabel,
  readCodexAccountUsage,
} from "../src/providers/codex/account-usage.ts";

test("Codex rate-limit windows retain official duration instead of inventing week/month labels", () => {
  assert.equal(rateLimitWindowLabel(300), "5H");
  assert.equal(rateLimitWindowLabel(10_080), "WEEK");
  assert.equal(rateLimitWindowLabel(43_200), "MONTH");
  assert.deepEqual(projectRateLimitWindow({ usedPercent: 67, windowDurationMins: 10_080, resetsAt: null }, "2026-08-11T12:00:00Z"), {
    mode: "remaining",
    label: "WEEK",
    remainingRatio: 0.33,
    valueText: "33% LEFT",
    sampledAt: "2026-08-11T12:00:00Z",
  });
});

test("Codex account projection prefers the codex bucket and uses both subscription windows", async () => {
  const projection = await readCodexAccountUsage({
    async request(method) {
      if (method === "account/rateLimits/read") return {
        rateLimits: { primary: null, secondary: null },
        rateLimitsByLimitId: {
          codex: {
            primary: { usedPercent: 12.4, windowDurationMins: 300, resetsAt: null },
            secondary: { usedPercent: 41.6, windowDurationMins: 10_080, resetsAt: null },
          },
        },
      } as never;
      return { dailyUsageBuckets: [] } as never;
    },
  }, "2026-08-11T12:00:00Z");
  assert.equal(projection.left.label, "5H");
  assert.equal(projection.left.valueText, "88% LEFT");
  assert.equal(projection.right.label, "WEEK");
  assert.equal(projection.right.valueText, "58% LEFT");
});

// Codex reports one rate-limit window, so there is no second quota for this
// rail. It used to carry a cumulative token counter that only ever grew; it now
// carries the week's daily shape, keeping the month total as its figure.
test("Codex account projection falls back to the daily usage rail when no second limit exists", async () => {
  const projection = await readCodexAccountUsage({
    async request(method) {
      if (method === "account/rateLimits/read") return {
        rateLimits: {
          primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null },
          secondary: null,
        },
        rateLimitsByLimitId: null,
      } as never;
      return {
        dailyUsageBuckets: [
          { startDate: "2026-08-01", tokens: 1_250_000 },
          { startDate: "2026-07-31", tokens: 999_000 },
        ],
      } as never;
    },
  }, "2026-08-11T12:00:00Z");
  assert.equal(projection.right.mode, "daily");
  assert.equal(projection.right.label, "7 DAYS");
  // The month total survives as the rail's figure.
  assert.equal(projection.right.valueText, "1.3M TOKENS");
  // No rateLimitResetCredits in this response: absent means none, not unknown.
  assert.equal(projection.right.mode === "daily" ? projection.right.detailText : null, "0 RESETS");
  assert.equal(projection.right.mode === "daily" ? projection.right.levels.length : 0, 7);
});
