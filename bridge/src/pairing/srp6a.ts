import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const N_HEX = [
  "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E",
  "3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE",
  "9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED5290770",
  "96966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF69558171839",
  "95497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6",
  "E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200CBBE117577A615D6C77",
  "0988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF",
].join("");

export const SRP_N = BigInt(`0x${N_HEX}`);
export const SRP_G = 5n;
export const SRP_WIDTH = N_HEX.length / 2;

function mod(value: bigint, modulus: bigint): bigint {
  const result = value % modulus;
  return result < 0n ? result + modulus : result;
}

export function bigIntToMinimalBytes(value: bigint): Buffer {
  if (value < 0n) throw new Error("negative integers are unsupported");
  if (value === 0n) return Buffer.from([0]);
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  return Buffer.from(hex, "hex");
}

export function bytesToBigInt(value: Uint8Array): bigint {
  const bytes = Buffer.from(value);
  return bytes.byteLength === 0 ? 0n : BigInt(`0x${bytes.toString("hex")}`);
}

function leftPad(value: Uint8Array, width: number): Buffer {
  const bytes = Buffer.from(value);
  if (bytes.byteLength > width) throw new Error("integer exceeds SRP width");
  return Buffer.concat([Buffer.alloc(width - bytes.byteLength), bytes]);
}

function sha512(...parts: Uint8Array[]): Buffer {
  const hash = createHash("sha512");
  for (const part of parts) hash.update(part);
  return hash.digest();
}

function hashInteger(...parts: Uint8Array[]): bigint {
  return bytesToBigInt(sha512(...parts));
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  if (modulus <= 0n || exponent < 0n) throw new Error("invalid modular exponentiation input");
  let result = 1n;
  let factor = mod(base, modulus);
  let power = exponent;
  while (power > 0n) {
    if ((power & 1n) === 1n) result = (result * factor) % modulus;
    factor = (factor * factor) % modulus;
    power >>= 1n;
  }
  return result;
}

function calculateX(salt: bigint, username: string, password: string): bigint {
  const identity = Buffer.from(`${username}:${password}`, "utf8");
  return hashInteger(bigIntToMinimalBytes(salt), sha512(identity));
}

function calculateMultiplier(): bigint {
  return hashInteger(
    leftPad(bigIntToMinimalBytes(SRP_N), SRP_WIDTH),
    leftPad(bigIntToMinimalBytes(SRP_G), SRP_WIDTH),
  );
}

function xorHashNAndG(): Buffer {
  const hashN = sha512(bigIntToMinimalBytes(SRP_N));
  const hashG = sha512(leftPad(bigIntToMinimalBytes(SRP_G), SRP_WIDTH));
  return Buffer.from(hashN.map((value, index) => value ^ hashG[index]));
}

export interface SrpChallengeResult {
  clientProof: Buffer;
  sessionKey: Buffer;
  expectedDeviceProof: Buffer;
}

export class EspressifSrp6aClient {
  readonly username: string;
  readonly clientPublicKey: Buffer;
  readonly ephemeralSecret: Buffer;
  #password: string;
  #a: bigint;
  #A: bigint;
  #challenge?: SrpChallengeResult;

  constructor(username: string, password: string, ephemeralSecret?: Uint8Array) {
    if (!username || !password) throw new Error("SRP username and password are required");
    this.username = username;
    this.#password = password;
    const generated = ephemeralSecret ? Buffer.from(ephemeralSecret) : randomBytes(32);
    if (generated.byteLength !== 32) throw new Error("SRP ephemeral secret must be 32 bytes");
    generated[0] |= 0x80;
    this.ephemeralSecret = Buffer.from(generated);
    this.#a = bytesToBigInt(generated);
    this.#A = modPow(SRP_G, this.#a, SRP_N);
    this.clientPublicKey = bigIntToMinimalBytes(this.#A);
  }

  processChallenge(deviceSalt: Uint8Array, devicePublicKey: Uint8Array): SrpChallengeResult {
    const salt = bytesToBigInt(deviceSalt);
    const B = bytesToBigInt(devicePublicKey);
    if (B % SRP_N === 0n) throw new Error("unsafe SRP device public key");

    const u = hashInteger(
      leftPad(bigIntToMinimalBytes(this.#A), SRP_WIDTH),
      leftPad(bigIntToMinimalBytes(B), SRP_WIDTH),
    );
    if (u === 0n) throw new Error("unsafe SRP scrambling parameter");

    const x = calculateX(salt, this.username, this.#password);
    const verifier = modPow(SRP_G, x, SRP_N);
    const sharedSecret = modPow(B - calculateMultiplier() * verifier, this.#a + u * x, SRP_N);
    const sessionKey = sha512(bigIntToMinimalBytes(sharedSecret));
    const clientProof = sha512(
      xorHashNAndG(),
      sha512(Buffer.from(this.username, "utf8")),
      bigIntToMinimalBytes(salt),
      bigIntToMinimalBytes(this.#A),
      bigIntToMinimalBytes(B),
      sessionKey,
    );
    const expectedDeviceProof = sha512(
      bigIntToMinimalBytes(this.#A),
      clientProof,
      sessionKey,
    );
    this.#challenge = { clientProof, sessionKey, expectedDeviceProof };
    return {
      clientProof: Buffer.from(clientProof),
      sessionKey: Buffer.from(sessionKey),
      expectedDeviceProof: Buffer.from(expectedDeviceProof),
    };
  }

  verifyDeviceProof(deviceProof: Uint8Array): Buffer {
    if (!this.#challenge) throw new Error("SRP challenge has not been processed");
    const received = Buffer.from(deviceProof);
    const expected = this.#challenge.expectedDeviceProof;
    if (received.byteLength !== expected.byteLength || !timingSafeEqual(received, expected)) {
      throw new Error("invalid SRP device proof");
    }
    return Buffer.from(this.#challenge.sessionKey);
  }
}

export function createSrpServerChallengeForTest(
  username: string,
  password: string,
  saltBytes: Uint8Array,
  serverSecret: bigint,
): { devicePublicKey: Buffer; verifier: Buffer } {
  const salt = bytesToBigInt(saltBytes);
  const verifier = modPow(SRP_G, calculateX(salt, username, password), SRP_N);
  const publicKey = mod(calculateMultiplier() * verifier + modPow(SRP_G, serverSecret, SRP_N), SRP_N);
  return { devicePublicKey: bigIntToMinimalBytes(publicKey), verifier: bigIntToMinimalBytes(verifier) };
}
