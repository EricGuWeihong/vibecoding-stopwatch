import assert from "node:assert/strict";
import test from "node:test";

import { WifiVoiceSessionRouter } from "../src/voice/wifi-voice-session.ts";
import { VOICE_PCM_CHANNELS, VOICE_PCM_SAMPLE_RATE } from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";

const watchSessionId = "watch-5e55101a-0000-4000-8000-00000000000a";
const first = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
const second = "3f2504e0-4f89-11d3-9a0c-0305e82c3302";

function routerWith(clock: { now: number }) {
  return new WifiVoiceSessionRouter({
    localHostId: "example-mac",
    controllerWatchSessionId: watchSessionId,
    controllerLeaseEpoch: 7,
    getSessions: () => [],
    now: () => clock.now,
    createSink: () => ({ start() {}, write() {}, finish() {}, abort() {} }),
  } as never);
}

const context = { watchSessionId, transportLeaseEpoch: 7 };

function startMessage(voiceSessionId: string) {
  return {
    type: "voice.start",
    voiceSessionId,
    format: "pcm_s16le",
    sampleRate: VOICE_PCM_SAMPLE_RATE,
    channels: VOICE_PCM_CHANNELS,
  };
}

test("a retry takes over a session the device abandoned mid-upload", async () => {
  const clock = { now: 100_000 };
  const router = routerWith(clock);

  const opened = await router.handle("voice.start", startMessage(first), context as never);
  assert.equal(opened.status, "recording");

  // The device blocks for ~75s and sends nothing at all - not even a cancel -
  // so the idle timeout is never evaluated, because it only runs on a request.
  clock.now += 75_000;

  const retry = await router.handle("voice.start", startMessage(second), context as never);
  assert.equal(retry.status, "recording");
  assert.equal(retry.nextSequence, 0);
  assert.equal(retry.acceptedBytes, 0);
});

test("a genuinely active session still rejects a concurrent start", async () => {
  const clock = { now: 100_000 };
  const router = routerWith(clock);
  await router.handle("voice.start", startMessage(first), context as never);

  // Well inside the idle budget: this is real concurrency, not an abandoned
  // session, and must stay rejected.
  clock.now += 1_000;
  const error = await router.handle("voice.start", startMessage(second), context as never)
    .then(() => null, (thrown: unknown) => thrown);

  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "invalid_request");
});
