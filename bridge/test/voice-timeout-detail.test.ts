import assert from "node:assert/strict";
import test from "node:test";

import {
  VOICE_PCM_CHANNELS,
  VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS,
  VOICE_PCM_IDLE_TIMEOUT_MS,
  VOICE_PCM_SAMPLE_RATE,
  VoicePcmSessionReceiver,
} from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";

const voiceSessionId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

function silentSink() {
  return { start() {}, write() {}, finish() {}, abort() {} };
}

test("a delayed first chunk inside the startup grace is accepted", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);

  // This reproduces the real BLE incident: voice.start succeeded, but the first
  // encoded packet did not reach the Bridge for 6.294 seconds. It must not use
  // the stricter between-chunk streaming timeout.
  clock.now += 6_294;
  const ack = await pushChunk(receiver, 0);

  assert.equal(ack.status, "recording");
  assert.equal(ack.nextSequence, 1);
  assert.equal(ack.acceptedBytes, 8 * 1024);
});

test("a missing first chunk still expires after the startup grace", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);

  clock.now += VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS + 200;
  const error = await pushChunk(receiver, 0).then(() => null, (thrown: unknown) => thrown);

  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "session_timeout");
  assert.match(error.detail, /phase=awaiting_first_chunk/u);
  assert.match(error.detail, new RegExp(`limit=${VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS}ms`, "u"));
  assert.match(error.detail, /chunks=0/u);
  assert.match(error.detail, /bytes=0/u);
});

async function startedSession(clock: { now: number }) {
  const receiver = new VoicePcmSessionReceiver(silentSink(), () => clock.now);
  await receiver.start({
    type: "voice.start",
    voiceSessionId,
    format: "pcm_s16le",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
    target: { hostId: "example-mac", provider: "codex", sessionId: "thread-1", leaseEpoch: 7 },
  });
  return receiver;
}

async function pushChunk(receiver: VoicePcmSessionReceiver, sequence: number) {
  return receiver.chunk({
    type: "voice.chunk",
    voiceSessionId,
    sequence,
    bytes: new Uint8Array(8 * 1024),
  });
}

test("a BLE exchange gap inside the device timeout margin is accepted", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);
  await pushChunk(receiver, 0);

  // The Watch itself permits a BLE request/response exchange to take 10s.
  // A Bridge-side timeout shorter than that rejected a valid next chunk.
  clock.now += 6_200;
  const ack = await pushChunk(receiver, 1);

  assert.equal(ack.status, "recording");
  assert.equal(ack.nextSequence, 2);
});

test("an actual idle gap between chunks is reported with the aligned limit", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);
  await pushChunk(receiver, 0);

  clock.now += VOICE_PCM_IDLE_TIMEOUT_MS + 200;
  const error = await pushChunk(receiver, 1).then(() => null, (thrown: unknown) => thrown);

  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "session_timeout");
  assert.match(error.detail, /phase=streaming/u);
  assert.match(error.detail, new RegExp(`idle=${VOICE_PCM_IDLE_TIMEOUT_MS + 200}ms`, "u"));
  assert.match(error.detail, new RegExp(`limit=${VOICE_PCM_IDLE_TIMEOUT_MS}ms`, "u"));
  // Without the progress so far, a stall at chunk 1 and a stall at chunk 400
  // produce the same line.
  assert.match(error.detail, /chunks=1/u);
  assert.match(error.detail, /bytes=8192/u);
});

test("continuous rolling input has no absolute recording timeout", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);
  const steps = 100;
  for (let sequence = 0; sequence < steps; sequence += 1) {
    clock.now += (sequence === 0 ? VOICE_PCM_FIRST_CHUNK_TIMEOUT_MS : VOICE_PCM_IDLE_TIMEOUT_MS) - 1;
    await pushChunk(receiver, sequence);
  }
  assert.ok(clock.now > 1_000_000);
  await pushChunk(receiver, steps);
});

test("timeout detail carries no session id, target or transcript", async () => {
  const clock = { now: 1_000 };
  const receiver = await startedSession(clock);
  await pushChunk(receiver, 0);
  clock.now += VOICE_PCM_IDLE_TIMEOUT_MS + 200;
  const error = await pushChunk(receiver, 1).then(() => null, (thrown: unknown) => thrown);

  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.detail.includes(voiceSessionId), false);
  assert.equal(error.detail.includes("thread-1"), false);
  assert.equal(error.detail.includes("example-mac"), false);
});
