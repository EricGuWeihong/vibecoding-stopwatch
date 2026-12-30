// The same three constants as the firmware's runtime gate
// (main/apps/app_vibe_coding/watch_bridge_ble_gate.h); ble-memory-budget.test.ts
// parses that header and fails if they drift apart. The contiguous figure comes
// from the author's device; see the header for the release check it implies.
export const BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES = 0x5800;
export const BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES = 8 * 1024;
export const BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES = 64 * 1024;
/** The largest free internal block the runtime gate requires before start(). */
export const BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES = BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES +
  BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES;
export const BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES = BLE_RUNTIME_REQUIRED_LARGEST_BLOCK_BYTES +
  BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES;

export interface IdfSizeMemoryRegion {
  readonly name: string;
  readonly total: number;
  readonly used: number;
  readonly free: number;
}

/**
 * Static facts of the two builds: the standard firmware (BLE runtime linked)
 * and the no-BLE developer baseline it is compared against.
 */
export interface BleMemoryBudgetFacts {
  readonly baselineDiram: IdfSizeMemoryRegion;
  readonly standardDiram: IdfSizeMemoryRegion;
  readonly baselineBleStartLinked: boolean;
  readonly standardBleStartLinked: boolean;
}

export interface BleMemoryBudgetReview {
  readonly passed: boolean;
  readonly requiredStandardFreeBytes: number;
  readonly staticDiramDeltaBytes: number;
  readonly standardDiramFreeBytes: number;
  readonly violations: readonly string[];
}

function boundedInteger(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0 || Number(value) > 16 * 1024 * 1024) {
    throw new Error(`Invalid ${name}`);
  }
  return Number(value);
}

export function parseIdfSizeDiram(value: unknown): IdfSizeMemoryRegion {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid IDF size report");
  const report = value as Record<string, unknown>;
  if (report.version !== "1.1" || !Array.isArray(report.layout)) throw new Error("Invalid IDF size report fields");
  const candidates = report.layout.filter((entry) => entry && typeof entry === "object" &&
    !Array.isArray(entry) && (entry as Record<string, unknown>).name === "DIRAM");
  if (candidates.length !== 1) throw new Error("IDF size report must contain exactly one DIRAM region");
  const region = candidates[0] as Record<string, unknown>;
  const parsed = {
    name: "DIRAM",
    total: boundedInteger(region.total, "DIRAM total"),
    used: boundedInteger(region.used, "DIRAM used"),
    free: boundedInteger(region.free, "DIRAM free"),
  };
  if (parsed.used + parsed.free !== parsed.total) throw new Error("Inconsistent DIRAM totals");
  return parsed;
}

/**
 * Static checks only. Runtime fragmentation - the largest free block at the
 * moment BLE starts - cannot be predicted from a link map; it is only visible in
 * the watch's own "BLE runtime gate" log.
 */
export function reviewBleMemoryBudget(facts: BleMemoryBudgetFacts): BleMemoryBudgetReview {
  const violations: string[] = [];
  if (facts.baselineBleStartLinked) violations.push("no-BLE baseline links the BLE start path");
  if (!facts.standardBleStartLinked) violations.push("standard firmware does not link the BLE start path");
  if (facts.baselineDiram.total !== facts.standardDiram.total) violations.push("baseline and standard DIRAM totals differ");
  const staticDiramDeltaBytes = facts.standardDiram.used - facts.baselineDiram.used;
  if (staticDiramDeltaBytes < 0) violations.push("BLE runtime unexpectedly reduces static DIRAM use");
  if (facts.standardDiram.free < BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES) {
    violations.push(`standard DIRAM free ${facts.standardDiram.free} is below required ${BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES}`);
  }
  return {
    passed: violations.length === 0,
    requiredStandardFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
    staticDiramDeltaBytes,
    standardDiramFreeBytes: facts.standardDiram.free,
    violations,
  };
}
