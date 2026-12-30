import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS,
  VOICE_PCM_IDLE_TIMEOUT_MS,
  VOICE_PCM_MAX_CHUNK_BYTES,
  VOICE_PCM_MAX_BYTES,
  VOICE_PCM_WINDOW_BYTES,
  VOICE_OPUS_MIN_BYTES,
  VOICE_REVIEW_TIMEOUT_MS,
  VoicePcmSessionReceiver,
  type VoicePcmSink,
  type VoicePcmStart,
} from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";
import type { VoiceSpoolSession } from "../src/voice/voice-spool.ts";

const id = "123e4567-e89b-42d3-a456-426614174000";
const start: VoicePcmStart = {
  type: "voice.start", voiceSessionId: id,
  target: { hostId: "mac-personal", provider: "codex", sessionId: "thread-1", leaseEpoch: 7 },
  format: "pcm_s16le", sampleRate: 16_000, channels: 1,
};

function fixture() {
  const writes: Uint8Array[] = [];
  const events: string[] = [];
  const sink: VoicePcmSink = {
    start: () => { events.push("start"); },
    write: (bytes) => { writes.push(bytes); },
    finish: () => { events.push("finish"); },
    abort: (reason) => { events.push(`abort:${reason}`); },
  };
  return { writes, events, sink };
}

for (const provider of ["codex", "claude", "dsh"] as const) {
  const providerStart: VoicePcmStart = { ...start, target: { ...start.target!, provider } };

  test(`PCM ${provider}: repeated start resumes cannot keep a stalled recording alive`, async () => {
    let now = 1_000;
    const f = fixture();
    const receiver = new VoicePcmSessionReceiver(f.sink, () => now);
    await receiver.start(providerStart);
    await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: Buffer.alloc(1_000) });

    // The router maps an idempotent voice.start to resume(). Control traffic
    // must still return the durable ACK, but must not count as new audio.
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_IDLE_TIMEOUT_MS / 3;
      const ack = receiver.resume(id);
      assert.equal(ack.status, "recording");
      assert.equal(ack.nextSequence, 1);
      assert.equal(ack.acceptedBytes, 1_000);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.expire(), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      assert.match(error.detail, /phase=streaming .*chunks=1 bytes=1000/u);
      return true;
    });
    assert.equal(receiver.state, "failed");
    assert.throws(() => receiver.resume(id), /active voice session/u);
    assert.deepEqual(f.events, ["start", "abort:voice session timeout"]);
  });

  test(`PCM ${provider}: first-chunk start loops retain the original deadline`, async () => {
    let now = 1_000;
    const f = fixture();
    const receiver = new VoicePcmSessionReceiver(f.sink, () => now);
    await receiver.start(providerStart);
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS / 3;
      assert.equal(receiver.resume(id).nextSequence, 0);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.expire(), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      assert.match(error.detail, /phase=awaiting_first_chunk .*chunks=0 bytes=0/u);
      return true;
    });
    assert.equal(receiver.state, "failed");
    assert.deepEqual(f.events, ["start", "abort:voice session timeout"]);
  });

  test(`PCM ${provider}: continuous audio rolls beyond the no-progress deadline`, async () => {
    let now = 1_000;
    const f = fixture();
    const receiver = new VoicePcmSessionReceiver(f.sink, () => now);
    await receiver.start(providerStart);
    const bytes = Buffer.alloc(1_000, 0x31);
    const hash = createHash("sha256");
    const chunks = 60;
    for (let sequence = 0; sequence < chunks; sequence += 1) {
      // The first chunk has its own, shorter budget; every later gap gets the full idle budget.
      now += (sequence === 0 ? VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS : VOICE_PCM_IDLE_TIMEOUT_MS) - 1;
      await receiver.expire();
      await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence, bytes });
      hash.update(bytes);
    }
    assert.ok(now - 1_000 > 300_000);
    assert.equal(receiver.state, "recording");
    assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId: id,
      totalChunks: chunks, totalBytes: chunks * bytes.byteLength, audioSha256: hash.digest("hex") })).status,
    "processing");
    assert.equal(f.writes.length, chunks);
    assert.deepEqual(f.events, ["start", "finish"]);
  });

  test(`PCM ${provider}: lost ACK resume and replay preserve subsequent byte progress`, async () => {
    let now = 1_000;
    const f = fixture();
    const receiver = new VoicePcmSessionReceiver(f.sink, () => now);
    await receiver.start(providerStart);
    const bytes = Buffer.alloc(4_000, 0x5a);
    const chunk = { type: "voice.chunk" as const, voiceSessionId: id, sequence: 0, bytes };
    await receiver.chunk(chunk); // The Watch did not receive this ACK.
    now += VOICE_PCM_IDLE_TIMEOUT_MS - 1_001;
    const resumed = receiver.resume(id);
    assert.equal(resumed.nextSequence, 1);
    assert.equal(resumed.acceptedBytes, bytes.byteLength);
    assert.deepEqual(await receiver.chunk(chunk), resumed);
    now += 1_000;
    await receiver.chunk({ ...chunk, sequence: 1 });
    now += VOICE_PCM_IDLE_TIMEOUT_MS - 1;
    await receiver.expire();
    assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId: id,
      totalChunks: 2, totalBytes: 2 * bytes.byteLength,
      audioSha256: createHash("sha256").update(bytes).update(bytes).digest("hex") })).status, "processing");
    assert.equal(f.writes.length, 2);
    assert.deepEqual(f.events, ["start", "finish"]);
  });

  test(`PCM ${provider}: duplicate chunk ACKs cannot postpone no-progress expiry`, async () => {
    let now = 1_000;
    const f = fixture();
    const receiver = new VoicePcmSessionReceiver(f.sink, () => now);
    await receiver.start(providerStart);
    const chunk = { type: "voice.chunk" as const, voiceSessionId: id, sequence: 0,
      bytes: Buffer.alloc(1_000, 0x5a) };
    const accepted = await receiver.chunk(chunk);
    for (let retry = 0; retry < 3; retry += 1) {
      now += VOICE_PCM_IDLE_TIMEOUT_MS / 3;
      assert.deepEqual(await receiver.chunk(chunk), accepted);
      await receiver.expire();
    }
    now += 1;
    await assert.rejects(receiver.chunk(chunk), (error: unknown) => {
      assert.ok(error instanceof VoiceFailure);
      assert.equal(error.code, "session_timeout");
      return true;
    });
    assert.equal(receiver.state, "failed");
    assert.equal(receiver.acceptedBytes, 1_000);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(f.events, ["start", "abort:voice session timeout"]);
  });
}

test("sink initialization without audio does not reset the first-chunk deadline", async () => {
  let now = 1_000;
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver({ ...f.sink,
    start() { now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS - 1; },
  }, () => now);
  await receiver.start(start);
  await receiver.expire();
  now += 2;
  await assert.rejects(receiver.expire(), /voice session timeout/u);
  assert.equal(receiver.state, "failed");
  assert.deepEqual(f.events, ["abort:voice session timeout"]);
});

test("replayed durable audio renews progress after a slow sink start", async () => {
  let now = 1_000;
  const f = fixture();
  const bytes = Buffer.alloc(4_000, 0x31);
  let nextSequence = 1;
  let acceptedBytes = bytes.byteLength;
  let removed = false;
  const spool: VoiceSpoolSession = {
    path: "private-test.spool",
    get nextSequence() { return nextSequence; },
    get acceptedBytes() { return acceptedBytes; },
    async replay(consume) {
      now += 1_000;
      await consume(bytes, 0);
    },
    async appendChunk(_sequence, chunk) {
      nextSequence += 1;
      acceptedBytes += chunk.byteLength;
    },
    async remove() { removed = true; },
    async close() {},
  };
  const receiver = new VoicePcmSessionReceiver({ ...f.sink,
    start() { now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS + 1; },
  }, () => now, undefined, undefined, spool);
  const recovered = await receiver.start(start);
  assert.equal(recovered.nextSequence, 1);
  assert.equal(recovered.acceptedBytes, bytes.byteLength);
  now += VOICE_PCM_IDLE_TIMEOUT_MS - 1;
  await receiver.expire();
  assert.deepEqual(receiver.resume(id), recovered);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 1, bytes });
  now += VOICE_PCM_IDLE_TIMEOUT_MS - 1;
  await receiver.expire();
  await receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: 2, totalBytes: 2 * bytes.byteLength,
    audioSha256: createHash("sha256").update(bytes).update(bytes).digest("hex") });
  await Promise.resolve();
  assert.equal(removed, true);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.events, ["finish"]);
});

test("PCM receiver streams bounded chunks and completes only with exact totals and SHA", async () => {
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver(f.sink, () => 1_000);
  assert.equal((await receiver.start(start)).creditBytes, VOICE_PCM_WINDOW_BYTES);
  const chunks = Array.from({ length: 8 }, (_, index) => Buffer.alloc(1_000, index));
  for (let sequence = 0; sequence < chunks.length; sequence += 1) {
    const ack = await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence, bytes: chunks[sequence] });
    assert.equal(ack.nextSequence, sequence + 1);
  }
  const bytes = Buffer.concat(chunks);
  const audioSha256 = createHash("sha256").update(bytes).digest("hex");
  const completed = await receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: chunks.length, totalBytes: bytes.byteLength, audioSha256 });
  assert.equal(completed.status, "processing");
  assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: chunks.length, totalBytes: bytes.byteLength, audioSha256 })).status, "processing");
  await Promise.resolve();
  assert.equal((await receiver.status({ type: "voice.status", voiceSessionId: id })).status, "completed");
  await assert.rejects(receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: chunks.length, totalBytes: bytes.byteLength, audioSha256: "0".repeat(64) }), /active voice session/);
  assert.deepEqual(f.events, ["start", "finish"]);
  assert.equal(Buffer.concat(f.writes).equals(bytes), true);
});

test("processing is non-blocking and can be cancelled when cloud ASR stalls", async () => {
  let releaseFinish: (() => void) | undefined;
  let aborted = 0;
  const receiver = new VoicePcmSessionReceiver({
    start() {}, write() {},
    finish: () => new Promise<void>((resolve) => { releaseFinish = resolve; }),
    abort: () => { aborted += 1; },
  }, () => 1_000);
  await receiver.start(start);
  const pcm = Buffer.alloc(8_000, 1);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: pcm });
  assert.equal((await receiver.finish({ type: "voice.finish", voiceSessionId: id, totalChunks: 1,
    totalBytes: pcm.byteLength, audioSha256: createHash("sha256").update(pcm).digest("hex") })).status,
  "processing");
  assert.equal((await receiver.status({ type: "voice.status", voiceSessionId: id })).status, "processing");
  assert.equal((await receiver.cancel({ type: "voice.cancel", voiceSessionId: id, reason: "user" })).status,
  "cancelled");
  assert.equal(aborted, 1);
  releaseFinish?.();
});

test("processing deadline aborts cloud ASR even when the sink never settles", async () => {
  let now = 1_000;
  let aborted = 0;
  const receiver = new VoicePcmSessionReceiver({
    start() {}, write() {}, finish: () => new Promise<void>(() => {}),
    abort: () => { aborted += 1; },
  }, () => now);
  await receiver.start(start);
  const pcm = Buffer.alloc(8_000, 2);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: pcm });
  await receiver.finish({ type: "voice.finish", voiceSessionId: id, totalChunks: 1,
    totalBytes: pcm.byteLength, audioSha256: createHash("sha256").update(pcm).digest("hex") });
  now += VOICE_REVIEW_TIMEOUT_MS + 1;
  await assert.rejects(receiver.status({ type: "voice.status", voiceSessionId: id }), /review timeout/);
  assert.equal(aborted, 1);
  assert.equal(receiver.state, "failed");
});

test("one immediately repeated chunk is idempotent but conflicting or out-of-order data fails closed", async () => {
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver(f.sink, () => 1_000);
  await receiver.start(start);
  const chunk = Buffer.alloc(1_000, 0x5a);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: chunk });
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: chunk });
  assert.equal(f.writes.length, 1);
  await assert.rejects(receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 2,
    bytes: chunk }), /sequence or duration/);
  assert.equal(receiver.state, "failed");
});

test("PCM receiver rejects malformed samples, oversize duration and mismatched finish hashes", async () => {
  const malformed = fixture();
  const one = new VoicePcmSessionReceiver(malformed.sink, () => 1_000);
  await one.start(start);
  await assert.rejects(one.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0,
    bytes: Buffer.alloc(3) }), /invalid voice chunk/);

  const belowMinimum = fixture();
  const two = new VoicePcmSessionReceiver(belowMinimum.sink, () => 1_000);
  await two.start(start);
  await assert.rejects(two.finish({ type: "voice.finish", voiceSessionId: id, totalChunks: 0,
    totalBytes: 0, audioSha256: createHash("sha256").digest("hex") }), /invalid voice finish/);

  const mismatch = fixture();
  const three = new VoicePcmSessionReceiver(mismatch.sink, () => 1_000);
  await three.start(start);
  for (let sequence = 0; sequence < 8; sequence += 1) {
    await three.chunk({ type: "voice.chunk", voiceSessionId: id, sequence, bytes: Buffer.alloc(1_000) });
  }
  await assert.rejects(three.finish({ type: "voice.finish", voiceSessionId: id, totalChunks: 8,
    totalBytes: 8_000, audioSha256: "0".repeat(64) }), /hash mismatch/);
});

test("Opus accepts a short encoded recording below the PCM byte minimum", async () => {
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver(f.sink, () => 1_000);
  const opusStart: VoicePcmStart = { ...start, format: "opus", frameDurationMs: 20, preSkip: 312 };
  await receiver.start(opusStart);
  const opus = Buffer.alloc(6_168, 0x5a);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: opus });
  const result = await receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: 1, totalBytes: opus.byteLength,
    audioSha256: createHash("sha256").update(opus).digest("hex") });
  assert.equal(result.status, "processing");
  assert.ok(opus.byteLength >= VOICE_OPUS_MIN_BYTES);
  assert.ok(opus.byteLength < 8_000);
});

test("Opus still rejects a header-only or otherwise empty recording", async () => {
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver(f.sink, () => 1_000);
  await receiver.start({ ...start, format: "opus", frameDurationMs: 20, preSkip: 312 });
  const opus = Buffer.alloc(VOICE_OPUS_MIN_BYTES - 1, 0x5a);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: opus });
  await assert.rejects(receiver.finish({ type: "voice.finish", voiceSessionId: id,
    totalChunks: 1, totalBytes: opus.byteLength,
    audioSha256: createHash("sha256").update(opus).digest("hex") }), /invalid voice finish/);
});

test("rolling Opus accepts audio beyond the former sixty-second byte cap", async () => {
  const f = fixture();
  const receiver = new VoicePcmSessionReceiver(f.sink, () => 1_000);
  await receiver.start({ ...start, format: "opus", frameDurationMs: 20, preSkip: 312 });
  const chunk = Buffer.alloc(VOICE_PCM_MAX_CHUNK_BYTES);
  const chunks = Math.ceil(1_920_000 / chunk.byteLength) + 2;
  for (let sequence = 0; sequence < chunks; sequence += 1) {
    await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence, bytes: chunk });
  }
  assert.ok(chunks * chunk.byteLength > 1_920_000);
  assert.ok(VOICE_PCM_MAX_BYTES > chunks * chunk.byteLength);
});

test("sink failures abort the voice session, surfacing after the early acknowledgement", async () => {
  const events: string[] = [];
  const receiver = new VoicePcmSessionReceiver({
    start: () => { events.push("start"); },
    write: () => { throw new Error("disk full"); },
    finish: () => { events.push("finish"); },
    abort: (reason) => { events.push(`abort:${reason}`); },
  }, () => 1_000);
  await receiver.start(start);
  // Deliberate trade-off: chunks are acknowledged before the cloud uplink so the
  // device is not paced by the real-time ASR (which cost 769ms per 8 KiB chunk).
  // The first chunk therefore succeeds, but the session still fails - the audio
  // is never reported as delivered, only later.
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id,
    sequence: 0, bytes: Buffer.alloc(1_000) });
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(receiver.chunk({ type: "voice.chunk", voiceSessionId: id,
    sequence: 1, bytes: Buffer.alloc(1_000) }), /sink write failed/);
  assert.equal(receiver.state, "failed");
  assert.deepEqual(events, ["start", "abort:voice sink write failed"]);
});

test("a chunk does not acknowledge or advance until its spool append is fsynced", async () => {
  let releaseSync: (() => void) | undefined;
  let durableSequence = 0;
  let durableBytes = 0;
  const events: string[] = [];
  const spool: VoiceSpoolSession = {
    path: "private-test.spool",
    get nextSequence() { return durableSequence; },
    get acceptedBytes() { return durableBytes; },
    async replay() {},
    async appendChunk(sequence, bytes) {
      events.push(`append:${sequence}`);
      await new Promise<void>((resolve) => { releaseSync = resolve; });
      events.push("fsync");
      durableSequence += 1;
      durableBytes += bytes.byteLength;
    },
    async remove() {},
    async close() {},
  };
  const writes: Uint8Array[] = [];
  const receiver = new VoicePcmSessionReceiver({
    start() {}, write(bytes) { writes.push(bytes); }, finish() {}, abort() {},
  }, () => 1_000, undefined, undefined, spool);
  await receiver.start(start);

  let acknowledged = false;
  const pending = receiver.chunk({ type: "voice.chunk", voiceSessionId: id,
    sequence: 0, bytes: Buffer.alloc(1_000, 0x31) }).then((ack) => {
    acknowledged = true;
    return ack;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acknowledged, false);
  assert.equal(receiver.nextSequence, 0);
  assert.equal(receiver.acceptedBytes, 0);
  assert.equal(writes.length, 0);

  releaseSync?.();
  const ack = await pending;
  assert.deepEqual(events, ["append:0", "fsync"]);
  assert.equal(ack.nextSequence, 1);
  assert.equal(ack.acceptedBytes, 1_000);
});

test("a spool write failure does not advance progress or send the chunk to ASR", async () => {
  let closed = 0;
  const spool: VoiceSpoolSession = {
    path: "private-test.spool", nextSequence: 0, acceptedBytes: 0,
    async replay() {},
    async appendChunk() { throw new Error("disk full"); },
    async remove() {},
    async close() { closed += 1; },
  };
  const writes: Uint8Array[] = [];
  const receiver = new VoicePcmSessionReceiver({
    start() {}, write(bytes) { writes.push(bytes); }, finish() {}, abort() {},
  }, () => 1_000, undefined, undefined, spool);
  await receiver.start(start);

  await assert.rejects(receiver.chunk({ type: "voice.chunk", voiceSessionId: id,
    sequence: 0, bytes: Buffer.alloc(1_000) }), /spool write failed/);
  assert.equal(receiver.nextSequence, 0);
  assert.equal(receiver.acceptedBytes, 0);
  assert.equal(writes.length, 0);
  assert.equal(closed, 1);
});

test("a partial sink start is aborted before the session can accept audio", async () => {
  const events: string[] = [];
  const receiver = new VoicePcmSessionReceiver({
    start: () => { events.push("start"); throw new Error("open failed"); },
    write: () => { events.push("write"); },
    finish: () => { events.push("finish"); },
    abort: (reason) => { events.push(`abort:${reason}`); },
  }, () => 1_000);
  await assert.rejects(receiver.start(start), /sink start failed/);
  assert.equal(receiver.state, "failed");
  assert.deepEqual(events, ["start", "abort:voice sink start failed"]);
});

test("cancel and timeout abort the sink without producing an ASR finish", async () => {
  let now = 1_000;
  const cancelled = fixture();
  const one = new VoicePcmSessionReceiver(cancelled.sink, () => now);
  await one.start(start);
  assert.equal((await one.cancel({ type: "voice.cancel", voiceSessionId: id, reason: "user" })).status, "cancelled");
  assert.deepEqual(cancelled.events, ["start", "abort:user"]);

  const timedOut = fixture();
  const two = new VoicePcmSessionReceiver(timedOut.sink, () => now);
  await two.start(start);
  now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS + 1;
  await assert.rejects(two.expire(), /timeout/);
  assert.deepEqual(timedOut.events, ["start", "abort:voice session timeout"]);
});

test("voice start accepts targetless ASR but rejects route identity ambiguity before opening the sink", async () => {
  const invalid = fixture();
  const receiver = new VoicePcmSessionReceiver(invalid.sink);
  await assert.rejects(receiver.start({ ...start, voiceSessionId: "not-a-uuid" }), /invalid voice start/);
  assert.equal(receiver.state, "failed");
  assert.deepEqual(invalid.events, []);

  const targetless = fixture();
  const second = new VoicePcmSessionReceiver(targetless.sink);
  await second.start({ ...start, target: undefined });
  assert.deepEqual(targetless.events, ["start"]);

  const malformedTarget = fixture();
  const third = new VoicePcmSessionReceiver(malformedTarget.sink);
  await assert.rejects(third.start({ ...start,
    target: { ...start.target, sessionId: "bad\nsession" } }), /invalid voice start/);
  assert.deepEqual(malformedTarget.events, []);
});
