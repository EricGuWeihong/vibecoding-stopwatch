import { basename, isAbsolute } from "node:path";

import { BANNED_FIRMWARE_SHA256, MINIMUM_APP_RESERVE_BYTES,
  STOPWATCH_APP_OFFSET, STOPWATCH_APP_PARTITION_BYTES, parseFirmwareFlashArguments,
  type FlashRequest } from "./firmware-safety.ts";
import { gateScopeRecordViolations, hasGateScopeRecordTypes, type GateScope, type GateScopeRecord } from "./gate-scope.ts";

// The reviewed manifest describes an image, not a device: the target watch is
// bound at flash time by --expected-mac, the full-Flash backup and the live MAC.
export interface ReviewedBleHilManifest {
  readonly version: 2;
  readonly status: "passed";
  readonly profile: "experimental-ble-hil";
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly appOffset: number;
  readonly appPartitionBytes: number;
  readonly binaryPath: string;
  readonly binaryBytes: number;
  readonly binarySha256: string;
  readonly automatedTests: number;
  readonly hostFixtures: number;
  readonly reserveBytes: number;
  readonly testScope: GateScope;
  readonly testBase: string | null;
  readonly selectedTestFiles: number;
  readonly selectedFixtures: number;
}

export function validateReviewedBleHilManifest(value: unknown, now = new Date()): ReviewedBleHilManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid BLE HIL manifest");
  const manifest = value as Record<string, unknown>;
  if (Object.keys(manifest).sort().join(",") !==
      "appOffset,appPartitionBytes,automatedTests,binaryBytes,binaryPath,binarySha256,createdAt,expiresAt,hostFixtures,profile,reserveBytes,selectedFixtures,selectedTestFiles,status,testBase,testScope,version" ||
      !hasGateScopeRecordTypes(manifest) ||
      manifest.version !== 2 || manifest.status !== "passed" || manifest.profile !== "experimental-ble-hil" ||
      typeof manifest.createdAt !== "string" || typeof manifest.expiresAt !== "string" ||
      typeof manifest.binaryPath !== "string" ||
      typeof manifest.binarySha256 !== "string" || !Number.isSafeInteger(manifest.binaryBytes) ||
      !Number.isSafeInteger(manifest.appOffset) || !Number.isSafeInteger(manifest.appPartitionBytes) ||
      !Number.isSafeInteger(manifest.automatedTests) || !Number.isSafeInteger(manifest.hostFixtures) ||
      !Number.isSafeInteger(manifest.reserveBytes)) throw new Error("Invalid BLE HIL manifest fields");
  if (!isAbsolute(manifest.binaryPath) ||
      basename(manifest.binaryPath) !== `candidate-${manifest.binarySha256}.bin` ||
      manifest.appOffset !== STOPWATCH_APP_OFFSET || manifest.appPartitionBytes !== STOPWATCH_APP_PARTITION_BYTES ||
      (manifest.binaryBytes as number) <= 0 || !/^[0-9a-f]{64}$/u.test(manifest.binarySha256) ||
      BANNED_FIRMWARE_SHA256.has(manifest.binarySha256) ||
      gateScopeRecordViolations(manifest as unknown as GateScopeRecord, manifest.automatedTests as number,
        manifest.hostFixtures as number).length > 0 ||
      (manifest.reserveBytes as number) < MINIMUM_APP_RESERVE_BYTES ||
      (manifest.appPartitionBytes as number) - (manifest.binaryBytes as number) !== manifest.reserveBytes) {
    throw new Error("BLE HIL manifest does not satisfy the experimental gate");
  }
  const created = Date.parse(manifest.createdAt);
  const expires = Date.parse(manifest.expiresAt);
  if (!Number.isFinite(created) || !Number.isFinite(expires) || created > now.getTime() + 60_000 ||
      expires <= now.getTime() || expires - created > 2 * 60 * 60 * 1000) {
    throw new Error("BLE HIL manifest is expired or has invalid timestamps");
  }
  return value as ReviewedBleHilManifest;
}

export interface BleHilFlashRequest extends FlashRequest { readonly experimentalBleHil: boolean }

export function parseBleHilFlashArguments(argv: readonly string[]): BleHilFlashRequest {
  const regular: string[] = [];
  let experimentalBleHil = false;
  for (const argument of argv) {
    if (argument === "--experimental-ble-hil") {
      if (experimentalBleHil) throw new Error("Duplicate --experimental-ble-hil");
      experimentalBleHil = true;
    } else regular.push(argument);
  }
  const request = parseFirmwareFlashArguments(regular);
  if (request.execute && !experimentalBleHil) throw new Error("Execution requires --experimental-ble-hil");
  return { ...request, experimentalBleHil };
}
