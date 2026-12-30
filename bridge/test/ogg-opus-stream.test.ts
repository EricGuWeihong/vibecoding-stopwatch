import assert from "node:assert/strict";
import test from "node:test";

import { OggOpusStream } from "../src/asr/ogg-opus-stream.ts";

const decoder = new TextDecoder();

function pages(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    assert.equal(decoder.decode(bytes.subarray(offset, offset + 4)), "OggS", `page at ${offset}`);
    const segments = bytes[offset + 26]!;
    let body = 0;
    for (let i = 0; i < segments; i += 1) body += bytes[offset + 27 + i]!;
    const total = 27 + segments + body;
    out.push(bytes.subarray(offset, offset + total));
    offset += total;
  }
  return out;
}

function u32le(page: Uint8Array, at: number): number {
  return (page[at]! | (page[at + 1]! << 8) | (page[at + 2]! << 16) | (page[at + 3]! << 24)) >>> 0;
}

// The reference CRC from the Ogg specification: 32-bit, polynomial 0x04c11db7,
// no reflection and zero initial/final XOR - deliberately not the common CRC-32.
function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (let index = 0; index < page.byteLength; index += 1) {
    // Bytes 22..25 hold the checksum itself and are treated as zero.
    const byte = index >= 22 && index <= 25 ? 0 : page[index]!;
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000_0000) !== 0 ? ((crc << 1) ^ 0x04c1_1db7) : (crc << 1);
      crc >>>= 0;
    }
  }
  return crc >>> 0;
}

test("the stream opens with the two mandatory Opus headers", () => {
  const stream = new OggOpusStream({ serialNumber: 0x1234_5678, sampleRate: 16_000, channels: 1 });
  const [idPage, commentPage, ...rest] = pages(stream.headers());

  assert.equal(rest.length, 0);
  // OpusHead: magic, version 1, channel count, and the original sample rate.
  const idBody = idPage!.subarray(28);
  assert.equal(decoder.decode(idBody.subarray(0, 8)), "OpusHead");
  assert.equal(idBody[8], 1);
  assert.equal(idBody[9], 1, "channel count");
  assert.equal(u32le(idBody, 12), 16_000, "input sample rate");
  assert.equal(decoder.decode(commentPage!.subarray(28, 36)), "OpusTags");

  // Both headers must be beginning-of-stream/continuation as the spec requires.
  assert.equal(idPage![5], 0x02, "first page carries the BOS flag");
  assert.equal(commentPage![5], 0x00);
});

test("audio packets carry a granule position advancing by frame duration", () => {
  const stream = new OggOpusStream({ serialNumber: 1, sampleRate: 16_000, channels: 1 });
  stream.headers();
  // 20ms frames: granule is counted in 48kHz samples regardless of input rate.
  assert.equal(pages(stream.push(new Uint8Array([1, 2, 3]), 20)).length, 0, "held back");
  const first = pages(stream.push(new Uint8Array([4, 5]), 20));
  assert.equal(first.length, 1);
  assert.equal(u32le(first[0]!, 6), 960, "first packet: 20ms at 48kHz");

  const second = pages(stream.push(new Uint8Array([6]), 20));
  assert.equal(u32le(second[0]!, 6), 1920, "second packet");
});

test("every emitted page carries a valid Ogg CRC", () => {
  const stream = new OggOpusStream({ serialNumber: 42, sampleRate: 16_000, channels: 1 });
  const header = stream.headers();
  stream.push(new Uint8Array([9, 9, 9]), 20);
  const all = [...pages(header), ...pages(stream.finish())];
  for (const page of all) {
    assert.equal(u32le(page, 22), oggCrc(page), "checksum mismatch");
  }
});

test("end-of-stream is flagged on the last audio page, never as an empty packet", () => {
  const stream = new OggOpusStream({ serialNumber: 7, sampleRate: 16_000, channels: 1 });
  stream.headers();
  stream.push(new Uint8Array([1]), 20);
  const emitted = pages(stream.finish());

  // opusinfo reports "Invalid zero byte packet" for a trailing empty page, and
  // Bailian rejected such a stream with FLOW:AUDIO_DECODE_ERROR.
  assert.equal(emitted.length, 1, "no extra empty page");
  assert.equal(emitted[0]![5], 0x04, "EOS flag rides the final audio page");
  assert.ok(emitted[0]!.byteLength > 27 + 1, "the page still carries its packet");
});

test("pre-skip comes from the encoder rather than a hard-coded guess", () => {
  // libopus reports 312 for a 20ms frame; a wrong value misaligns playback.
  const stream = new OggOpusStream({ serialNumber: 8, sampleRate: 16_000, channels: 1, preSkip: 312 });
  const [idPage] = pages(stream.headers());
  const body = idPage!.subarray(28);
  assert.equal(body[10]! | (body[11]! << 8), 312);
});

test("several packets share one page to keep container overhead low", () => {
  // One page per packet measured 36% overhead against opusenc's 7.5%.
  const stream = new OggOpusStream({
    serialNumber: 9, sampleRate: 16_000, channels: 1, packetsPerPage: 10,
  });
  stream.headers();
  let emitted = 0;
  for (let index = 0; index < 10; index += 1) {
    emitted += pages(stream.push(new Uint8Array([index + 1]), 20)).length;
  }
  assert.equal(emitted, 0, "nothing is flushed while a page is still fillable");
  // The 11th arrival proves the first ten are complete, so they can be written.
  assert.equal(pages(stream.push(new Uint8Array([11]), 20)).length, 1);

  const tail = pages(stream.finish());
  assert.equal(tail.length, 1, "the held-back packet is flushed with EOS");
  assert.equal(tail[0]![5], 0x04);
});

test("finish flushes buffered packets and marks them end-of-stream", () => {
  const stream = new OggOpusStream({
    serialNumber: 10, sampleRate: 16_000, channels: 1, packetsPerPage: 10,
  });
  stream.headers();
  stream.push(new Uint8Array([1]), 20);
  stream.push(new Uint8Array([2]), 20);
  const [flushed] = pages(stream.finish());
  assert.equal(flushed![5], 0x04, "EOS flag");
  assert.equal(flushed![26], 2, "both buffered packets are present");
});

test("a packet larger than one segment is split into 255-byte lacing values", () => {
  const stream = new OggOpusStream({ serialNumber: 3, sampleRate: 16_000, channels: 1 });
  stream.headers();
  stream.push(new Uint8Array(600), 20);
  const [page] = pages(stream.finish());
  const segments = page![26]!;
  assert.equal(segments, 3, "600 = 255 + 255 + 90");
  assert.deepEqual([page![27], page![28], page![29]], [255, 255, 90]);
});

test("page sequence numbers increase monotonically across the stream", () => {
  const stream = new OggOpusStream({ serialNumber: 5, sampleRate: 16_000, channels: 1 });
  const seen = [
    ...pages(stream.headers()),
    ...pages(stream.push(new Uint8Array([1]), 20)),
    ...pages(stream.push(new Uint8Array([2]), 20)),
    ...pages(stream.push(new Uint8Array([3]), 20)),
    ...pages(stream.finish()),
  ].map((page) => u32le(page, 18));
  assert.deepEqual(seen, seen.map((_, index) => index));
});
