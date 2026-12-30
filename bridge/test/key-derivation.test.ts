import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import { deriveWatchKey, WATCH_KEY_LABELS } from "../src/protocol/key-derivation.ts";

const key = new Uint8Array(32).fill(0x5a);

// The same vectors are asserted by the firmware host fixture
// (tests/watch_bridge_session_crypto_test.cpp) against the mbedTLS implementation.
const vectors: Readonly<Record<keyof typeof WATCH_KEY_LABELS, string>> = {
  envelopeMac: "705a12bfbe6fa58afead70dd0789ce02dc30c8189793721297e4dbb6570d868f",
  bleHandshake: "58336ea94a887e0fd6259ad6ec9195fb28f8ef9e7415250d2473a6675721d619",
  bleAdvertisedName: "dbbfac11933577cdb40aec29e6c9517722b58d2a349c6b4ee7bdbb6edc74917e",
  maintenanceAead: "101a2f54267dbd57300b1d430315e25a0429160870ab3af95d0c5c345987e4ef",
};

test("every use of the pairing key has its own labelled HKDF-SHA256 key", () => {
  const derived = new Set<string>();
  for (const [name, label] of Object.entries(WATCH_KEY_LABELS)) {
    const hex = deriveWatchKey(key, label).toString("hex");
    assert.equal(hex, vectors[name as keyof typeof WATCH_KEY_LABELS], name);
    derived.add(hex);
  }
  assert.equal(derived.size, Object.keys(WATCH_KEY_LABELS).length);
  assert.equal(derived.has(Buffer.from(key).toString("hex")), false);
});

test("the derivation is plain RFC 5869 with an empty salt, as the firmware computes it by hand", () => {
  const extract = createHmac("sha256", Buffer.alloc(32)).update(key).digest();
  const expand = createHmac("sha256", extract)
    .update(Buffer.concat([Buffer.from(WATCH_KEY_LABELS.envelopeMac, "utf8"), Buffer.of(1)])).digest();
  assert.equal(expand.toString("hex"), vectors.envelopeMac);
});

test("only a real 32-byte pairing key is accepted", () => {
  assert.throws(() => deriveWatchKey(new Uint8Array(32), WATCH_KEY_LABELS.envelopeMac), /32 non-zero bytes/);
  assert.throws(() => deriveWatchKey(new Uint8Array(31).fill(1), WATCH_KEY_LABELS.envelopeMac), /32 non-zero bytes/);
  assert.throws(() => deriveWatchKey(new Uint8Array(64).fill(1), WATCH_KEY_LABELS.envelopeMac), /32 non-zero bytes/);
});
