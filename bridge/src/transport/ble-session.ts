import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

import { deriveWatchKey, WATCH_KEY_LABELS } from "../protocol/key-derivation.ts";

/**
 * BLE link handshake, version 2.
 *
 * The native helper finds the Watch by its advertised name and only relays
 * bytes, so a GATT connection proves nothing about either end. Before any
 * record is accepted the two sides run this three-message exchange over the
 * same fragment layer the records use:
 *
 *   Watch  -> Bridge  watch-hello     nonceW(16) | ephemeral X25519 public(32)
 *   Bridge -> Watch   bridge-hello    nonceB(16) | ephemeral X25519 public(32) | bridge tag(32)
 *   Watch  -> Bridge  watch-finished  watch tag(32)
 *
 *   K_hs   = HKDF(authKey, "vibecoding/v2/ble-handshake")
 *   th     = SHA-256(watch-hello || bridge-hello without its tag)
 *   dh     = X25519(own ephemeral secret, peer ephemeral public)
 *   key(L) = HKDF-SHA256(ikm = dh, salt = K_hs, info = L || th)
 *
 * Both tags and both record keys are `key(L)` for four different labels. They
 * depend on K_hs, so only the paired peer can compute them (mutual
 * authentication); on both nonces and both ephemeral keys through `th`, so no
 * message of an earlier handshake fits a later one; and on `dh`, so a recorded
 * link stays unreadable after the pairing key leaks (forward secrecy). The two
 * directions never share a key.
 */
const MAGIC = Buffer.from("VCH2", "ascii");
const HEADER_BYTES = 8;
const NONCE_BYTES = 16;
const PUBLIC_KEY_BYTES = 32;
const TAG_BYTES = 32;
const TYPE_WATCH_HELLO = 1;
const TYPE_BRIDGE_HELLO = 2;
const TYPE_WATCH_FINISHED = 3;
const HELLO_BYTES = HEADER_BYTES + NONCE_BYTES + PUBLIC_KEY_BYTES;
const LABEL_BRIDGE_FINISHED = "vibecoding/v2/ble/bridge-finished";
const LABEL_WATCH_FINISHED = "vibecoding/v2/ble/watch-finished";
const LABEL_WATCH_TO_BRIDGE = "vibecoding/v2/ble/watch-to-bridge";
const LABEL_BRIDGE_TO_WATCH = "vibecoding/v2/ble/bridge-to-watch";
// DER wrappers for a raw 32-byte X25519 key (RFC 8410).
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export type BleHandshakeMessageKind = "watch-hello" | "bridge-hello" | "watch-finished";

export interface BleSessionKeys {
  readonly watchToBridge: Buffer;
  readonly bridgeToWatch: Buffer;
}

/** A handshake the Bridge has answered and is waiting for the Watch to finish. */
export interface PendingBleSession {
  /** Verifies the Watch's tag and releases the record keys, or throws. */
  complete(watchFinished: Uint8Array): BleSessionKeys;
}

export interface BleHandshakeTestSeams {
  readonly nonceForTest?: Uint8Array;
  readonly ephemeralSecretForTest?: Uint8Array;
}

function header(type: number): Buffer {
  const bytes = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(bytes, 0);
  bytes[4] = type;
  return bytes;
}

export function isBleHandshakeMessage(message: Uint8Array): boolean {
  return message.byteLength >= HEADER_BYTES && Buffer.from(message.buffer, message.byteOffset, 4).equals(MAGIC);
}

export function bleHandshakeMessageKind(message: Uint8Array): BleHandshakeMessageKind {
  const input = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  if (!isBleHandshakeMessage(input) || input[5] !== 0 || input[6] !== 0 || input[7] !== 0) {
    throw new Error("Invalid BLE handshake header");
  }
  if (input[4] === TYPE_WATCH_HELLO && input.byteLength === HELLO_BYTES) return "watch-hello";
  if (input[4] === TYPE_BRIDGE_HELLO && input.byteLength === HELLO_BYTES + TAG_BYTES) return "bridge-hello";
  if (input[4] === TYPE_WATCH_FINISHED && input.byteLength === HEADER_BYTES + TAG_BYTES) return "watch-finished";
  throw new Error("Invalid BLE handshake message");
}

function ephemeralSecret(seam: Uint8Array | undefined): Buffer {
  const secret = Buffer.from(seam ?? randomBytes(PUBLIC_KEY_BYTES));
  if (secret.byteLength !== PUBLIC_KEY_BYTES) throw new Error("BLE handshake secret must be 32 bytes");
  return secret;
}

function publicKeyOf(secret: Uint8Array): Buffer {
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, secret]), format: "der", type: "pkcs8",
  });
  return Buffer.from(createPublicKey(privateKey).export({ format: "der", type: "spki" })).subarray(-PUBLIC_KEY_BYTES);
}

function sharedSecret(secret: Uint8Array, peerPublicKey: Uint8Array): Buffer {
  let shared: Buffer;
  try {
    shared = diffieHellman({
      privateKey: createPrivateKey({
        key: Buffer.concat([X25519_PKCS8_PREFIX, secret]), format: "der", type: "pkcs8",
      }),
      publicKey: createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, peerPublicKey]), format: "der", type: "spki",
      }),
    });
  } catch {
    throw new Error("BLE handshake key agreement failed");
  }
  // A low-order peer key forces an all-zero result regardless of our secret.
  if (shared.every((byte) => byte === 0)) throw new Error("BLE handshake key agreement failed");
  return shared;
}

interface KeySchedule {
  readonly bridgeTag: Buffer;
  readonly watchTag: Buffer;
  readonly keys: BleSessionKeys;
}

function keySchedule(authKey: Uint8Array, shared: Uint8Array, watchHello: Uint8Array,
                     bridgeHelloWithoutTag: Uint8Array): KeySchedule {
  const handshakeKey = deriveWatchKey(authKey, WATCH_KEY_LABELS.bleHandshake);
  const transcript = createHash("sha256").update(watchHello).update(bridgeHelloWithoutTag).digest();
  const expand = (label: string): Buffer => Buffer.from(hkdfSync(
    "sha256", shared, handshakeKey, Buffer.concat([Buffer.from(label, "utf8"), transcript]), 32));
  try {
    return {
      bridgeTag: expand(LABEL_BRIDGE_FINISHED),
      watchTag: expand(LABEL_WATCH_FINISHED),
      keys: { watchToBridge: expand(LABEL_WATCH_TO_BRIDGE), bridgeToWatch: expand(LABEL_BRIDGE_TO_WATCH) },
    };
  } finally {
    handshakeKey.fill(0);
  }
}

/**
 * Bridge side: answer a watch-hello. Nothing is trusted yet when this returns -
 * the record keys are released only by `complete()`.
 */
export function respondToBleWatchHello(
  watchHello: Uint8Array,
  authKey: Uint8Array,
  seams: BleHandshakeTestSeams = {},
): { readonly bridgeHello: Buffer; readonly pending: PendingBleSession } {
  if (bleHandshakeMessageKind(watchHello) !== "watch-hello") throw new Error("Expected a BLE watch-hello");
  const hello = Buffer.from(watchHello);
  const nonce = Buffer.from(seams.nonceForTest ?? randomBytes(NONCE_BYTES));
  if (nonce.byteLength !== NONCE_BYTES) throw new Error("BLE handshake nonce must be 16 bytes");
  const secret = ephemeralSecret(seams.ephemeralSecretForTest);
  const core = Buffer.concat([header(TYPE_BRIDGE_HELLO), nonce, publicKeyOf(secret)]);
  const shared = sharedSecret(secret, hello.subarray(HEADER_BYTES + NONCE_BYTES));
  secret.fill(0);
  const schedule = keySchedule(authKey, shared, hello, core);
  shared.fill(0);
  let completed = false;
  return {
    bridgeHello: Buffer.concat([core, schedule.bridgeTag]),
    pending: {
      complete(watchFinished: Uint8Array): BleSessionKeys {
        if (completed) throw new Error("BLE handshake was already completed");
        if (bleHandshakeMessageKind(watchFinished) !== "watch-finished") {
          throw new Error("Expected a BLE watch-finished");
        }
        const tag = Buffer.from(watchFinished).subarray(HEADER_BYTES);
        if (!timingSafeEqual(tag, schedule.watchTag)) {
          throw new Error("BLE handshake authentication failed: the peer does not hold this Watch's pairing key");
        }
        completed = true;
        return schedule.keys;
      },
    },
  };
}

/**
 * Watch side of the same exchange. The firmware implements this in
 * `watch_bridge_ble_session.cpp`; this copy exists so the Bridge tests can
 * drive the server end to end and so both implementations can be pinned to the
 * same byte-exact vectors.
 */
export class BleWatchHandshake {
  readonly hello: Buffer;
  readonly #authKey: Buffer;
  readonly #secret: Buffer;

  constructor(authKey: Uint8Array, seams: BleHandshakeTestSeams = {}) {
    const nonce = Buffer.from(seams.nonceForTest ?? randomBytes(NONCE_BYTES));
    if (nonce.byteLength !== NONCE_BYTES) throw new Error("BLE handshake nonce must be 16 bytes");
    this.#authKey = Buffer.from(authKey);
    this.#secret = ephemeralSecret(seams.ephemeralSecretForTest);
    this.hello = Buffer.concat([header(TYPE_WATCH_HELLO), nonce, publicKeyOf(this.#secret)]);
  }

  finish(bridgeHello: Uint8Array): { readonly watchFinished: Buffer; readonly keys: BleSessionKeys } {
    if (bleHandshakeMessageKind(bridgeHello) !== "bridge-hello") throw new Error("Expected a BLE bridge-hello");
    const message = Buffer.from(bridgeHello);
    const core = message.subarray(0, HELLO_BYTES);
    const shared = sharedSecret(this.#secret, core.subarray(HEADER_BYTES + NONCE_BYTES));
    const schedule = keySchedule(this.#authKey, shared, this.hello, core);
    shared.fill(0);
    if (!timingSafeEqual(message.subarray(HELLO_BYTES), schedule.bridgeTag)) {
      throw new Error("BLE handshake authentication failed: the peer does not hold this Watch's pairing key");
    }
    return { watchFinished: Buffer.concat([header(TYPE_WATCH_FINISHED), schedule.watchTag]), keys: schedule.keys };
  }
}

export const bleHandshakeConstants = {
  watchHelloBytes: HELLO_BYTES,
  bridgeHelloBytes: HELLO_BYTES + TAG_BYTES,
  watchFinishedBytes: HEADER_BYTES + TAG_BYTES,
};
