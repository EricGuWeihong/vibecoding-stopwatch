import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rm, type FileHandle } from "node:fs/promises";
import { platform, userInfo } from "node:os";
import { join } from "node:path";

import { assertPrivateFileAccess, hardenPrivateFile } from "../runtime/secure-file.ts";
import type { VoicePcmStart } from "./pcm-session.ts";

const VOICE_SPOOL_MAGIC = Buffer.from("VVCSP001", "ascii");
const VOICE_SPOOL_PREFIX_BYTES = VOICE_SPOOL_MAGIC.byteLength + 4;
const VOICE_SPOOL_MAX_METADATA_BYTES = 4 * 1_024;
// Kept equal to VOICE_PCM_MAX_CHUNK_BYTES without importing the runtime value,
// which would create a pcm-session <-> voice-spool module cycle.
const VOICE_SPOOL_MAX_CHUNK_BYTES = 8 * 1_024;

interface VoiceSpoolMetadata {
  readonly version: 1;
  readonly voiceSessionId: string;
  readonly target: {
    readonly hostId: string;
    readonly provider: string;
    readonly sessionId: string;
    readonly conversationId: string | null;
    readonly leaseEpoch: number;
  } | null;
  readonly format: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly frameDurationMs: number | null;
  readonly preSkip: number | null;
}

export interface VoiceSpoolSession {
  readonly path: string;
  /** Canonical identity persisted by the first accepted voice.start. */
  readonly start: VoicePcmStart;
  readonly nextSequence: number;
  readonly acceptedBytes: number;
  replay(write: (bytes: Uint8Array, sequence: number) => void | Promise<void>): Promise<void>;
  appendChunk(sequence: number, bytes: Uint8Array): Promise<void>;
  remove(): Promise<void>;
  close(): Promise<void>;
}

export class VoiceSpoolIdentityConflictError extends Error {
  constructor() {
    super("Voice session identity conflicts with retained audio");
    this.name = "VoiceSpoolIdentityConflictError";
  }
}

function metadataFor(start: VoicePcmStart): VoiceSpoolMetadata {
  return {
    version: 1,
    voiceSessionId: start.voiceSessionId,
    target: start.target ? {
      hostId: start.target.hostId,
      provider: start.target.provider,
      sessionId: start.target.sessionId,
      conversationId: start.target.conversationId ?? null,
      leaseEpoch: start.target.leaseEpoch,
    } : null,
    format: start.format,
    sampleRate: start.sampleRate,
    channels: start.channels,
    frameDurationMs: start.frameDurationMs ?? null,
    preSkip: start.preSkip ?? null,
  };
}

async function writeAll(handle: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const result = await handle.write(bytes, written, bytes.byteLength - written, position + written);
    if (result.bytesWritten <= 0) throw new Error("Voice spool write made no progress");
    written += result.bytesWritten;
  }
}

async function readAtMost(handle: FileHandle, bytes: Uint8Array, position: number): Promise<number> {
  let read = 0;
  while (read < bytes.byteLength) {
    const result = await handle.read(bytes, read, bytes.byteLength - read, position + read);
    if (result.bytesRead === 0) break;
    read += result.bytesRead;
  }
  return read;
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("Voice spool directory must be a regular non-symlink directory");
  }
  if (process.platform === "win32") {
    // icacls works for directories as well as files. Removing inherited access
    // is required because LocalAppData can otherwise grant broader traversal.
    await hardenPrivateFile(directory);
    return;
  }
  await chmod(directory, 0o700);
  if (metadata.uid !== userInfo().uid) {
    throw new Error("Voice spool directory must belong to the current user");
  }
}

class FileVoiceSpoolSession implements VoiceSpoolSession {
  readonly path: string;
  readonly start: VoicePcmStart;
  readonly #handle: FileHandle;
  readonly #dataOffset: number;
  #endOffset: number;
  #nextSequence: number;
  #acceptedBytes: number;
  #closePromise: Promise<void> | null = null;
  #removePromise: Promise<void> | null = null;
  /** Set by the store so it knows when this recording is no longer in use. */
  onClosed: (() => void) | null = null;

  constructor(path: string, start: VoicePcmStart, handle: FileHandle, dataOffset: number, endOffset: number,
              nextSequence: number, acceptedBytes: number) {
    this.path = path;
    this.start = start;
    this.#handle = handle;
    this.#dataOffset = dataOffset;
    this.#endOffset = endOffset;
    this.#nextSequence = nextSequence;
    this.#acceptedBytes = acceptedBytes;
  }

  get nextSequence(): number { return this.#nextSequence; }
  get acceptedBytes(): number { return this.#acceptedBytes; }

  async replay(write: (bytes: Uint8Array, sequence: number) => void | Promise<void>): Promise<void> {
    let position = this.#dataOffset;
    let sequence = 0;
    while (position < this.#endOffset) {
      const lengthBytes = Buffer.allocUnsafe(4);
      if (await readAtMost(this.#handle, lengthBytes, position) !== lengthBytes.byteLength) {
        throw new Error("Voice spool changed during replay");
      }
      const length = lengthBytes.readUInt32BE(0);
      const chunk = Buffer.allocUnsafe(length);
      if (await readAtMost(this.#handle, chunk, position + 4) !== length) {
        throw new Error("Voice spool changed during replay");
      }
      await write(chunk, sequence);
      position += 4 + length;
      sequence += 1;
    }
    if (sequence !== this.#nextSequence || position !== this.#endOffset) {
      throw new Error("Voice spool replay progress mismatch");
    }
  }

  async appendChunk(sequence: number, bytes: Uint8Array): Promise<void> {
    if (this.#closePromise || this.#removePromise) throw new Error("Voice spool is closed");
    if (sequence !== this.#nextSequence || bytes.byteLength < 2 ||
        bytes.byteLength > VOICE_SPOOL_MAX_CHUNK_BYTES) {
      throw new Error("Voice spool chunk progress mismatch");
    }
    const frame = Buffer.allocUnsafe(4 + bytes.byteLength);
    frame.writeUInt32BE(bytes.byteLength, 0);
    frame.set(bytes, 4);
    const previousOffset = this.#endOffset;
    try {
      await writeAll(this.#handle, frame, previousOffset);
      // This is the durability boundary observed by VoicePcmSessionReceiver.
      // It must complete before nextSequence/acceptedBytes and the ACK advance.
      await this.#handle.sync();
    } catch (error) {
      try {
        await this.#handle.truncate(previousOffset);
        await this.#handle.sync();
      } catch { /* Keep the original write/sync failure. Recovery trims partial tails. */ }
      throw error;
    }
    this.#endOffset += frame.byteLength;
    this.#nextSequence += 1;
    this.#acceptedBytes += bytes.byteLength;
  }

  async remove(): Promise<void> {
    this.#removePromise ??= (async () => {
      await this.close();
      await rm(this.path, { force: true });
    })();
    await this.#removePromise;
  }

  async close(): Promise<void> {
    this.#closePromise ??= this.#handle.close().finally(() => { this.onClosed?.(); });
    await this.#closePromise;
  }
}

function startFromMetadata(value: unknown): VoicePcmStart {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Voice spool metadata is invalid");
  }
  const metadata = value as Record<string, unknown>;
  const target = metadata.target;
  if (metadata.version !== 1 || typeof metadata.voiceSessionId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
        .test(metadata.voiceSessionId) ||
      (metadata.format !== "pcm_s16le" && metadata.format !== "opus") ||
      metadata.sampleRate !== 16_000 || metadata.channels !== 1 ||
      (metadata.format === "opus"
        ? !(typeof metadata.frameDurationMs === "number" &&
            Number.isFinite(metadata.frameDurationMs) && metadata.frameDurationMs > 0 &&
            Number.isSafeInteger(metadata.preSkip) && Number(metadata.preSkip) >= 0 &&
            Number(metadata.preSkip) <= 0xffff)
        : metadata.frameDurationMs !== null || metadata.preSkip !== null)) {
    throw new Error("Voice spool metadata is invalid");
  }
  let restoredTarget: VoicePcmStart["target"];
  if (target !== null) {
    if (!target || typeof target !== "object" || Array.isArray(target)) {
      throw new Error("Voice spool target metadata is invalid");
    }
    const route = target as Record<string, unknown>;
    if (typeof route.hostId !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/iu.test(route.hostId) ||
        (route.provider !== "codex" && route.provider !== "claude" &&
         route.provider !== "dsh" && route.provider !== "window") ||
        typeof route.sessionId !== "string" || route.sessionId.length === 0 ||
        route.sessionId.length > 128 || /[\x00\r\n]/u.test(route.sessionId) ||
        (route.conversationId !== null &&
         (typeof route.conversationId !== "string" || route.conversationId.length > 256 ||
          /[\x00\r\n]/u.test(route.conversationId))) ||
        !Number.isSafeInteger(route.leaseEpoch) || Number(route.leaseEpoch) <= 0 ||
        Number(route.leaseEpoch) > 0xffff_ffff) {
      throw new Error("Voice spool target metadata is invalid");
    }
    restoredTarget = {
      hostId: route.hostId,
      provider: route.provider,
      sessionId: route.sessionId,
      ...(route.conversationId !== null ? { conversationId: route.conversationId } : {}),
      leaseEpoch: Number(route.leaseEpoch),
    };
  }
  const restored: VoicePcmStart = {
    type: "voice.start",
    voiceSessionId: metadata.voiceSessionId,
    format: metadata.format,
    sampleRate: 16_000,
    channels: 1,
    ...(metadata.format === "opus" ? {
      frameDurationMs: Number(metadata.frameDurationMs),
      preSkip: Number(metadata.preSkip),
    } : {}),
    ...(restoredTarget ? { target: restoredTarget } : {}),
  };
  if (!Buffer.from(JSON.stringify(metadataFor(restored)), "utf8").equals(
    Buffer.from(JSON.stringify(value), "utf8"))) {
    throw new Error("Voice spool metadata is not canonical");
  }
  return restored;
}

function sameAudioIdentity(left: VoicePcmStart, right: VoicePcmStart): boolean {
  return left.voiceSessionId === right.voiceSessionId && left.format === right.format &&
    left.sampleRate === right.sampleRate && left.channels === right.channels &&
    left.frameDurationMs === right.frameDurationMs && left.preSkip === right.preSkip;
}

/** A retained recording older than this is deleted, whatever state it was left in. */
export const VOICE_SPOOL_DEFAULT_MAX_AGE_MS = 30 * 60_000;
/** Upper bound on everything retained in the spool directory together. */
export const VOICE_SPOOL_DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const VOICE_SPOOL_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.spool$/iu;

export interface VoiceSpoolRetention {
  readonly maxAgeMs?: number;
  readonly maxTotalBytes?: number;
  readonly now?: () => number;
}

export interface VoiceSpoolSweepResult {
  readonly removedExpired: number;
  readonly removedForSpace: number;
  readonly retained: number;
  readonly retainedBytes: number;
}

/**
 * How long a retained recording may stay, from `VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES`.
 * Anything unusable falls back to the default rather than to "keep for ever".
 */
export function voiceSpoolMaxAgeMs(environment: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = environment.VIBECODING_VOICE_SPOOL_MAX_AGE_MINUTES?.trim();
  if (!raw) return VOICE_SPOOL_DEFAULT_MAX_AGE_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 24 * 60) return VOICE_SPOOL_DEFAULT_MAX_AGE_MS;
  return Math.round(minutes * 60_000);
}

export class VoiceSpoolStore {
  readonly #directory: string;
  #directoryReady: Promise<void> | null = null;
  /** Recordings this process has open; a sweep never removes one of these. */
  readonly #open = new Set<string>();
  readonly #maxAgeMs: number;
  readonly #maxTotalBytes: number;
  readonly #now: () => number;

  constructor(directory: string, retention: VoiceSpoolRetention = {}) {
    if (!directory) throw new Error("Voice spool directory is required");
    this.#directory = directory;
    this.#maxAgeMs = retention.maxAgeMs ?? voiceSpoolMaxAgeMs();
    this.#maxTotalBytes = retention.maxTotalBytes ?? VOICE_SPOOL_DEFAULT_MAX_TOTAL_BYTES;
    this.#now = retention.now ?? Date.now;
    if (!(this.#maxAgeMs > 0) || !(this.#maxTotalBytes > 0)) throw new Error("Invalid voice spool retention");
  }

  /**
   * Deletes raw audio that has outlived its purpose.
   *
   * A spool exists so an interrupted upload can resume. A recording that
   * failed, timed out or lost its Watch is kept for exactly that reason - and
   * was then kept for ever, because nothing came back for it. This removes
   * every retained recording older than the age limit, and then the oldest
   * ones until the directory is within its size limit. Recordings that are
   * open in this process are in use and are never touched.
   */
  async sweep(): Promise<VoiceSpoolSweepResult> {
    let names: string[];
    try {
      names = await readdir(this.#directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { removedExpired: 0, removedForSpace: 0, retained: 0, retainedBytes: 0 };
      }
      throw error;
    }
    const now = this.#now();
    let removedExpired = 0;
    let removedForSpace = 0;
    const kept: Array<{ path: string; size: number; mtimeMs: number; open: boolean }> = [];
    for (const name of names) {
      if (!VOICE_SPOOL_FILE.test(name)) continue;
      const path = join(this.#directory, name);
      let file;
      try { file = await lstat(path); } catch { continue; }
      if (!file.isFile() || file.isSymbolicLink()) continue;
      const open = this.#open.has(path);
      if (!open && now - file.mtimeMs > this.#maxAgeMs) {
        if (await rm(path, { force: true }).then(() => true, () => false)) removedExpired += 1;
        continue;
      }
      kept.push({ path, size: file.size, mtimeMs: file.mtimeMs, open });
    }
    let total = kept.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of [...kept].sort((left, right) => left.mtimeMs - right.mtimeMs)) {
      if (total <= this.#maxTotalBytes) break;
      if (entry.open) continue;
      if (await rm(entry.path, { force: true }).then(() => true, () => false)) {
        total -= entry.size;
        removedForSpace += 1;
        kept.splice(kept.indexOf(entry), 1);
      }
    }
    return { removedExpired, removedForSpace, retained: kept.length, retainedBytes: total };
  }

  #track(session: FileVoiceSpoolSession): FileVoiceSpoolSession {
    this.#open.add(session.path);
    session.onClosed = () => { this.#open.delete(session.path); };
    return session;
  }

  async openSession(start: VoicePcmStart): Promise<VoiceSpoolSession> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
      .test(start.voiceSessionId)) {
      throw new Error("Invalid voice spool session id");
    }
    this.#directoryReady ??= ensurePrivateDirectory(this.#directory).catch((error) => {
      this.#directoryReady = null;
      throw error;
    });
    await this.#directoryReady;
    const path = join(this.#directory, `${start.voiceSessionId}.spool`);
    const expectedMetadata = Buffer.from(JSON.stringify(metadataFor(start)), "utf8");
    if (expectedMetadata.byteLength === 0 || expectedMetadata.byteLength > VOICE_SPOOL_MAX_METADATA_BYTES) {
      throw new Error("Voice spool metadata is too large");
    }
    try {
      const handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
      try {
        await hardenPrivateFile(path);
        // hardenPrivateFile verifies the resulting Windows ACL in the same
        // process invocation; reopening paths are checked independently below.
        const prefix = Buffer.allocUnsafe(VOICE_SPOOL_PREFIX_BYTES);
        VOICE_SPOOL_MAGIC.copy(prefix, 0);
        prefix.writeUInt32BE(expectedMetadata.byteLength, VOICE_SPOOL_MAGIC.byteLength);
        await writeAll(handle, prefix, 0);
        await writeAll(handle, expectedMetadata, prefix.byteLength);
        await handle.sync();
        const dataOffset = prefix.byteLength + expectedMetadata.byteLength;
        return this.#track(new FileVoiceSpoolSession(path, start, handle, dataOffset, dataOffset, 0, 0));
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(path, { force: true }).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("Voice spool path must be a regular non-symlink file");
    }
    await assertPrivateFileAccess(path, platform());
    const handle = await open(path, constants.O_RDWR);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("Voice spool changed while it was being opened");
      }
      const prefix = Buffer.allocUnsafe(VOICE_SPOOL_PREFIX_BYTES);
      if (await readAtMost(handle, prefix, 0) !== prefix.byteLength ||
          !prefix.subarray(0, VOICE_SPOOL_MAGIC.byteLength).equals(VOICE_SPOOL_MAGIC)) {
        throw new Error("Voice spool header is invalid");
      }
      const metadataLength = prefix.readUInt32BE(VOICE_SPOOL_MAGIC.byteLength);
      if (metadataLength === 0 || metadataLength > VOICE_SPOOL_MAX_METADATA_BYTES) {
        throw new Error("Voice spool metadata length is invalid");
      }
      const metadataBytes = Buffer.allocUnsafe(metadataLength);
      if (await readAtMost(handle, metadataBytes, prefix.byteLength) !== metadataLength) {
        throw new Error("Voice spool metadata is incomplete");
      }
      let persistedStart: VoicePcmStart;
      try {
        persistedStart = startFromMetadata(JSON.parse(metadataBytes.toString("utf8")));
      } catch (error) {
        throw new Error("Voice spool metadata is invalid", { cause: error });
      }
      // The first target is authoritative. A reconnect may reconstruct a newer
      // desktop target from a refreshed snapshot; accepting that replacement
      // would redirect already-recorded speech. Resume the persisted target and
      // reject only changes to the audio stream itself.
      if (!sameAudioIdentity(persistedStart, start)) throw new VoiceSpoolIdentityConflictError();

      const dataOffset = prefix.byteLength + metadataLength;
      const fileBytes = opened.size;
      let position = dataOffset;
      let nextSequence = 0;
      let acceptedBytes = 0;
      while (position < fileBytes) {
        const lengthBytes = Buffer.allocUnsafe(4);
        const lengthRead = await readAtMost(handle, lengthBytes, position);
        if (lengthRead !== lengthBytes.byteLength) break;
        const length = lengthBytes.readUInt32BE(0);
        if (length < 2 || length > VOICE_SPOOL_MAX_CHUNK_BYTES) {
          throw new Error("Voice spool chunk length is invalid");
        }
        if (position + 4 + length > fileBytes) break;
        position += 4 + length;
        nextSequence += 1;
        acceptedBytes += length;
      }
      if (position !== fileBytes) {
        // A process can stop between write calls. Only complete length-prefixed
        // records are recoverable; the unacknowledged tail is removed durably.
        await handle.truncate(position);
        await handle.sync();
      }
      return this.#track(new FileVoiceSpoolSession(
        path, persistedStart, handle, dataOffset, position, nextSequence, acceptedBytes));
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }
}
