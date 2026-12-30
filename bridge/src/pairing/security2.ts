import { createCipheriv, createDecipheriv } from "node:crypto";

import { decodeFields, encodeBytesField, encodeUintField, requireBytes, requireUint } from "./protobuf.ts";
import { EspressifSrp6aClient } from "./srp6a.ts";

const SECURITY_SCHEME_2 = 2;
const SEC2_COMMAND0 = 0;
const SEC2_RESPONSE0 = 1;
const SEC2_COMMAND1 = 2;
const SEC2_RESPONSE1 = 3;
const STATUS_SUCCESS = 0;
const AES_TAG_BYTES = 16;

function encodeSession(sec2Payload: Buffer): Buffer {
  return Buffer.concat([encodeUintField(2, SECURITY_SCHEME_2), encodeBytesField(12, sec2Payload)]);
}

function decodeSec2Session(input: Uint8Array): { messageType: bigint; payload: ReturnType<typeof decodeFields> } {
  const session = decodeFields(input);
  if (requireUint(session, 2) !== BigInt(SECURITY_SCHEME_2)) throw new Error("unexpected security scheme");
  const sec2 = decodeFields(requireBytes(session, 12));
  const messageType = requireUint(sec2, 1, 0n);
  const payloadField = 20 + Number(messageType);
  return { messageType, payload: decodeFields(requireBytes(sec2, payloadField)) };
}

function incrementNonce(nonce: Buffer): void {
  const counter = nonce.readUInt32BE(8);
  if (counter === 0xffffffff) throw new Error("Security2 nonce counter overflow");
  nonce.writeUInt32BE(counter + 1, 8);
}

export class EspressifSecurity2Client {
  readonly srp: EspressifSrp6aClient;
  #state: "initial" | "awaiting-response0" | "awaiting-response1" | "established" = "initial";
  #sessionKey?: Buffer;
  #nonce?: Buffer;

  constructor(username: string, password: string, ephemeralSecret?: Uint8Array) {
    this.srp = new EspressifSrp6aClient(username, password, ephemeralSecret);
  }

  createCommand0(): Buffer {
    if (this.#state !== "initial") throw new Error("Security2 command0 is out of sequence");
    const command = Buffer.concat([
      encodeBytesField(1, Buffer.from(this.srp.username, "utf8")),
      encodeBytesField(2, this.srp.clientPublicKey),
    ]);
    const sec2 = encodeBytesField(20, command); // msg=0 is omitted by proto3.
    this.#state = "awaiting-response0";
    return encodeSession(sec2);
  }

  processResponse0(input: Uint8Array): Buffer {
    if (this.#state !== "awaiting-response0") throw new Error("Security2 response0 is out of sequence");
    const decoded = decodeSec2Session(input);
    if (decoded.messageType !== BigInt(SEC2_RESPONSE0)) throw new Error("unexpected Security2 response0 type");
    if (requireUint(decoded.payload, 1, 0n) !== BigInt(STATUS_SUCCESS)) throw new Error("Security2 response0 failed");
    const challenge = this.srp.processChallenge(requireBytes(decoded.payload, 3), requireBytes(decoded.payload, 2));
    const command = encodeBytesField(1, challenge.clientProof);
    const sec2 = Buffer.concat([encodeUintField(1, SEC2_COMMAND1), encodeBytesField(22, command)]);
    this.#state = "awaiting-response1";
    return encodeSession(sec2);
  }

  processResponse1(input: Uint8Array): void {
    if (this.#state !== "awaiting-response1") throw new Error("Security2 response1 is out of sequence");
    const decoded = decodeSec2Session(input);
    if (decoded.messageType !== BigInt(SEC2_RESPONSE1)) throw new Error("unexpected Security2 response1 type");
    if (requireUint(decoded.payload, 1, 0n) !== BigInt(STATUS_SUCCESS)) throw new Error("Security2 response1 failed");
    this.#sessionKey = this.srp.verifyDeviceProof(requireBytes(decoded.payload, 2)).subarray(0, 32);
    const nonce = requireBytes(decoded.payload, 3);
    if (nonce.byteLength !== 12) throw new Error("Security2 nonce must be 12 bytes");
    this.#nonce = Buffer.from(nonce);
    this.#state = "established";
  }

  encrypt(plaintext: Uint8Array): Buffer {
    const { key, nonce } = this.#requireCipherState();
    const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: AES_TAG_BYTES });
    const output = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    incrementNonce(nonce);
    return output;
  }

  decrypt(ciphertextAndTag: Uint8Array): Buffer {
    const { key, nonce } = this.#requireCipherState();
    const input = Buffer.from(ciphertextAndTag);
    if (input.byteLength < AES_TAG_BYTES) throw new Error("Security2 ciphertext is truncated");
    const ciphertext = input.subarray(0, input.byteLength - AES_TAG_BYTES);
    const tag = input.subarray(input.byteLength - AES_TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: AES_TAG_BYTES });
    decipher.setAuthTag(tag);
    const output = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    incrementNonce(nonce);
    return output;
  }

  get established(): boolean {
    return this.#state === "established";
  }

  #requireCipherState(): { key: Buffer; nonce: Buffer } {
    if (this.#state !== "established" || !this.#sessionKey || !this.#nonce) {
      throw new Error("Security2 session is not established");
    }
    return { key: this.#sessionKey, nonce: this.#nonce };
  }
}

export const security2TestEncoding = {
  encodeResponse0(devicePublicKey: Uint8Array, deviceSalt: Uint8Array): Buffer {
    const response = Buffer.concat([
      encodeUintField(1, STATUS_SUCCESS),
      encodeBytesField(2, devicePublicKey),
      encodeBytesField(3, deviceSalt),
    ]);
    return encodeSession(Buffer.concat([encodeUintField(1, SEC2_RESPONSE0), encodeBytesField(21, response)]));
  },
  encodeResponse1(deviceProof: Uint8Array, nonce: Uint8Array): Buffer {
    const response = Buffer.concat([
      encodeUintField(1, STATUS_SUCCESS),
      encodeBytesField(2, deviceProof),
      encodeBytesField(3, nonce),
    ]);
    return encodeSession(Buffer.concat([encodeUintField(1, SEC2_RESPONSE1), encodeBytesField(23, response)]));
  },
};
