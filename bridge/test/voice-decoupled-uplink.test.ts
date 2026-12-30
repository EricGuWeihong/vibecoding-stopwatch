import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";

import {
  VOICE_PCM_CHANNELS,
  VOICE_PCM_SAMPLE_RATE,
  VoicePcmSessionReceiver,
} from "../src/voice/pcm-session.ts";

const voiceSessionId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

/**
 * The cloud ASR consumes audio at roughly real time, so awaiting its socket
 * before acknowledging a chunk made the Watch inherit that pacing: measured at
 * 769ms per 8 KiB chunk, i.e. three times slower than the recording itself, so
 * a long recording could never finish inside the session budget.
 */
function slowCloudSink(order: number[], delayMs: number) {
  let seq = 0;
  return {
    start() {},
    async write(bytes: Uint8Array) {
      const mine = seq += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      order.push(mine);
      void bytes;
    },
    finish() {},
    abort() {},
  };
}

async function startedSession(sink: ReturnType<typeof slowCloudSink>) {
  const receiver = new VoicePcmSessionReceiver(sink);
  await receiver.start({
    type: "voice.start",
    voiceSessionId,
    format: "pcm_s16le",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
  });
  return receiver;
}

test("a chunk is acknowledged without waiting for the cloud uplink", async () => {
  const order: number[] = [];
  const receiver = await startedSession(slowCloudSink(order, 200));

  const startedAt = Date.now();
  for (let sequence = 0; sequence < 5; sequence += 1) {
    await receiver.chunk({
      type: "voice.chunk", voiceSessionId, sequence, bytes: new Uint8Array(8 * 1024),
    });
  }
  const elapsed = Date.now() - startedAt;

  // Serialised on the cloud this is 5 x 200ms; decoupled it is near-instant.
  assert.ok(elapsed < 300, `acknowledging 5 chunks took ${elapsed}ms`);
});

test("finish still waits for the whole uplink and preserves chunk order", async () => {
  const order: number[] = [];
  const receiver = await startedSession(slowCloudSink(order, 50));

  const hash = createHash("sha256");
  for (let sequence = 0; sequence < 5; sequence += 1) {
    const bytes = new Uint8Array(8 * 1024);
    hash.update(bytes);
    await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence, bytes });
  }
  await receiver.finish({
    type: "voice.finish",
    voiceSessionId,
    totalChunks: 5,
    totalBytes: 5 * 8 * 1024,
    audioSha256: hash.digest("hex"),
  });

  // Audio must reach the cloud complete and in order, decoupling or not.
  assert.deepEqual(order, [1, 2, 3, 4, 5]);
});

test("an uplink failure still fails the session rather than being swallowed", async () => {
  const receiver = new VoicePcmSessionReceiver({
    start() {},
    write() { return Promise.reject(new Error("cloud write failed")); },
    finish() {},
    abort() {},
  });
  await receiver.start({
    type: "voice.start", voiceSessionId,
    format: "pcm_s16le", sampleRate: VOICE_PCM_SAMPLE_RATE, channels: VOICE_PCM_CHANNELS,
  });

  // The rejection lands after the chunk was acknowledged, so it has to surface
  // on a later call instead of disappearing. Real chunks are separated by an
  // HTTP round trip, so by the next call the uplink has certainly settled.
  await receiver.chunk({
    type: "voice.chunk", voiceSessionId, sequence: 0, bytes: new Uint8Array(8 * 1024),
  }).catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));

  const failedOnNextChunk = await receiver.chunk({
    type: "voice.chunk", voiceSessionId, sequence: 1, bytes: new Uint8Array(8 * 1024),
  }).then(() => false, () => true);
  assert.equal(failedOnNextChunk, true);
});

test("an uplink failure fails finish even if no further chunk is sent", async () => {
  const receiver = new VoicePcmSessionReceiver({
    start() {},
    write() { return Promise.reject(new Error("cloud write failed")); },
    finish() {},
    abort() {},
  });
  await receiver.start({
    type: "voice.start", voiceSessionId,
    format: "pcm_s16le", sampleRate: VOICE_PCM_SAMPLE_RATE, channels: VOICE_PCM_CHANNELS,
  });
  const bytes = new Uint8Array(8 * 1024);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence: 0, bytes })
    .catch(() => undefined);

  // Finish drains the uplink, so a lost chunk can never be reported as success.
  const failed = await receiver.finish({
    type: "voice.finish", voiceSessionId, totalChunks: 1, totalBytes: bytes.byteLength,
    audioSha256: createHash("sha256").update(bytes).digest("hex"),
  }).then(() => false, () => true);
  assert.equal(failed, true);
});
