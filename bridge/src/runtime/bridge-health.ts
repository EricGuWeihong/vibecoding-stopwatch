import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

const MAX_HEALTH_BYTES = 2_048;
const DEFAULT_HEARTBEAT_MAX_AGE_MS = 15_000;
const DEFAULT_AUTHENTICATION_MAX_AGE_MS = 120_000;
const DEFAULT_SNAPSHOT_MAX_AGE_MS = 120_000;
const MAX_FUTURE_SKEW_MS = 5_000;

export type BridgeProcessHealth = "starting" | "running" | "stopping" | "stopped";
export type BridgeListenerHealth = "not_listening" | "listening";
export type BleGattHealth = "disabled" | "not_ready" | "ready";
export type AuthenticationHealthResult = "none" | "succeeded" | "rejected";
export type DshProviderHealth = "disabled" | "ready" | "unavailable";

/**
 * Complete, non-sensitive runtime state supplied by the Bridge owner.
 * Callers keep this state in memory and rewrite it after lifecycle changes and
 * on a heartbeat; identifiers, credentials, command payloads and transcripts
 * deliberately have no representation in this contract.
 */
export interface BridgeHealthState {
  readonly bridge: {
    readonly process: BridgeProcessHealth;
    readonly listener: BridgeListenerHealth;
  };
  readonly ble: { readonly gatt: BleGattHealth };
  readonly authentication: {
    readonly result: AuthenticationHealthResult;
    readonly observedAt: string | null;
  };
  readonly snapshot: { readonly lastPublishedAt: string | null };
  readonly providers?: { readonly dsh: DshProviderHealth };
}

export interface BridgeHealthRecord extends BridgeHealthState {
  readonly version: 1;
  readonly updatedAt: string;
}

export interface BridgeHealthAssessment {
  readonly record: BridgeHealthRecord;
  readonly fresh: boolean;
  readonly authenticationFresh: boolean;
  readonly snapshotFresh: boolean;
}

export interface BridgeHealthReadOptions {
  readonly now?: () => Date;
  readonly heartbeatMaxAgeMs?: number;
  readonly authenticationMaxAgeMs?: number;
  readonly snapshotMaxAgeMs?: number;
}

export interface BridgeHealthWriteOptions {
  readonly now?: () => Date;
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Bridge health ${name} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], name: string): void {
  const actual = Object.keys(value).sort().join(",");
  const expected = [...keys].sort().join(",");
  if (actual !== expected) throw new Error(`Bridge health ${name} has unexpected fields`);
}

function enumeration<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    throw new Error(`Bridge health ${name} is invalid`);
  }
  return value as T;
}

function timestamp(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length > 32) {
    throw new Error(`Bridge health ${name} timestamp is invalid`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new Error(`Bridge health ${name} timestamp is invalid`);
  }
  return value;
}

function optionalTimestamp(value: unknown, name: string): string | null {
  return value === null ? null : timestamp(value, name);
}

function positiveDuration(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Bridge health ${name} is invalid`);
  return value;
}

export function parseBridgeHealthRecord(value: unknown, now = new Date()): BridgeHealthRecord {
  const root = object(value, "record");
  exactKeys(root, root.providers === undefined
    ? ["version", "updatedAt", "bridge", "ble", "authentication", "snapshot"]
    : ["version", "updatedAt", "bridge", "ble", "authentication", "snapshot", "providers"], "record");
  if (root.version !== 1) throw new Error("Bridge health version is unsupported");
  const updatedAt = timestamp(root.updatedAt, "updatedAt");
  const updatedMs = Date.parse(updatedAt);
  if (updatedMs > now.getTime() + MAX_FUTURE_SKEW_MS) throw new Error("Bridge health updatedAt is in the future");

  const bridge = object(root.bridge, "bridge");
  exactKeys(bridge, ["process", "listener"], "bridge");
  const process = enumeration(bridge.process, ["starting", "running", "stopping", "stopped"], "bridge process");
  const listener = enumeration(bridge.listener, ["not_listening", "listening"], "bridge listener");

  const ble = object(root.ble, "ble");
  exactKeys(ble, ["gatt"], "ble");
  const gatt = enumeration(ble.gatt, ["disabled", "not_ready", "ready"], "BLE GATT state");

  const authentication = object(root.authentication, "authentication");
  exactKeys(authentication, ["result", "observedAt"], "authentication");
  const result = enumeration(authentication.result, ["none", "succeeded", "rejected"], "authentication result");
  const observedAt = optionalTimestamp(authentication.observedAt, "authentication observedAt");
  if ((result === "none") !== (observedAt === null)) {
    throw new Error("Bridge health authentication result and observedAt are inconsistent");
  }

  const snapshot = object(root.snapshot, "snapshot");
  exactKeys(snapshot, ["lastPublishedAt"], "snapshot");
  const lastPublishedAt = optionalTimestamp(snapshot.lastPublishedAt, "lastPublishedAt");
  const providers = root.providers === undefined ? undefined : object(root.providers, "providers");
  if (providers) exactKeys(providers, ["dsh"], "providers");
  const dsh = providers
    ? enumeration(providers.dsh, ["disabled", "ready", "unavailable"], "DSH provider")
    : undefined;

  for (const [name, valueAt] of [["authentication observedAt", observedAt],
    ["lastPublishedAt", lastPublishedAt]] as const) {
    if (valueAt && Date.parse(valueAt) > updatedMs) {
      throw new Error(`Bridge health ${name} is later than updatedAt`);
    }
  }
  return {
    version: 1,
    updatedAt,
    bridge: { process, listener },
    ble: { gatt },
    authentication: { result, observedAt },
    snapshot: { lastPublishedAt },
    ...(dsh === undefined ? {} : { providers: { dsh } }),
  };
}

export async function loadBridgeHealthFile(
  path: string,
  options: BridgeHealthReadOptions = {},
): Promise<BridgeHealthAssessment> {
  const size = (await stat(path)).size;
  if (size <= 0 || size > MAX_HEALTH_BYTES) throw new Error("Bridge health file has an invalid size");
  const text = await readFile(path, "utf8");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error("Bridge health file contains invalid JSON"); }
  const now = options.now?.() ?? new Date();
  const record = parseBridgeHealthRecord(value, now);
  const nowMs = now.getTime();
  const age = (valueAt: string | null, maxAgeMs: number): boolean =>
    valueAt !== null && nowMs - Date.parse(valueAt) <= maxAgeMs;
  return {
    record,
    fresh: age(record.updatedAt,
      positiveDuration(options.heartbeatMaxAgeMs ?? DEFAULT_HEARTBEAT_MAX_AGE_MS, "heartbeat maximum age")),
    authenticationFresh: age(record.authentication.observedAt,
      positiveDuration(options.authenticationMaxAgeMs ?? DEFAULT_AUTHENTICATION_MAX_AGE_MS,
        "authentication maximum age")),
    snapshotFresh: age(record.snapshot.lastPublishedAt,
      positiveDuration(options.snapshotMaxAgeMs ?? DEFAULT_SNAPSHOT_MAX_AGE_MS, "snapshot maximum age")),
  };
}

export async function writeBridgeHealthFile(
  path: string,
  state: BridgeHealthState,
  options: BridgeHealthWriteOptions = {},
): Promise<void> {
  const now = options.now?.() ?? new Date();
  const record = parseBridgeHealthRecord({ version: 1, updatedAt: now.toISOString(), ...state }, now);
  const text = `${JSON.stringify(record)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_HEALTH_BYTES) throw new Error("Bridge health file has an invalid size");
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
