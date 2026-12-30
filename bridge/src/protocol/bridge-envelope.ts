import { createHmac, timingSafeEqual } from "node:crypto";

import { deriveWatchKey, WATCH_KEY_LABELS } from "./key-derivation.ts";

/**
 * 2.0.0 changed what the tag covers and which key computes it:
 *  - the MAC key is HKDF(authKey, "vibecoding/v2/envelope-mac"), never the
 *    pairing key itself;
 *  - the signed text carries a `sessionNonce` line, which binds every message
 *    after `hello` to one Bridge-issued session (see WatchExchangeService).
 * 1.0.0 firmware is rejected by version before any key is touched.
 */
export const BRIDGE_ENVELOPE_VERSION = "2.0.0" as const;
export const SESSION_NONCE_PATTERN = /^[A-Za-z0-9_-]{22}$/u;
export const DEFAULT_MAX_ENVELOPE_BYTES = 64 * 1024;

export type BridgeMessageType =
  | "hello"
  | "hello.ack"
  | "snapshot.request"
  | "snapshot"
  | "command"
  | "command.ack"
  | "voice.start"
  | "voice.chunk"
  | "voice.finish"
  | "voice.status"
  | "voice.cancel"
  | "voice.submit"
  | "voice.ack"
  | "error";

export interface BridgeEnvelope<TPayload = unknown> {
  readonly protocolVersion: typeof BRIDGE_ENVELOPE_VERSION;
  readonly messageType: BridgeMessageType;
  readonly requestId: string;
  readonly sessionId: string;
  /**
   * The Bridge-issued session nonce from `hello.ack` (16 random bytes,
   * base64url). Absent only on `hello`, `hello.ack` and the `error` that asks
   * for a new `hello`. Always part of the signed text - as an empty line when
   * absent - so it cannot be stripped or added without breaking the tag.
   */
  readonly sessionNonce?: string;
  readonly sequence: number;
  readonly leaseEpoch: number;
  readonly timestamp: string;
  readonly payloadLength: number;
  readonly payload: TPayload;
  readonly authTag: string;
}

export interface BridgeEnvelopeInput<TPayload> {
  readonly messageType: BridgeMessageType;
  readonly requestId: string;
  readonly sessionId: string;
  readonly sessionNonce?: string;
  readonly sequence: number;
  readonly leaseEpoch: number;
  readonly timestamp: string;
  readonly payload: TPayload;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const MESSAGE_TYPES = new Set<BridgeMessageType>([
  "hello", "hello.ack", "snapshot.request", "snapshot", "command", "command.ack",
  "voice.start", "voice.chunk", "voice.finish", "voice.status", "voice.cancel", "voice.submit", "voice.ack", "error",
]);

function assertSafeText(value: unknown, field: string, maxLength = 160): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength || /[\r\n\0]/.test(value)) {
    throw new Error(`Bridge envelope has invalid ${field}`);
  }
}

export function canonicalizeBridgeJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Bridge payload contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalizeBridgeJson).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      // Byte order, matching the firmware's strcmp. localeCompare disagrees
      // whenever two keys share a prefix and then differ in case, which yields
      // a different canonical form - and so a different HMAC - on each side.
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalizeBridgeJson(child)}`).join(",")}}`;
  }
  throw new Error("Bridge payload is not JSON serializable");
}

function signingText(envelope: Omit<BridgeEnvelope, "authTag">): string {
  return [
    envelope.protocolVersion,
    envelope.messageType,
    envelope.requestId,
    envelope.sessionId,
    envelope.sessionNonce ?? "",
    String(envelope.sequence),
    String(envelope.leaseEpoch),
    envelope.timestamp,
    String(envelope.payloadLength),
    canonicalizeBridgeJson(envelope.payload),
  ].join("\n");
}

function authTag(envelope: Omit<BridgeEnvelope, "authTag">, authKey: Uint8Array): string {
  const macKey = deriveWatchKey(authKey, WATCH_KEY_LABELS.envelopeMac);
  try {
    return createHmac("sha256", macKey).update(signingText(envelope)).digest("base64url");
  } finally {
    macKey.fill(0);
  }
}

/** Thrown for an envelope from firmware that predates this protocol version. */
export class UnsupportedEnvelopeVersionError extends Error {
  readonly receivedVersion: string | null;

  constructor(received: unknown) {
    // Echo the peer's version only when it is a plain version token.
    const version = typeof received === "string" && /^[0-9]{1,3}(?:\.[0-9]{1,3}){0,3}$/u.test(received)
      ? received : null;
    super(`Unsupported Bridge envelope version${version ? ` ${version}` : ""}: this Bridge speaks ` +
      `${BRIDGE_ENVELOPE_VERSION}. Update the Watch firmware to the release that matches this Bridge.`);
    this.name = "UnsupportedEnvelopeVersionError";
    this.receivedVersion = version;
  }
}

function isSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function unsignedEnvelope(value: unknown): Omit<BridgeEnvelope, "authTag"> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Bridge envelope must be an object");
  }
  const candidate = value as Partial<BridgeEnvelope>;
  if (candidate.protocolVersion !== BRIDGE_ENVELOPE_VERSION) {
    throw new UnsupportedEnvelopeVersionError(candidate.protocolVersion);
  }
  if (!MESSAGE_TYPES.has(candidate.messageType as BridgeMessageType)) {
    throw new Error("Bridge envelope has invalid messageType");
  }
  assertSafeText(candidate.requestId, "requestId");
  assertSafeText(candidate.sessionId, "sessionId");
  if (candidate.sessionNonce !== undefined &&
      (typeof candidate.sessionNonce !== "string" || !SESSION_NONCE_PATTERN.test(candidate.sessionNonce))) {
    throw new Error("Bridge envelope has invalid sessionNonce");
  }
  if (!isSafeInteger(candidate.sequence)) throw new Error("Bridge envelope has invalid sequence");
  if (!isSafeInteger(candidate.leaseEpoch)) throw new Error("Bridge envelope has invalid leaseEpoch");
  assertSafeText(candidate.timestamp, "timestamp", 40);
  if (!Number.isFinite(Date.parse(candidate.timestamp))) throw new Error("Bridge envelope has invalid timestamp");
  if (!isSafeInteger(candidate.payloadLength)) throw new Error("Bridge envelope has invalid payloadLength");
  const actualPayloadLength = encoder.encode(canonicalizeBridgeJson(candidate.payload)).byteLength;
  if (candidate.payloadLength !== actualPayloadLength) throw new Error("Bridge envelope payload length mismatch");
  return {
    protocolVersion: BRIDGE_ENVELOPE_VERSION,
    messageType: candidate.messageType as BridgeMessageType,
    requestId: candidate.requestId,
    sessionId: candidate.sessionId,
    ...(candidate.sessionNonce !== undefined ? { sessionNonce: candidate.sessionNonce } : {}),
    sequence: candidate.sequence,
    leaseEpoch: candidate.leaseEpoch,
    timestamp: candidate.timestamp,
    payloadLength: candidate.payloadLength,
    payload: candidate.payload,
  };
}

export function createBridgeEnvelope<TPayload>(
  input: BridgeEnvelopeInput<TPayload>,
  authKey: Uint8Array,
): BridgeEnvelope<TPayload> {
  const payloadLength = encoder.encode(canonicalizeBridgeJson(input.payload)).byteLength;
  const unsigned = unsignedEnvelope({
    protocolVersion: BRIDGE_ENVELOPE_VERSION,
    ...input,
    payloadLength,
  }) as Omit<BridgeEnvelope<TPayload>, "authTag">;
  return { ...unsigned, authTag: authTag(unsigned, authKey) };
}

export function encodeBridgeEnvelope(envelope: BridgeEnvelope): Uint8Array {
  return encoder.encode(JSON.stringify(envelope));
}

export function decodeBridgeEnvelope(
  bytes: Uint8Array,
  authKey: Uint8Array,
  maxEnvelopeBytes = DEFAULT_MAX_ENVELOPE_BYTES,
): BridgeEnvelope {
  if (bytes.byteLength === 0 || bytes.byteLength > maxEnvelopeBytes) {
    throw new Error("Bridge envelope exceeds configured size limit");
  }
  const value = JSON.parse(decoder.decode(bytes)) as Partial<BridgeEnvelope>;
  const unsigned = unsignedEnvelope(value);
  assertSafeText(value.authTag, "authTag", 64);
  if (!/^[A-Za-z0-9_-]{43}$/.test(value.authTag)) throw new Error("Bridge envelope has invalid authTag");
  const expected = Buffer.from(authTag(unsigned, authKey), "base64url");
  const received = Buffer.from(value.authTag, "base64url");
  if (received.byteLength !== expected.byteLength || !timingSafeEqual(received, expected)) {
    throw new Error("Bridge envelope authentication failed");
  }
  return { ...unsigned, authTag: value.authTag };
}

export interface BridgeEnvelopeIdentity {
  readonly protocolVersion: typeof BRIDGE_ENVELOPE_VERSION;
  readonly requestId: string;
  readonly sessionId: string;
}

export function inspectBridgeEnvelopeIdentity(
  bytes: Uint8Array,
  maxEnvelopeBytes = DEFAULT_MAX_ENVELOPE_BYTES,
): BridgeEnvelopeIdentity {
  if (bytes.byteLength === 0 || bytes.byteLength > maxEnvelopeBytes) {
    throw new Error("Bridge envelope exceeds configured size limit");
  }
  const candidate = JSON.parse(decoder.decode(bytes)) as Partial<BridgeEnvelope> | null;
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new Error("Bridge envelope must be an object");
  }
  if (candidate.protocolVersion !== BRIDGE_ENVELOPE_VERSION) {
    throw new UnsupportedEnvelopeVersionError(candidate.protocolVersion);
  }
  assertSafeText(candidate.requestId, "requestId");
  assertSafeText(candidate.sessionId, "sessionId");
  return {
    protocolVersion: BRIDGE_ENVELOPE_VERSION,
    requestId: candidate.requestId,
    sessionId: candidate.sessionId,
  };
}

export class EnvelopeReplayGuard {
  readonly #highestBySession = new Map<string, { leaseEpoch: number; sequence: number }>();

  accept(envelope: BridgeEnvelope): boolean {
    const highest = this.#highestBySession.get(envelope.sessionId);
    if (highest) {
      if (envelope.leaseEpoch < highest.leaseEpoch) return false;
      if (envelope.leaseEpoch === highest.leaseEpoch && envelope.sequence <= highest.sequence) return false;
    }
    this.#highestBySession.set(envelope.sessionId, {
      leaseEpoch: envelope.leaseEpoch,
      sequence: envelope.sequence,
    });
    return true;
  }

  reset(sessionId: string): void {
    this.#highestBySession.delete(sessionId);
  }
}
