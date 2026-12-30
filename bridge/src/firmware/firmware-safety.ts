import { createHash } from "node:crypto";
import { basename, isAbsolute } from "node:path";

import { BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES } from "./ble-memory-budget.ts";
import { gateScopeRecordViolations, hasGateScopeRecordTypes, type GateScope, type GateScopeRecord } from "./gate-scope.ts";

export const STOPWATCH_APP_OFFSET = 0x20000;
export const STOPWATCH_APP_PARTITION_BYTES = 0x4f0000;
export const MINIMUM_APP_RESERVE_BYTES = 512 * 1024;
// No device identity is compiled in. A write is bound to one physical watch by
// three independent facts that must agree: the operator's explicit
// --expected-mac, the MAC recorded in a fresh full-Flash backup of that watch,
// and the MAC the connected ESP32-S3 reports before anything is written.
export const BANNED_FIRMWARE_SHA256 = new Set([
  "153b33df473f9cbbcef1c79aab7f71aaca5cd1cd9988f9a110c85c26028d15a5",
  "dee199f1f5b94a8207482ca8f2e0e27f6bde9e43dddbc2343eedfa868b5c5889",
]);

export interface FirmwareCandidateFacts {
  readonly projectName: string;
  readonly target: string;
  readonly appOffset: number;
  readonly appPartitionBytes: number;
  readonly binaryBytes: number;
  readonly binarySha256: string;
  readonly binaryMtimeMs: number;
  readonly newestSourceMtimeMs: number;
  readonly bleStartLinked: boolean;
  readonly bleMemoryTelemetryLinked: boolean;
  readonly audioInputReadCallsites: number;
  readonly automatedTests: number;
  readonly automatedTestsPassed: boolean;
  readonly hostFixtures: number;
  readonly hostFixturesPassed: boolean;
  readonly buildPassed: boolean;
  /** change scope may legitimately run zero tests or fixtures; full and feature may not. */
  readonly testScope: GateScope;
}

export interface FirmwareCandidateReview {
  readonly passed: boolean;
  readonly violations: readonly string[];
  readonly reserveBytes: number;
}

export function normalizeEspMac(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/-/gu, ":");
  if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/u.test(normalized)) {
    throw new Error("Invalid ESP32 MAC address");
  }
  return normalized;
}

export function parseEspToolMac(output: string): string {
  const matches = [...output.matchAll(/^MAC:\s*([0-9a-f]{2}(?::[0-9a-f]{2}){5})\s*$/gimu)];
  if (matches.length < 1) throw new Error("Cannot identify exactly one ESP32 MAC");
  const first = normalizeEspMac(matches[0][1]);
  if (matches.some((match) => normalizeEspMac(match[1]) !== first)) {
    throw new Error("Cannot identify exactly one ESP32 MAC");
  }
  return first;
}

export function reviewStableFirmwareCandidate(facts: FirmwareCandidateFacts): FirmwareCandidateReview {
  const violations: string[] = [];
  const reserveBytes = facts.appPartitionBytes - facts.binaryBytes;
  if (facts.projectName !== "StopWatch-UserDemo") violations.push("unexpected-project");
  if (facts.target !== "esp32s3") violations.push("unexpected-target");
  if (facts.appOffset !== STOPWATCH_APP_OFFSET) violations.push("unexpected-app-offset");
  if (facts.appPartitionBytes !== STOPWATCH_APP_PARTITION_BYTES) violations.push("unexpected-app-partition");
  if (!Number.isSafeInteger(facts.binaryBytes) || facts.binaryBytes <= 0) violations.push("invalid-binary-size");
  if (reserveBytes < MINIMUM_APP_RESERVE_BYTES) violations.push("insufficient-app-reserve");
  if (!/^[0-9a-f]{64}$/u.test(facts.binarySha256)) violations.push("invalid-binary-sha256");
  if (facts.binaryMtimeMs < facts.newestSourceMtimeMs) violations.push("stale-build-artifact");
  // Stable candidates must not contain a reachable BLE start path. BLE stays
  // behind a separate experimental memory/HIL gate until it passes on hardware.
  if (facts.bleStartLinked) violations.push("ble-start-linked-in-stable-candidate");
  if (!facts.bleMemoryTelemetryLinked) violations.push("ble-memory-telemetry-not-linked");
  if (facts.audioInputReadCallsites !== 1) violations.push("audio-input-not-single-owner");
  if (!facts.buildPassed) violations.push("firmware-build-failed");
  const minimum = facts.testScope === "change" ? 0 : 1;
  if (!facts.automatedTestsPassed || facts.automatedTests < minimum) violations.push("automated-tests-not-passed");
  if (!facts.hostFixturesPassed || facts.hostFixtures < minimum) violations.push("host-fixtures-not-passed");
  return { passed: violations.length === 0, violations, reserveBytes };
}

export interface ReviewedFirmwareManifest {
  readonly version: 3;
  readonly status: "passed";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly appOffset: number;
  readonly appPartitionBytes: number;
  readonly binaryPath: string;
  readonly binaryBytes: number;
  readonly binarySha256: string;
  readonly review: {
    readonly profile: "stable-no-ble-runtime";
    readonly automatedTests: number;
    readonly hostFixtures: number;
    readonly reserveBytes: number;
    readonly bleStaticDiramDeltaBytes: number;
    readonly bleProbeDiramFreeBytes: number;
    readonly bleRequiredDiramFreeBytes: number;
    readonly testScope: GateScope;
    readonly testBase: string | null;
    readonly selectedTestFiles: number;
    readonly selectedFixtures: number;
  };
}

export function validateReviewedManifest(
  value: unknown,
  now = new Date(),
): ReviewedFirmwareManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid firmware manifest");
  const manifest = value as Record<string, unknown>;
  const keys = Object.keys(manifest).sort().join(",");
  if (keys !== "appOffset,appPartitionBytes,binaryBytes,binaryPath,binarySha256,createdAt,expiresAt,review,status,version" ||
      manifest.version !== 3 || manifest.status !== "passed" || typeof manifest.createdAt !== "string" ||
      typeof manifest.expiresAt !== "string" ||
      typeof manifest.binaryPath !== "string" || typeof manifest.binarySha256 !== "string" ||
      typeof manifest.binaryBytes !== "number" || typeof manifest.appOffset !== "number" ||
      typeof manifest.appPartitionBytes !== "number" || !manifest.review || typeof manifest.review !== "object" ||
      Array.isArray(manifest.review)) {
    throw new Error("Invalid firmware manifest fields");
  }
  const review = manifest.review as Record<string, unknown>;
  if (Object.keys(review).sort().join(",") !== "automatedTests,bleProbeDiramFreeBytes,bleRequiredDiramFreeBytes,bleStaticDiramDeltaBytes,hostFixtures,profile,reserveBytes,selectedFixtures,selectedTestFiles,testBase,testScope" ||
      !hasGateScopeRecordTypes(review) ||
      review.profile !== "stable-no-ble-runtime" || typeof review.automatedTests !== "number" ||
      typeof review.hostFixtures !== "number" || typeof review.reserveBytes !== "number" ||
      typeof review.bleStaticDiramDeltaBytes !== "number" ||
      typeof review.bleProbeDiramFreeBytes !== "number" ||
      typeof review.bleRequiredDiramFreeBytes !== "number") {
    throw new Error("Invalid firmware review fields");
  }
  if (!isAbsolute(manifest.binaryPath)) {
    throw new Error("Firmware manifest has an invalid binary path");
  }
  if (basename(manifest.binaryPath) !== `candidate-${manifest.binarySha256}.bin`) {
    throw new Error("Firmware manifest binary path is not content-addressed");
  }
  if (BANNED_FIRMWARE_SHA256.has(manifest.binarySha256)) {
    throw new Error("Firmware SHA-256 is permanently blocked by physical-device evidence");
  }
  if (manifest.appOffset !== STOPWATCH_APP_OFFSET || manifest.appPartitionBytes !== STOPWATCH_APP_PARTITION_BYTES ||
      !Number.isSafeInteger(manifest.binaryBytes) || manifest.binaryBytes <= 0 ||
      !/^[0-9a-f]{64}$/u.test(manifest.binarySha256) ||
      !Number.isSafeInteger(review.automatedTests) || !Number.isSafeInteger(review.hostFixtures) ||
      gateScopeRecordViolations(review as unknown as GateScopeRecord, review.automatedTests as number,
        review.hostFixtures as number).length > 0 ||
      review.reserveBytes < MINIMUM_APP_RESERVE_BYTES ||
      !Number.isSafeInteger(review.bleStaticDiramDeltaBytes) || review.bleStaticDiramDeltaBytes < 0 ||
      !Number.isSafeInteger(review.bleProbeDiramFreeBytes) ||
      !Number.isSafeInteger(review.bleRequiredDiramFreeBytes) ||
      review.bleRequiredDiramFreeBytes !== BLE_OFFLINE_REQUIRED_DIRAM_FREE_BYTES ||
      review.bleProbeDiramFreeBytes < review.bleRequiredDiramFreeBytes ||
      manifest.appPartitionBytes - manifest.binaryBytes !== review.reserveBytes) {
    throw new Error("Firmware manifest does not satisfy the stable gate");
  }
  const createdAt = Date.parse(manifest.createdAt);
  const expiresAt = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt) || createdAt > now.getTime() + 60_000 ||
      expiresAt <= now.getTime() || expiresAt - createdAt > 24 * 60 * 60 * 1000) {
    throw new Error("Firmware manifest is expired or has invalid timestamps");
  }
  return value as ReviewedFirmwareManifest;
}

type FirmwareBytesIdentity = Pick<ReviewedFirmwareManifest, "binaryBytes" | "binarySha256">;
type FirmwareFlashIdentity = Pick<ReviewedFirmwareManifest, "binarySha256">;
type FirmwareWriteIdentity = Pick<ReviewedFirmwareManifest, "appOffset" | "binaryPath">;

export function verifyFirmwareBytes(manifest: FirmwareBytesIdentity, bytes: Uint8Array): void {
  if (bytes.byteLength !== manifest.binaryBytes) throw new Error("Firmware size changed after review");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== manifest.binarySha256) throw new Error("Firmware SHA-256 changed after review");
}

export interface FlashRequest {
  readonly execute: boolean;
  readonly port?: string;
  readonly expectedMac?: string;
  readonly confirmSha256?: string;
}

export function parseFirmwareFlashArguments(argv: readonly string[]): FlashRequest {
  let execute = false;
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--execute") {
      if (execute) throw new Error("Duplicate --execute");
      execute = true;
      continue;
    }
    if (!["--port", "--expected-mac", "--confirm-sha256"].includes(argument) ||
        index + 1 >= argv.length || argv[index + 1].startsWith("--") || values.has(argument)) {
      throw new Error(`Invalid firmware flash argument ${argument}`);
    }
    values.set(argument, argv[++index]);
  }
  return {
    execute,
    port: values.get("--port"),
    expectedMac: values.get("--expected-mac"),
    confirmSha256: values.get("--confirm-sha256"),
  };
}

function sameMac(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  try {
    return normalizeEspMac(left) === normalizeEspMac(right);
  } catch {
    return false;
  }
}

// `backupMac` is the MAC recorded in the verified full-Flash backup manifest;
// `discoveredMac` is what the connected chip reports. Callers run this once
// before opening the serial port (passing the expected MAC as the discovered
// one) and again with the live MAC immediately before writing.
export function validateFlashRequest(
  request: FlashRequest,
  manifest: FirmwareFlashIdentity,
  backupMac?: string,
  discoveredMac?: string,
): "dry-run" | "execute" {
  if (!request.execute) return "dry-run";
  if (!request.port || !/^(?:\/dev\/cu\.usbmodem[\w.-]+|COM\d+)$/iu.test(request.port)) {
    throw new Error("Execution requires one explicit StopWatch USB port");
  }
  // sameMac(x, x) is false exactly when x is missing or not a valid MAC.
  if (!sameMac(request.expectedMac, request.expectedMac)) {
    throw new Error("Execution requires an explicit --expected-mac");
  }
  if (!sameMac(request.expectedMac, backupMac)) {
    throw new Error("Expected MAC does not match the full Flash backup target");
  }
  if (!sameMac(request.expectedMac, discoveredMac)) {
    throw new Error("Connected ESP32 does not match the expected MAC");
  }
  if (request.confirmSha256 !== manifest.binarySha256) {
    throw new Error("Execution requires the full reviewed SHA-256 confirmation");
  }
  return "execute";
}

export function buildReviewedWriteFlashArguments(
  manifest: FirmwareWriteIdentity,
  port: string,
): readonly string[] {
  if (!/^(?:\/dev\/cu\.usbmodem[\w.-]+|COM\d+)$/iu.test(port)) {
    throw new Error("Cannot build a write command for an unsupported port");
  }
  return [
    "-m", "esptool", "--chip", "esp32s3", "--port", port, "--baud", "460800",
    // Let esptool perform one bounded reset and then release USB immediately.
    // Runtime observation is a separate HIL step; the flash command must not
    // keep USB-Serial/JTAG open or perform a second reset through a monitor.
    "--after", "hard_reset", "write_flash", "--flash_mode", "dio", "--flash_freq", "80m",
    "--flash_size", "16MB", `0x${manifest.appOffset.toString(16)}`, manifest.binaryPath,
  ];
}

const REQUIRED_APPS = [
  "AlarmClock", "WatchFace", "Stopwatch", "Badge", "IMU", "Audio.FFT",
  "LuckyWheel", "Settings", "VibeCoding",
] as const;
const FATAL_LOG_PATTERNS = [
  /Guru Meditation Error/iu,
  /panic'ed/iu,
  /abort\(\) was called/iu,
  /watchdog/iu,
  /stack overflow/iu,
  /Malloc failed/iu,
  /BLE assert/iu,
  /Rebooting\.\.\./iu,
] as const;

export interface BootLogReview {
  readonly passed: boolean;
  readonly violations: readonly string[];
}

const BLE_MEMORY_CHECKPOINTS = ["hal_ready", "receiver_started", "native_apps_ready"] as const;
const BLE_MEMORY_GATES = new Set([
  "ready", "native_apps_not_ready", "wifi_already_started", "largest_block_insufficient",
  "free_internal_insufficient",
]);

function expectedBleMemoryGate(nativeApps: boolean, wifiStarted: boolean,
                               largestInternal: number, freeInternal: number): string {
  if (!nativeApps) return "native_apps_not_ready";
  if (wifiStarted) return "wifi_already_started";
  if (largestInternal < 0x9800 + 8 * 1024) return "largest_block_insufficient";
  if (freeInternal < 64 * 1024) return "free_internal_insufficient";
  return "ready";
}

function reviewBleMemoryLog(log: string): readonly string[] {
  const violations: string[] = [];
  const pattern = /^.*BLE_MEMORY checkpoint=(\w+) native_apps=([01]) wifi_started=([01]) largest_internal=(\d+) free_internal=(\d+) gate=(\w+)\s*$/gmu;
  const records = [...log.matchAll(pattern)];
  if (records.length !== BLE_MEMORY_CHECKPOINTS.length) return ["ble-memory-checkpoints-missing"];
  for (let index = 0; index < records.length; index += 1) {
    const [, checkpoint, nativeText, wifiText, largestText, freeText, gate] = records[index];
    const nativeApps = nativeText === "1";
    const wifiStarted = wifiText === "1";
    const largestInternal = Number(largestText);
    const freeInternal = Number(freeText);
    if (checkpoint !== BLE_MEMORY_CHECKPOINTS[index] || nativeApps !== (index === 2) ||
        (index === 0 && wifiStarted) || (index === 2 && wifiStarted !== (records[1][3] === "1")) ||
        !Number.isSafeInteger(largestInternal) || largestInternal <= 0 ||
        !Number.isSafeInteger(freeInternal) || freeInternal <= 0 || !BLE_MEMORY_GATES.has(gate) ||
        gate !== expectedBleMemoryGate(nativeApps, wifiStarted, largestInternal, freeInternal)) {
      violations.push(`ble-memory-checkpoint-invalid:${checkpoint}`);
    }
  }
  return violations;
}

export function reviewBootLog(log: string, observedMs: number): BootLogReview {
  const violations: string[] = [];
  if (observedMs < 60_000) violations.push("observation-window-too-short");
  const bootCount = (log.match(/ESP-ROM:esp32s3/gu) ?? []).length;
  const resetReasonCount = (log.match(/^rst:0x[0-9a-f]+/gimu) ?? []).length;
  if (bootCount > 1 || resetReasonCount > 1) violations.push("reset-loop-detected");
  const launcherCreateCount = log.split("[Launcher] on create").length - 1;
  const launcherOpenCount = log.split("[Launcher] on open").length - 1;
  if (launcherCreateCount !== 1 || launcherOpenCount !== 1) {
    violations.push("launcher-not-ready");
  }
  if (launcherCreateCount > 1 || launcherOpenCount > 1) violations.push("startup-sequence-repeated");
  for (const app of REQUIRED_APPS) {
    const count = log.split(`[${app}] on create`).length - 1;
    if (count < 1) violations.push(`app-not-ready:${app}`);
    if (count > 1 && !violations.includes("startup-sequence-repeated")) {
      violations.push("startup-sequence-repeated");
    }
  }
  for (const pattern of FATAL_LOG_PATTERNS) {
    if (pattern.test(log)) violations.push(`fatal-log:${pattern.source}`);
  }
  violations.push(...reviewBleMemoryLog(log));
  return { passed: violations.length === 0, violations };
}
