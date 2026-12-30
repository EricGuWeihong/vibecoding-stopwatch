import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES,
  BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES,
  BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
  BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES,
  BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES,
  parseIdfSizeDiram,
  reviewBleMemoryBudget,
} from "../src/firmware/ble-memory-budget.ts";
import { bleRuntimeCacheValue } from "../src/firmware/review-ble-memory.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function report(used: number, free: number): object {
  return { version: "1.1", layout: [{ name: "DIRAM", total: used + free, used, free, parts: {} }] };
}

/** Evaluates `0x5800`, `8 * 1024` and `22528` style constant expressions from the header. */
function headerConstant(source: string, name: string): number {
  const match = new RegExp(`inline constexpr std::size_t ${name} = ([^;]+);`, "u").exec(source);
  assert.ok(match, `${name} is missing from watch_bridge_ble_gate.h`);
  const factors = match[1]!.trim().split(/\s*\*\s*/u);
  assert.ok(factors.every((factor) => /^(?:0x[0-9a-f]+|\d+)$/iu.test(factor)), `${name} = ${match[1]}`);
  return factors.reduce((product, factor) => product * Number(factor), 1);
}

test("Bridge BLE memory constants equal the firmware runtime gate", async () => {
  const header = await readFile(resolve(ROOT,
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_ble_gate.h"), "utf8");
  assert.equal(headerConstant(header, "kBleControllerObservedContiguousBytes"), BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES);
  assert.equal(headerConstant(header, "kBleControllerContiguousSafetyBytes"), BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES);
  assert.equal(headerConstant(header, "kBleRuntimeMinimumFreeInternalBytes"), BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES);
  // The firmware gate compares the largest block with the sum of the first two.
  const gate = await readFile(resolve(ROOT,
    "firmware/vibecoding-stopwatch/main/apps/app_vibe_coding/watch_bridge_ble_gate.cpp"), "utf8");
  assert.match(gate, /largest_internal_block <\s*kBleControllerObservedContiguousBytes \+ kBleControllerContiguousSafetyBytes/u);
  assert.match(gate, /free_internal_bytes < kBleRuntimeMinimumFreeInternalBytes/u);
  assert.equal(BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES, 0x5800 + 8 * 1024);
});

test("BLE runtime cache value is read from the build directory's CMakeCache", () => {
  assert.equal(bleRuntimeCacheValue("A:BOOL=1\nVIBECODING_BLE_RUNTIME:BOOL=ON\n"), "ON");
  assert.equal(bleRuntimeCacheValue("VIBECODING_BLE_RUNTIME:BOOL=OFF\r\n"), "OFF");
  // Only this exact option counts; a similarly named leftover says nothing about BLE.
  assert.equal(bleRuntimeCacheValue("VIBECODING_BLE_RUNTIME_OLD:BOOL=ON\n"), null);
  assert.equal(bleRuntimeCacheValue("VIBECODING_BLE_RUNTIME:UNINITIALIZED=ON\n"), null);
});

test("BLE offline budget parses one consistent IDF DIRAM region", () => {
  assert.deepEqual(parseIdfSizeDiram(report(200_000, 140_000)), {
    name: "DIRAM", total: 340_000, used: 200_000, free: 140_000,
  });
  assert.throws(() => parseIdfSizeDiram({ version: "1.1", layout: [] }), /exactly one/u);
  assert.throws(() => parseIdfSizeDiram({
    version: "1.1", layout: [{ name: "DIRAM", total: 10, used: 8, free: 1 }],
  }), /Inconsistent/u);
});

test("BLE offline budget requires a no-start baseline and a standard image that links BLE", () => {
  const baselineDiram = parseIdfSizeDiram(report(200_000, 140_000));
  const standardDiram = parseIdfSizeDiram(report(210_000, 130_000));
  assert.deepEqual(reviewBleMemoryBudget({
    baselineDiram, standardDiram, baselineBleStartLinked: false, standardBleStartLinked: true,
  }), {
    passed: true,
    requiredStandardFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
    staticDiramDeltaBytes: 10_000,
    standardDiramFreeBytes: 130_000,
    violations: [],
  });
  assert.deepEqual(reviewBleMemoryBudget({
    baselineDiram, standardDiram, baselineBleStartLinked: true, standardBleStartLinked: false,
  }).violations, [
    "no-BLE baseline links the BLE start path", "standard firmware does not link the BLE start path",
  ]);
});

test("BLE offline budget fails closed when the post-link static reserve is insufficient", () => {
  const review = reviewBleMemoryBudget({
    baselineDiram: parseIdfSizeDiram(report(200_000, 140_000)),
    standardDiram: parseIdfSizeDiram(report(250_000, 90_000)),
    baselineBleStartLinked: false,
    standardBleStartLinked: true,
  });
  assert.equal(review.passed, false);
  assert.match(review.violations.join("\n"), /below required/u);
});
