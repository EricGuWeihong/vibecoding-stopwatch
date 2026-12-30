import assert from "node:assert/strict";
import test from "node:test";

import { PairingUsbFrameDecoder, encodePairingUsbFrame } from "../src/pairing/usb-frame.ts";

test("USB pairing frame survives chunking and interleaved serial logs", () => {
  const encoded = encodePairingUsbFrame({
    kind: 1,
    sessionId: 0x10203040,
    requestId: 7,
    status: 0,
    endpoint: "prov-session",
    payload: Buffer.from("secure-payload"),
  });
  const decoder = new PairingUsbFrameDecoder();
  assert.deepEqual(decoder.push(Buffer.concat([Buffer.from("I (123) normal log\n"), encoded.subarray(0, 9)])), []);
  const frames = decoder.push(encoded.subarray(9));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].endpoint, "prov-session");
  assert.equal(frames[0].sessionId, 0x10203040);
  assert.equal(frames[0].payload.toString(), "secure-payload");
});

test("USB pairing decoder resynchronizes after corrupt and oversized frames", () => {
  const valid = encodePairingUsbFrame({ kind: 2, sessionId: 1, requestId: 2, status: -1, endpoint: "vibe-config", payload: Buffer.alloc(0) });
  const corrupt = Buffer.from(valid);
  corrupt[corrupt.length - 1] ^= 0xff;
  const oversizedHeader = Buffer.from(valid.subarray(0, 28));
  oversizedHeader.writeUInt32BE(8193, 16);
  const decoder = new PairingUsbFrameDecoder();
  const frames = decoder.push(Buffer.concat([corrupt, oversizedHeader, Buffer.from("noise"), valid]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].requestId, 2);
  assert.equal(frames[0].status, -1);
});

test("USB pairing encoder enforces strict endpoint and payload bounds", () => {
  const base = { kind: 1 as const, sessionId: 1, requestId: 1, status: 0, endpoint: "prov-session", payload: Buffer.alloc(0) };
  assert.throws(() => encodePairingUsbFrame({ ...base, endpoint: "" }), /endpoint/);
  assert.throws(() => encodePairingUsbFrame({ ...base, payload: Buffer.alloc(8193) }), /limit/);
});
