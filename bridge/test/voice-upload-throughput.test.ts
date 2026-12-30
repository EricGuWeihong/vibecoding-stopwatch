import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";

import {
  VOICE_PCM_CHANNELS,
  VOICE_PCM_SAMPLE_RATE,
  VoicePcmSessionReceiver,
} from "../src/voice/pcm-session.ts";

const voiceSessionId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

function silentSink() {
  return { start() {}, write() {}, finish() {}, abort() {} };
}

/**
 * Upload cost is what decides whether a long recording fits the session budget,
 * and it was previously invisible: chunks are deliberately not logged, so a
 * 3-second clip and a 50-second clip produced identical output.
 */
test("finishing reports the measured upload cost of the recording", async () => {
  const clock = { now: 1_000 };
  const uploads: { chunks: number; bytes: number; durationMs: number; msPerChunk: number }[] = [];
  const receiver = new VoicePcmSessionReceiver(silentSink(), () => clock.now, undefined, (event) => uploads.push(event));
  await receiver.start({
    type: "voice.start",
    voiceSessionId,
    format: "pcm_s16le",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
  });

  const hash = createHash("sha256");
  const chunkBytes = 8 * 1024;
  for (let sequence = 0; sequence < 4; sequence += 1) {
    clock.now += 250;
    const bytes = new Uint8Array(chunkBytes);
    hash.update(bytes);
    await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence, bytes });
  }
  clock.now += 250;
  await receiver.finish({
    type: "voice.finish",
    voiceSessionId,
    totalChunks: 4,
    totalBytes: chunkBytes * 4,
    audioSha256: hash.digest("hex"),
  });

  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0], {
    chunks: 4,
    bytes: chunkBytes * 4,
    durationMs: 1_250,
    // The number that decides whether 235 chunks fit a 75s budget.
    msPerChunk: 313,
  });
});

test("a session that never finishes reports no upload cost", async () => {
  const clock = { now: 1_000 };
  const uploads: unknown[] = [];
  const receiver = new VoicePcmSessionReceiver(silentSink(), () => clock.now, undefined, (event) => uploads.push(event));
  await receiver.start({
    type: "voice.start",
    voiceSessionId,
    format: "pcm_s16le",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
  });
  clock.now += 250;
  await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence: 0, bytes: new Uint8Array(8 * 1024) });

  assert.deepEqual(uploads, []);
});
