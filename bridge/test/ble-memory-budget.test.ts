import assert from "node:assert/strict";
import test from "node:test";

import {
  BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
  parseIdfSizeDiram,
  reviewBleMemoryBudget,
} from "../src/firmware/ble-memory-budget.ts";

function report(used: number, free: number): object {
  return { version: "1.1", layout: [{ name: "DIRAM", total: used + free, used, free, parts: {} }] };
}

test("BLE offline budget parses one consistent IDF DIRAM region", () => {
  assert.deepEqual(parseIdfSizeDiram(report(200_000, 140_000)), {
    name: "DIRAM", total: 340_000, used: 200_000, free: 140_000,
  });
  assert.throws(() => parseIdfSizeDiram({ version: "1.1", layout: [] }), /exactly one/u);
  assert.throws(() => parseIdfSizeDiram({
    version: "1.1", layout: [{ name: "DIRAM", total: 10, used: 8, free: 1 }],
  }), /Inconsistent/u);
});

test("BLE offline budget requires a stable no-start image and a retained probe path", () => {
  const stableDiram = parseIdfSizeDiram(report(200_000, 140_000));
  const probeDiram = parseIdfSizeDiram(report(210_000, 130_000));
  assert.deepEqual(reviewBleMemoryBudget({
    stableDiram, probeDiram, stableBleStartLinked: false, probeBleStartLinked: true,
  }), {
    passed: true,
    requiredProbeFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
    staticDiramDeltaBytes: 10_000,
    staticDiramFreeAfterProbeBytes: 130_000,
    violations: [],
  });
  assert.equal(reviewBleMemoryBudget({
    stableDiram, probeDiram, stableBleStartLinked: true, probeBleStartLinked: false,
  }).passed, false);
});

test("BLE offline budget fails closed when the post-link static reserve is insufficient", () => {
  const review = reviewBleMemoryBudget({
    stableDiram: parseIdfSizeDiram(report(200_000, 140_000)),
    probeDiram: parseIdfSizeDiram(report(230_000, 110_000)),
    stableBleStartLinked: false,
    probeBleStartLinked: true,
  });
  assert.equal(review.passed, false);
  assert.match(review.violations.join("\n"), /below required/u);
});
