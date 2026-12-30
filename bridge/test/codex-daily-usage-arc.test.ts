import assert from "node:assert/strict";
import test from "node:test";

import { projectDailyUsageLevels, DAILY_USAGE_DAYS, DAILY_USAGE_MAX_LEVEL }
  from "../src/providers/codex/daily-usage.ts";

const sampledAt = "2026-08-21T07:00:00.000Z";

test("daily usage covers the seven whole days ending yesterday, oldest first", () => {
  const levels = projectDailyUsageLevels([
    { startDate: "2026-08-14", tokens: 21_553_608 },
    { startDate: "2026-08-16", tokens: 625_809 },
    { startDate: "2026-08-20", tokens: 117_753 },
  ], sampledAt);

  assert.equal(levels.length, DAILY_USAGE_DAYS);
  // 08-14 .. 08-20; today (08-21) is excluded because its bucket only appears late.
  assert.ok(levels[0]! > 0, "08-14 had usage");
  assert.equal(levels[1], 0, "08-15 had none");
  assert.ok(levels[2]! > 0, "08-16 had usage");
  assert.equal(levels[3], 0, "08-17 absent from input");
  assert.ok(levels[6]! > 0, "08-20 is the last segment");
});

test("a day with no usage stays at level zero so the rail shows through", () => {
  const levels = projectDailyUsageLevels([], sampledAt);
  assert.deepEqual([...levels], Array.from({ length: DAILY_USAGE_DAYS }, () => 0));
});

// 117K against 180M is three orders of magnitude. On a linear ramp every quiet
// day collapses into the lightest step and the week reads as one busy day; the
// log ramp keeps them apart.
test("levels are spread on a log ramp, not a linear one", () => {
  const levels = projectDailyUsageLevels([
    { startDate: "2026-08-14", tokens: 180_065_622 },
    { startDate: "2026-08-15", tokens: 1_923_649 },
    { startDate: "2026-08-16", tokens: 117_753 },
  ], sampledAt);

  assert.equal(levels[0], DAILY_USAGE_MAX_LEVEL, "the busiest day is the darkest");
  assert.ok(levels[1]! > 0 && levels[1]! < DAILY_USAGE_MAX_LEVEL, `mid day got ${levels[1]}`);
  assert.ok(levels[2]! > 0, "the quietest day is still visible");
  assert.ok(levels[1]! > levels[2]!, "more tokens must never be lighter");
});

test("levels never exceed the ramp the device knows how to draw", () => {
  const levels = projectDailyUsageLevels(
    Array.from({ length: 7 }, (_, index) => ({
      startDate: `2026-08-${String(14 + index).padStart(2, "0")}`,
      tokens: 10 ** (index + 3),
    })), sampledAt);

  for (const level of levels) {
    assert.ok(Number.isInteger(level) && level >= 0 && level <= DAILY_USAGE_MAX_LEVEL,
      `level out of range: ${level}`);
  }
});

// --- projection into the right rail -------------------------------------

import { readCodexAccountUsage } from "../src/providers/codex/account-usage.ts";

const limits = {
  rateLimits: { primary: { usedPercent: 1, windowDurationMins: 10080, resetsAt: 1787837620 }, secondary: null },
  rateLimitsByLimitId: null,
  rateLimitResetCredits: { availableCount: 0, credits: [] },
};
const usage = {
  dailyUsageBuckets: [
    { startDate: "2026-08-14", tokens: 21_553_608 },
    { startDate: "2026-08-20", tokens: 117_753 },
  ],
};

function client(over: Record<string, unknown> = {}) {
  return {
    request: async <T>(method: string): Promise<T> =>
      ({ "account/rateLimits/read": { ...limits, ...over }, "account/usage/read": usage }[method] as T),
  };
}

// Codex exposes exactly one rate-limit window on this plan - `secondary` is
// null - so the right rail was showing a cumulative token counter that only
// ever grew. It now carries the week's shape instead.
test("the right rail projects seven daily shades, the month total and the reset credits", async () => {
  const projection = await readCodexAccountUsage(client(), sampledAt);

  assert.equal(projection.right.mode, "daily");
  if (projection.right.mode !== "daily") return;
  assert.equal(projection.right.levels.length, DAILY_USAGE_DAYS);
  assert.equal(projection.right.levels[6], DAILY_USAGE_MAX_LEVEL - 2, "08-20 is two decades below the peak");
  assert.equal(projection.right.levels[0], DAILY_USAGE_MAX_LEVEL, "08-14 is the busiest day");
  assert.match(projection.right.valueText, /TOKENS$/u);
  assert.equal(projection.right.detailText, "0 RESETS");
});

test("reset credits are reported when the account actually has some", async () => {
  const projection = await readCodexAccountUsage(
    client({ rateLimitResetCredits: { availableCount: 3, credits: [] } }), sampledAt);
  assert.equal(projection.right.mode === "daily" ? projection.right.detailText : null, "3 RESETS");
});

// The left rail is the one real quota Codex reports; it must not be disturbed.
test("the weekly window keeps its own rail untouched", async () => {
  const projection = await readCodexAccountUsage(client(), sampledAt);
  assert.equal(projection.left.mode, "remaining");
  assert.equal(projection.left.label, "WEEK");
});
