import { createCipheriv, createDecipheriv } from "node:crypto";

/**
 * BLE record layer, version 2: AES-256-GCM under a key that exists for one
 * authenticated link and one direction (see ble-session.ts).
 *
 * Version 1 used one static key, HMAC(authKey, label), for both directions and
 * for the lifetime of the pairing, with a random nonce. A captured record could
 * be decrypted again and again, on any later connection. Here the nonce is a
 * per-direction counter that must strictly increase, so a record is accepted at
 * most once on the link it was made for and not at all on any other.
 *
 *   0   "VCB2"
 *   4   version (2)
 *   5   direction (1 watch-to-bridge, 2 bridge-to-watch)
 *   6   reserved (0, 0)
 *   8   GCM nonce: four zero bytes, then the record counter as uint64 BE
 *   20  plaintext length, uint32 BE
 *   24  ciphertext, then the 16-byte tag. The 24-byte header is the AAD.
 */
const MAGIC = Buffer.from("VCB2", "ascii");
const LEGACY_MAGIC = Buffer.from("VCB1", "ascii");
const VERSION = 2;
const HEADER_BYTES = 24;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const MAX_PLAINTEXT_BYTES = 64 * 1024;
const MAX_COUNTER = 0xffff_ffff_ffff_ffffn;

export type BleRecordDirection = "watch-to-bridge" | "bridge-to-watch";

function directionByte(direction: BleRecordDirection): number {
  return direction === "watch-to-bridge" ? 1 : 2;
}

function assertRecordKey(key: Uint8Array): void {
  if (key.byteLength !== KEY_BYTES || key.every((byte) => byte === 0)) {
    throw new Error("BLE record key must be 32 non-zero bytes");
  }
}

/** True for a record from firmware that predates the link handshake. */
export function isLegacyBleSecureRecord(record: Uint8Array): boolean {
  return record.byteLength >= 4 && Buffer.from(record.buffer, record.byteOffset, 4).equals(LEGACY_MAGIC);
}

/** `counter` must be greater than every counter already used with `key`. */
export function encodeBleSecureRecord(
  plaintext: Uint8Array,
  key: Uint8Array,
  direction: BleRecordDirection,
  counter: bigint,
): Uint8Array {
  assertRecordKey(key);
  if (plaintext.byteLength === 0 || plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error("BLE secure record plaintext has an invalid size");
  }
  if (counter <= 0n || counter > MAX_COUNTER) throw new Error("BLE secure record counter is out of range");
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header[4] = VERSION;
  header[5] = directionByte(direction);
  header.writeBigUInt64BE(counter, 12);
  header.writeUInt32BE(plaintext.byteLength, 20);
  const cipher = createCipheriv("aes-256-gcm", key, header.subarray(8, 8 + NONCE_BYTES), { authTagLength: TAG_BYTES });
  cipher.setAAD(header);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([header, ciphertext, cipher.getAuthTag()]);
}

/**
 * Opens a record whose counter is greater than `lastCounter` and returns that
 * counter for the caller to remember. Anything at or below it is a replay.
 */
export function decodeBleSecureRecord(
  record: Uint8Array,
  key: Uint8Array,
  expectedDirection: BleRecordDirection,
  lastCounter: bigint,
): { readonly plaintext: Uint8Array; readonly counter: bigint } {
  assertRecordKey(key);
  const input = Buffer.from(record);
  if (input.byteLength < HEADER_BYTES + TAG_BYTES || !input.subarray(0, 4).equals(MAGIC) ||
      input[4] !== VERSION || input[5] !== directionByte(expectedDirection) || input[6] !== 0 || input[7] !== 0 ||
      input.readUInt32BE(8) !== 0) {
    throw new Error("Invalid BLE secure record header");
  }
  const plaintextBytes = input.readUInt32BE(20);
  if (plaintextBytes === 0 || plaintextBytes > MAX_PLAINTEXT_BYTES ||
      input.byteLength !== HEADER_BYTES + plaintextBytes + TAG_BYTES) {
    throw new Error("Invalid BLE secure record size");
  }
  const counter = input.readBigUInt64BE(12);
  if (counter <= lastCounter) throw new Error("BLE secure record replay rejected");
  const ciphertext = input.subarray(HEADER_BYTES, HEADER_BYTES + plaintextBytes);
  const decipher = createDecipheriv("aes-256-gcm", key, input.subarray(8, 8 + NONCE_BYTES),
    { authTagLength: TAG_BYTES });
  decipher.setAAD(input.subarray(0, HEADER_BYTES));
  decipher.setAuthTag(input.subarray(HEADER_BYTES + plaintextBytes));
  return { plaintext: Buffer.concat([decipher.update(ciphertext), decipher.final()]), counter };
}

export const bleSecureRecordConstants = {
  headerBytes: HEADER_BYTES,
  tagBytes: TAG_BYTES,
  maxPlaintextBytes: MAX_PLAINTEXT_BYTES,
};
