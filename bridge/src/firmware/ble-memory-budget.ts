export const BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES = 0x9800;
export const BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES = 8 * 1024;
export const BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES = 64 * 1024;
export const BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES = BLE_CONTROLLER_OBSERVED_CONTIGUOUS_BYTES +
  BLE_CONTROLLER_CONTIGUOUS_SAFETY_BYTES + BLE_RUNTIME_MINIMUM_FREE_INTERNAL_BYTES;

export interface IdfSizeMemoryRegion {
  readonly name: string;
  readonly total: number;
  readonly used: number;
  readonly free: number;
}

export interface BleMemoryBudgetFacts {
  readonly stableDiram: IdfSizeMemoryRegion;
  readonly probeDiram: IdfSizeMemoryRegion;
  readonly stableBleStartLinked: boolean;
  readonly probeBleStartLinked: boolean;
}

export interface BleMemoryBudgetReview {
  readonly passed: boolean;
  readonly requiredProbeFreeBytes: number;
  readonly staticDiramDeltaBytes: number;
  readonly staticDiramFreeAfterProbeBytes: number;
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

export function reviewBleMemoryBudget(facts: BleMemoryBudgetFacts): BleMemoryBudgetReview {
  const violations: string[] = [];
  if (facts.stableBleStartLinked) violations.push("stable firmware links the BLE start path");
  if (!facts.probeBleStartLinked) violations.push("offline probe did not retain the BLE start path");
  if (facts.stableDiram.total !== facts.probeDiram.total) violations.push("stable and probe DIRAM totals differ");
  const staticDiramDeltaBytes = facts.probeDiram.used - facts.stableDiram.used;
  if (staticDiramDeltaBytes < 0) violations.push("BLE probe unexpectedly reduces static DIRAM use");
  if (facts.probeDiram.free < BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES) {
    violations.push(`probe DIRAM free ${facts.probeDiram.free} is below required ${BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES}`);
  }
  return {
    passed: violations.length === 0,
    requiredProbeFreeBytes: BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES,
    staticDiramDeltaBytes,
    staticDiramFreeAfterProbeBytes: facts.probeDiram.free,
    violations,
  };
}
