import assert from "node:assert/strict";
import test from "node:test";

import { parseResetInstant, projectQuotaReset, resetInstantFromSeconds } from "../src/ui/quota-reset.ts";

const NOW = Date.parse("2026-08-14T10:00:00Z");

test("reset instants accept ISO, epoch milliseconds and epoch seconds", () => {
  assert.equal(parseResetInstant("2026-08-14T18:47:00.000Z"), Date.parse("2026-08-14T18:47:00Z"));
  assert.equal(parseResetInstant(1_786_800_000_000), 1_786_800_000_000);
  assert.equal(parseResetInstant(1_786_800_000), 1_786_800_000_000);
  for (const rejected of [null, undefined, "", "not-a-date", 0, -1, Number.NaN, {}, 12]) {
    assert.equal(parseResetInstant(rejected), null, `expected ${String(rejected)} to be rejected`);
  }
});

test("relative countdowns become instants only inside a plausible window", () => {
  assert.equal(resetInstantFromSeconds(3600, NOW), NOW + 3_600_000);
  assert.equal(resetInstantFromSeconds(0, NOW), NOW);
  assert.equal(resetInstantFromSeconds(-1, NOW), null);
  assert.equal(resetInstantFromSeconds(500 * 24 * 60 * 60, NOW), null);
  assert.equal(resetInstantFromSeconds("3600", NOW), null);
});

test("reset text is precomputed for the device at three granularities", () => {
  assert.deepEqual(projectQuotaReset(NOW + 42 * 60_000, NOW).resetText, "RESETS IN 42M");
  const sameDay = projectQuotaReset(NOW + 5 * 3_600_000, NOW);
  assert.match(String(sameDay.resetText), /^RESETS \d{2}:\d{2}$/u);
  const nextWeek = projectQuotaReset(NOW + 3 * 24 * 3_600_000, NOW);
  assert.match(String(nextWeek.resetText), /^RESETS [A-Z]{3} \d{1,2}$/u);
  for (const arc of [sameDay, nextWeek]) {
    assert.ok(String(arc.resetText).length <= 24);
    assert.ok(Number.isFinite(Date.parse(String(arc.resetsAt))));
  }
});

test("an absent, elapsed or absurd reset produces no fields at all", () => {
  assert.deepEqual(projectQuotaReset(null, NOW), {});
  assert.deepEqual(projectQuotaReset(undefined, NOW), {});
  assert.deepEqual(projectQuotaReset(NOW - 1, NOW), {});
  assert.deepEqual(projectQuotaReset(NOW, NOW), {});
  assert.deepEqual(projectQuotaReset(NOW + 500 * 24 * 3_600_000, NOW), {});
});
