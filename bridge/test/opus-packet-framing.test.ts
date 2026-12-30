import assert from "node:assert/strict";
import test from "node:test";

import { OpusPacketFramer } from "../src/asr/opus-packet-framing.ts";

function framed(...packets: readonly number[][]): Uint8Array {
  const total = packets.reduce((sum, packet) => sum + 2 + packet.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const packet of packets) {
    out[offset] = packet.length & 0xff;
    out[offset + 1] = (packet.length >> 8) & 0xff;
    out.set(packet, offset + 2);
    offset += 2 + packet.length;
  }
  return out;
}

test("whole packets are recovered from one chunk", () => {
  const framer = new OpusPacketFramer();
  const packets = framer.push(framed([1, 2, 3], [4, 5]));
  assert.deepEqual(packets.map((p) => [...p]), [[1, 2, 3], [4, 5]]);
});

test("a packet split across two chunks is rejoined, not dropped", () => {
  // The device sends fixed-size transfer windows, so a packet can straddle two
  // of them; emitting the fragment would produce an undecodable Ogg page.
  const framer = new OpusPacketFramer();
  const whole = framed([9, 8, 7, 6, 5]);
  assert.deepEqual(framer.push(whole.subarray(0, 4)), []);
  const packets = framer.push(whole.subarray(4));
  assert.deepEqual(packets.map((p) => [...p]), [[9, 8, 7, 6, 5]]);
});

test("a length prefix split across chunks is handled", () => {
  const framer = new OpusPacketFramer();
  const whole = framed([1, 2]);
  assert.deepEqual(framer.push(whole.subarray(0, 1)), []);
  const packets = framer.push(whole.subarray(1));
  assert.deepEqual(packets.map((p) => [...p]), [[1, 2]]);
});

test("an implausible length is refused rather than buffered forever", () => {
  const framer = new OpusPacketFramer();
  const bogus = new Uint8Array([0xff, 0xff, 1, 2, 3]); // 65535 bytes claimed
  assert.throws(() => framer.push(bogus), /packet length/iu);
});

test("a zero length is refused", () => {
  const framer = new OpusPacketFramer();
  assert.throws(() => framer.push(new Uint8Array([0, 0])), /packet length/iu);
});

test("pending bytes are reported so a truncated upload can be detected", () => {
  const framer = new OpusPacketFramer();
  framer.push(framed([1, 2, 3]).subarray(0, 3));
  assert.ok(framer.pendingBytes > 0);
  assert.equal(new OpusPacketFramer().pendingBytes, 0);
});
