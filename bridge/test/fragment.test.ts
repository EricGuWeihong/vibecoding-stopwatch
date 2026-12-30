import assert from "node:assert/strict";
import test from "node:test";
import { FragmentReassembler, decodeFragment, fragmentMessage } from "../src/protocol/fragment.ts";

test("transport-neutral messages round-trip through negotiated BLE-sized frames", () => {
  const original = new TextEncoder().encode(JSON.stringify({ action: "turn.interrupt", turnId: "turn-1" }));
  const frames = fragmentMessage(42, original, 32);
  assert.equal(frames.length > 1, true);
  const reassembler = new FragmentReassembler();
  let result: Uint8Array | null = null;
  for (const frame of [...frames].reverse()) result = reassembler.push(frame) ?? result;
  assert.deepEqual(result, original);
});

test("fragment parser rejects oversized and conflicting input", () => {
  const frame = fragmentMessage(1, new Uint8Array([1, 2, 3]), 32)[0];
  assert.equal(decodeFragment(frame).header.start, true);
  assert.throws(() => new FragmentReassembler(2).push(frame));

  const frames = fragmentMessage(9, new Uint8Array(40).fill(7), 32);
  const reassembler = new FragmentReassembler();
  reassembler.push(frames[0]);
  const conflicting = frames[0].slice();
  conflicting[conflicting.length - 1] = 8;
  assert.throws(() => reassembler.push(conflicting));
});

test("fragment reassembly is bounded and connection cleanup releases pending bytes", () => {
  const reassembler = new FragmentReassembler(64, 1, 64);
  const first = fragmentMessage(1, new Uint8Array(40).fill(1), 32);
  const second = fragmentMessage(2, new Uint8Array(40).fill(2), 32);
  reassembler.push(first[0]);
  assert.equal(reassembler.pendingBytes, 16);
  assert.throws(() => reassembler.push(second[0]), /Too many/);
  reassembler.clear();
  assert.equal(reassembler.pendingBytes, 0);
  let result: Uint8Array | null = null;
  for (const frame of second) result = reassembler.push(frame) ?? result;
  assert.deepEqual(result, new Uint8Array(40).fill(2));
  assert.equal(reassembler.pendingBytes, 0);
});
