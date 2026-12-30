import assert from "node:assert/strict";
import test from "node:test";

import { WifiVoiceSessionRouter } from "../src/voice/wifi-voice-session.ts";

const watchSessionId = "watch-5e55101a-0000-4000-8000-00000000000a";
const voiceSessionId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const context = { watchSessionId, transportLeaseEpoch: 7 };

function router() {
  return new WifiVoiceSessionRouter({
    localHostId: "example-mac",
    controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7,
    getSessions: () => [],
    createSink: () => ({ start() {}, write() {}, finish() {}, abort() {} }),
  } as never);
}

const opusStart = {
  type: "voice.start",
  voiceSessionId,
  format: "opus",
  sampleRate: 16_000,
  channels: 1,
  frameDurationMs: 20,
  preSkip: 312,
};

test("an Opus start carrying container parameters is accepted", async () => {
  // The payload key set is validated exactly, so adding protocol fields without
  // listing them here rejects every Opus session with `invalid_voice`.
  const ack = await router().handle("voice.start", opusStart, context as never);
  assert.equal(ack.status, "recording");
});

test("a PCM start is still accepted unchanged", async () => {
  const ack = await router().handle("voice.start", {
    type: "voice.start", voiceSessionId, format: "pcm_s16le", sampleRate: 16_000, channels: 1,
  }, context as never);
  assert.equal(ack.status, "recording");
});

test("an unknown key is still rejected", async () => {
  await assert.rejects(router().handle("voice.start", { ...opusStart, extra: 1 }, context as never));
});

test("PCM must not smuggle in Opus-only container parameters", async () => {
  // Those fields only mean something for Opus; accepting them on a PCM session
  // would let two readings of the same payload disagree.
  await assert.rejects(router().handle("voice.start", {
    type: "voice.start", voiceSessionId, format: "pcm_s16le", sampleRate: 16_000, channels: 1,
    frameDurationMs: 20, preSkip: 312,
  }, context as never));
});
