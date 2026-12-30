import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeBleSecureRecord,
  encodeBleSecureRecord,
  isLegacyBleSecureRecord,
} from "../src/transport/ble-secure-record.ts";

// The watch-to-bridge key of the handshake vector in ble-session.test.ts.
const key = Buffer.from("c2f384fc4928c808da64e02a6293b55a9d75598c184f503d77b02ce055dcf1ca", "hex");
const otherDirectionKey = Buffer.from("f96a64f2d848ff68909ba79be6395d4e8f15119cc77ef9c897c6c0455bda0480", "hex");
const plaintext = Buffer.from("authenticated snapshot", "utf8");

test("BLE secure record encrypts deterministically for the firmware golden vector", () => {
  const record = encodeBleSecureRecord(plaintext, key, "watch-to-bridge", 1n);
  assert.equal(Buffer.from(record).toString("hex"),
    "564342320201000000000000000000000000000100000016" +
    "c18fb54ca021d088df64efddd70d1cab6d1934c4ac02" +
    "cf46a58cb11bb6e89f97837daf7ae4f4");
  const opened = decodeBleSecureRecord(record, key, "watch-to-bridge", 0n);
  assert.equal(Buffer.from(opened.plaintext).toString(), "authenticated snapshot");
  assert.equal(opened.counter, 1n);
});

test("a BLE record is accepted once: the counter must move forward", () => {
  // The reviewer decrypted one captured v1 record repeatedly. The receiver now
  // remembers the highest counter and refuses anything at or below it.
  const first = encodeBleSecureRecord(plaintext, key, "watch-to-bridge", 1n);
  const third = encodeBleSecureRecord(plaintext, key, "watch-to-bridge", 3n);
  let last = decodeBleSecureRecord(first, key, "watch-to-bridge", 0n).counter;
  assert.throws(() => decodeBleSecureRecord(first, key, "watch-to-bridge", last), /replay/);
  last = decodeBleSecureRecord(third, key, "watch-to-bridge", last).counter;
  assert.equal(last, 3n);
  assert.throws(() => decodeBleSecureRecord(first, key, "watch-to-bridge", last), /replay/);
  assert.throws(() => decodeBleSecureRecord(encodeBleSecureRecord(plaintext, key, "watch-to-bridge", 2n),
    key, "watch-to-bridge", last), /replay/);
  // The counter is authenticated: rewriting it to look newer breaks the tag.
  const renumbered = Buffer.from(first);
  renumbered.writeBigUInt64BE(9n, 12);
  assert.throws(() => decodeBleSecureRecord(renumbered, key, "watch-to-bridge", last));
});

test("BLE secure record rejects tampering, the wrong direction, another link's key and bad input", () => {
  const record = encodeBleSecureRecord(Buffer.from("command"), key, "bridge-to-watch", 1n);
  assert.throws(() => decodeBleSecureRecord(record, key, "watch-to-bridge", 0n), /header/);
  const tampered = Buffer.from(record);
  tampered[30] ^= 1;
  assert.throws(() => decodeBleSecureRecord(tampered, key, "bridge-to-watch", 0n));
  // A record sealed for one direction (or one link) does not open under the other key.
  assert.throws(() => decodeBleSecureRecord(record, otherDirectionKey, "bridge-to-watch", 0n));
  assert.throws(() => encodeBleSecureRecord(Buffer.from("x"), new Uint8Array(32), "watch-to-bridge", 1n), /non-zero/);
  assert.throws(() => encodeBleSecureRecord(Buffer.from("x"), key, "watch-to-bridge", 0n), /counter/);
  assert.throws(() => encodeBleSecureRecord(Buffer.alloc(0), key, "watch-to-bridge", 1n), /size/);
});

test("a version 1 record is recognised so the error can name old firmware", () => {
  const legacy = Buffer.from("5643423101010000000102030405060708090a0b00000016", "hex");
  assert.equal(isLegacyBleSecureRecord(legacy), true);
  assert.equal(isLegacyBleSecureRecord(encodeBleSecureRecord(plaintext, key, "watch-to-bridge", 1n)), false);
  assert.throws(() => decodeBleSecureRecord(Buffer.concat([legacy, Buffer.alloc(38)]), key, "watch-to-bridge", 0n),
    /header/);
});
