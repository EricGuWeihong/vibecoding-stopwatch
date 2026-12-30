import { hkdfSync } from "node:crypto";

/**
 * Purpose labels for every key derived from the 32-byte pairing key (`authKey`).
 *
 * The pairing key itself never authenticates or encrypts anything. Each use
 * gets its own HKDF-SHA256 output, so a weakness in one construction (for
 * example a nonce collision in an AEAD) cannot be turned against another, and
 * the same bytes are never both an HMAC key and an AES key.
 *
 * The firmware derives the same keys in `watch_bridge_kdf.cpp`; the labels are
 * part of the wire contract and must change together on both sides.
 */
export const WATCH_KEY_LABELS = {
  /** HMAC-SHA256 key for Bridge envelopes. */
  envelopeMac: "vibecoding/v2/envelope-mac",
  /** Authenticates the BLE link handshake and seeds its per-link record keys. */
  bleHandshake: "vibecoding/v2/ble-handshake",
  /** Source of the advertised BLE name suffix. */
  bleAdvertisedName: "vibecoding/v2/ble-adv-name",
  /** AES-256-GCM key for the USB Wi-Fi maintenance payload. */
  maintenanceAead: "vibecoding/v2/maintenance-aead",
} as const;

export type WatchKeyLabel = typeof WATCH_KEY_LABELS[keyof typeof WATCH_KEY_LABELS];

export const WATCH_AUTH_KEY_BYTES = 32;

export function assertWatchAuthKey(authKey: Uint8Array): void {
  if (authKey.byteLength !== WATCH_AUTH_KEY_BYTES || authKey.every((byte) => byte === 0)) {
    throw new Error("Watch pairing key must be 32 non-zero bytes");
  }
}

/**
 * HKDF-SHA256 (RFC 5869) with an empty salt and the label as `info`.
 *
 * `authKey` is already uniformly random, so the extract step adds no entropy;
 * it is kept so the construction is exactly the standard one and can be
 * checked against any HKDF implementation.
 */
export function deriveWatchKey(authKey: Uint8Array, label: WatchKeyLabel): Buffer {
  assertWatchAuthKey(authKey);
  return Buffer.from(hkdfSync("sha256", authKey, Buffer.alloc(0), Buffer.from(label, "utf8"), 32));
}
