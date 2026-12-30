import assert from "node:assert/strict";
import test from "node:test";

import {
  decodeFields,
  encodeBytesField,
  encodeUintField,
  requireBytes,
  requireUint,
} from "../src/pairing/protobuf.ts";

test("minimal protobuf codec round-trips Security2 field shapes", () => {
  const encoded = Buffer.concat([
    encodeUintField(2, 2),
    encodeBytesField(12, Buffer.concat([encodeUintField(1, 3), encodeBytesField(23, Buffer.from("proof"))])),
  ]);
  const session = decodeFields(encoded);
  assert.equal(requireUint(session, 2), 2n);
  const sec2 = decodeFields(requireBytes(session, 12));
  assert.equal(requireUint(sec2, 1), 3n);
  assert.equal(requireBytes(sec2, 23).toString(), "proof");
});

test("protobuf codec rejects truncation, unsupported wire types and oversized input", () => {
  assert.throws(() => decodeFields(Buffer.from([0x0a, 0x02, 0x01])), /truncated/);
  assert.throws(() => decodeFields(Buffer.from([0x0d, 0, 0, 0, 0])), /wire type/);
  assert.throws(() => decodeFields(Buffer.alloc(9), 8), /exceeds limit/);
  assert.throws(() => requireBytes(decodeFields(Buffer.concat([encodeBytesField(1, Buffer.alloc(0)), encodeBytesField(1, Buffer.alloc(0))])), 1), /duplicate/);
});
