import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import { assertPrivateFileAccess, hardenPrivateFile, readPrivateFile } from "./secure-file.ts";

const REGISTRY_VERSION = 1;
const MAX_REGISTRY_BYTES = 64 * 1024;
const MAX_DEVICES = 8;

export interface PairedWatchDevice {
  readonly deviceId: string;
  readonly sessionId: string;
  readonly authKey: Uint8Array;
  readonly enabled: boolean;
  readonly canControl: boolean;
  /** When this Watch was paired. Absent for entries written before the field existed. */
  readonly pairedAt?: string;
}

export interface WatchDeviceRegistry {
  readonly version: typeof REGISTRY_VERSION;
  readonly devices: readonly PairedWatchDevice[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, name: string, maxLength: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || /[\x00-\x1f]/u.test(value)) {
    throw new Error(`Invalid Watch registry ${name}`);
  }
  return value;
}

function decodeKey(value: unknown): Uint8Array {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(value)) {
    throw new Error("Invalid Watch registry auth key");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.byteLength !== 32 || decoded.every((byte) => byte === 0)) {
    throw new Error("Invalid Watch registry auth key");
  }
  return new Uint8Array(decoded);
}

export function parseWatchDeviceRegistry(value: unknown): WatchDeviceRegistry {
  if (!isRecord(value) || value.version !== REGISTRY_VERSION || !Array.isArray(value.devices) ||
      value.devices.length > MAX_DEVICES) {
    throw new Error("Invalid Watch device registry");
  }
  const sessionIds = new Set<string>();
  const deviceIds = new Set<string>();
  let activeControllers = 0;
  const devices = value.devices.map((candidate) => {
    if (!isRecord(candidate) || typeof candidate.enabled !== "boolean" || typeof candidate.canControl !== "boolean") {
      throw new Error("Invalid Watch registry device entry");
    }
    const deviceId = requiredText(candidate.deviceId, "deviceId", 96);
    const sessionId = requiredText(candidate.sessionId, "sessionId", 160);
    if (deviceIds.has(deviceId) || sessionIds.has(sessionId)) {
      throw new Error("Duplicate Watch registry identity");
    }
    deviceIds.add(deviceId);
    sessionIds.add(sessionId);
    if (candidate.enabled && candidate.canControl) activeControllers += 1;
    if (candidate.pairedAt !== undefined &&
        (typeof candidate.pairedAt !== "string" || candidate.pairedAt.length > 40 ||
         !/^[0-9TZ:.+-]+$/u.test(candidate.pairedAt) || !Number.isFinite(Date.parse(candidate.pairedAt)))) {
      throw new Error("Invalid Watch registry pairedAt");
    }
    return {
      deviceId,
      sessionId,
      authKey: decodeKey(candidate.authKey),
      enabled: candidate.enabled,
      canControl: candidate.canControl,
      ...(candidate.pairedAt !== undefined ? { pairedAt: candidate.pairedAt } : {}),
    } satisfies PairedWatchDevice;
  });
  if (activeControllers > 1) {
    throw new Error("Only one enabled Watch may hold the controller lease");
  }
  return { version: REGISTRY_VERSION, devices };
}

export async function loadWatchDeviceRegistry(
  path: string,
  targetPlatform: NodeJS.Platform = process.platform,
): Promise<WatchDeviceRegistry> {
  const bytes = await readPrivateFile(path, MAX_REGISTRY_BYTES, targetPlatform);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_REGISTRY_BYTES) {
    throw new Error("Watch device registry has an invalid size");
  }
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Watch device registry is not valid JSON");
  }
  return parseWatchDeviceRegistry(value);
}

function serializeRegistry(registry: WatchDeviceRegistry): string {
  const parsed = parseWatchDeviceRegistry({
    version: registry.version,
    devices: registry.devices.map((device) => ({
      deviceId: device.deviceId,
      sessionId: device.sessionId,
      authKey: Buffer.from(device.authKey).toString("base64url"),
      enabled: device.enabled,
      canControl: device.canControl,
      ...(device.pairedAt !== undefined ? { pairedAt: device.pairedAt } : {}),
    })),
  });
  return `${JSON.stringify({
    version: parsed.version,
    devices: parsed.devices.map((device) => ({
      deviceId: device.deviceId,
      sessionId: device.sessionId,
      authKey: Buffer.from(device.authKey).toString("base64url"),
      enabled: device.enabled,
      canControl: device.canControl,
      ...(device.pairedAt !== undefined ? { pairedAt: device.pairedAt } : {}),
    })),
  }, null, 2)}\n`;
}

export interface AtomicPrivateWriteOperations {
  readonly harden: (path: string) => Promise<void>;
  readonly validate: (path: string) => Promise<void>;
  readonly writeSecret: (handle: FileHandle, contents: string | Uint8Array) => Promise<void>;
  readonly replace: (temporary: string, destination: string) => Promise<void>;
}

const defaultAtomicPrivateWriteOperations: AtomicPrivateWriteOperations = {
  harden: hardenPrivateFile,
  validate: assertPrivateFileAccess,
  writeSecret: async (handle, contents) => {
    await handle.writeFile(contents);
    await handle.sync();
  },
  replace: rename,
};

async function atomicPrivateWrite(
  path: string,
  contents: string | Uint8Array,
  operationOverrides: Partial<AtomicPrivateWriteOperations> = {},
): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const operations = { ...defaultAtomicPrivateWriteOperations, ...operationOverrides };
  let handle: FileHandle | null = null;
  let replaced = false;
  try {
    // Create an empty file first. No secret bytes are written until its access
    // controls have been tightened and independently validated.
    handle = await open(temporary, "wx", 0o600);
    if (process.platform !== "win32") await chmod(temporary, 0o600);
    await operations.harden(temporary);
    await operations.validate(temporary);
    await operations.writeSecret(handle, contents);
    await handle.close();
    handle = null;
    await operations.replace(temporary, path);
    replaced = true;
  } finally {
    await handle?.close().catch(() => undefined);
    if (!replaced) await rm(temporary, { force: true });
  }
}

const registryWriteTails = new Map<string, Promise<void>>();

async function withRegistryWriteLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const previous = registryWriteTails.get(path) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => undefined).then(() => gate);
  registryWriteTails.set(path, tail);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (registryWriteTails.get(path) === tail) registryWriteTails.delete(path);
  }
}

export async function upsertPairedWatchDevice(path: string, paired: PairedWatchDevice): Promise<void> {
  await withRegistryWriteLock(path, async () => {
    let existing: WatchDeviceRegistry = { version: REGISTRY_VERSION, devices: [] };
    try {
      existing = await loadWatchDeviceRegistry(path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const retained = existing.devices.filter((device) => device.deviceId !== paired.deviceId);
    const devices = [
      ...retained.map((device) => paired.canControl ? { ...device, canControl: false } : device),
      paired,
    ];
    if (devices.length > MAX_DEVICES) throw new Error("Watch device registry is full");
    await atomicPrivateWrite(path, serializeRegistry({ version: REGISTRY_VERSION, devices }));
  });
}

export type UnpairSelector = { readonly deviceId: string } | { readonly all: true };

/**
 * Removes paired Watches from the registry, which revokes their keys.
 *
 * The Watch keeps its own copy of the key - nothing here can reach into the
 * device - but the Bridge no longer has anything to verify it against, so every
 * exchange from it is refused. A running Bridge notices the rewritten file on
 * its next exchange; no restart is needed.
 */
export async function removePairedWatchDevices(
  path: string,
  selector: UnpairSelector,
): Promise<readonly PairedWatchDevice[]> {
  return await withRegistryWriteLock(path, async () => {
    const existing = await loadWatchDeviceRegistry(path);
    const removed = existing.devices.filter((device) =>
      "all" in selector ? true : device.deviceId === selector.deviceId);
    if (removed.length === 0) return removed;
    const devices = existing.devices.filter((device) => !removed.includes(device));
    await atomicPrivateWrite(path, serializeRegistry({ version: REGISTRY_VERSION, devices }));
    return removed;
  });
}

export { atomicPrivateWrite };

interface RegistryFileSignature {
  readonly mtimeMs: number;
  readonly size: number;
  readonly ino: number;
}

function sameSignature(left: RegistryFileSignature | null, right: RegistryFileSignature | null): boolean {
  return left !== null && right !== null && left.mtimeMs === right.mtimeMs &&
    left.size === right.size && left.ino === right.ino;
}

export interface LiveWatchDeviceRegistryOptions {
  readonly load?: (path: string) => Promise<WatchDeviceRegistry>;
  readonly signature?: (path: string) => Promise<RegistryFileSignature | null>;
  /** Told how many of the Watches known at start are still authorised. Never told a key. */
  readonly onChange?: (event: { readonly authorised: number; readonly reason: "updated" | "missing" | "invalid" }) => void;
}

async function registrySignature(path: string): Promise<RegistryFileSignature | null> {
  try {
    const file = await stat(path);
    return { mtimeMs: file.mtimeMs, size: file.size, ino: file.ino };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * The registry as a running Bridge sees it: re-read whenever the file changes,
 * so that `bridge:unpair` takes effect on the very next exchange.
 *
 * The file's identity is compared before every authentication, which costs one
 * `stat`. Only a change triggers the full private-file read. Two rules keep a
 * reload from ever widening access:
 *
 * - Only what was authorised when the Bridge started can stay authorised. A
 *   reload can remove a Watch, disable it, or take away control; a Watch that
 *   was added or re-keyed while the Bridge was running is accepted after the
 *   next start, when the controller and the BLE link are set up for it.
 * - A registry that is missing, unreadable, malformed or no longer private
 *   authorises nobody until it is fixed.
 */
export class LiveWatchDeviceRegistry {
  readonly #path: string;
  readonly #startup: WatchDeviceRegistry;
  readonly #load: (path: string) => Promise<WatchDeviceRegistry>;
  readonly #signature: (path: string) => Promise<RegistryFileSignature | null>;
  readonly #onChange: NonNullable<LiveWatchDeviceRegistryOptions["onChange"]>;
  #view: WatchDeviceRegistryView;
  #loaded: RegistryFileSignature | null;
  #refreshing: Promise<void> | null = null;

  private constructor(path: string, startup: WatchDeviceRegistry, loaded: RegistryFileSignature | null,
                      options: LiveWatchDeviceRegistryOptions) {
    this.#path = path;
    this.#startup = startup;
    this.#loaded = loaded;
    this.#view = new WatchDeviceRegistryView(startup);
    this.#load = options.load ?? ((file) => loadWatchDeviceRegistry(file));
    this.#signature = options.signature ?? registrySignature;
    this.#onChange = options.onChange ?? (() => undefined);
  }

  static async open(path: string, options: LiveWatchDeviceRegistryOptions = {}): Promise<LiveWatchDeviceRegistry> {
    // Signature first: a write landing between the two reads then shows up as a
    // change on the next exchange instead of being missed.
    const signature = await (options.signature ?? registrySignature)(path);
    const startup = await (options.load ?? ((file) => loadWatchDeviceRegistry(file)))(path);
    return new LiveWatchDeviceRegistry(path, startup, signature, options);
  }

  /** The registry exactly as it was when the Bridge started. */
  get startup(): WatchDeviceRegistry { return this.#startup; }

  async #refresh(): Promise<void> {
    let current: RegistryFileSignature | null;
    try {
      current = await this.#signature(this.#path);
    } catch {
      current = null;
    }
    if (sameSignature(current, this.#loaded)) return;
    if (current === null) {
      if (this.#loaded !== null || this.#view.size > 0) {
        this.#view = new WatchDeviceRegistryView({ version: REGISTRY_VERSION, devices: [] });
        this.#onChange({ authorised: 0, reason: "missing" });
      }
      this.#loaded = null;
      return;
    }
    // Recorded before the read, so a failed read is not retried on every
    // exchange: the next attempt waits for the file to change again.
    this.#loaded = current;
    let latest: WatchDeviceRegistry;
    try {
      latest = await this.#load(this.#path);
    } catch {
      this.#view = new WatchDeviceRegistryView({ version: REGISTRY_VERSION, devices: [] });
      this.#onChange({ authorised: 0, reason: "invalid" });
      return;
    }
    const devices = this.#startup.devices.flatMap((known) => {
      const now = latest.devices.find((device) => device.deviceId === known.deviceId &&
        device.sessionId === known.sessionId &&
        Buffer.from(device.authKey).equals(Buffer.from(known.authKey)));
      return now ? [{ ...known, enabled: known.enabled && now.enabled,
        canControl: known.canControl && now.canControl }] : [];
    });
    this.#view = new WatchDeviceRegistryView({ version: REGISTRY_VERSION, devices });
    this.#onChange({ authorised: devices.filter((device) => device.enabled).length, reason: "updated" });
  }

  async refresh(): Promise<void> {
    this.#refreshing ??= this.#refresh().finally(() => { this.#refreshing = null; });
    await this.#refreshing;
  }

  /** Checks the file first, so a revoked Watch is refused on its next exchange. */
  async resolveAuthKey(sessionId: string): Promise<Uint8Array | null> {
    await this.refresh();
    return this.#view.resolveAuthKey(sessionId);
  }

  /** Reads the state established by the authentication that preceded it. */
  canControl(sessionId: string): boolean {
    return this.#view.canControl(sessionId);
  }
}

export class WatchDeviceRegistryView {
  readonly #bySession = new Map<string, PairedWatchDevice>();

  constructor(registry: WatchDeviceRegistry) {
    for (const device of registry.devices) this.#bySession.set(device.sessionId, device);
  }

  resolveAuthKey(sessionId: string): Uint8Array | null {
    const device = this.#bySession.get(sessionId);
    return device?.enabled ? new Uint8Array(device.authKey) : null;
  }

  canControl(sessionId: string): boolean {
    const device = this.#bySession.get(sessionId);
    return Boolean(device?.enabled && device.canControl);
  }

  get size(): number { return this.#bySession.size; }
}
