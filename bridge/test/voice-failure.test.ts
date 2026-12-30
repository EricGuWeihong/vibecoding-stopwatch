import assert from "node:assert/strict";
import test from "node:test";

import { createBailianAsrConfig } from "../src/asr/bailian-config.ts";
import { BailianRealtimeVoiceSink, type BailianRealtimeSocket } from "../src/asr/bailian-realtime-sink.ts";
import { createHash } from "node:crypto";

import { classifyBailianFailure, voiceErrorCode, VoiceFailure } from "../src/voice/voice-failure.ts";
import { VOICE_REVIEW_TIMEOUT_MS, VoicePcmSessionReceiver,
  type VoicePcmSink, type VoicePcmStart } from "../src/voice/pcm-session.ts";

const taskId = "2bf83b9a-baeb-4fda-8d9a-123456789abc";
const start: VoicePcmStart = {
  type: "voice.start",
  voiceSessionId: "123e4567-e89b-42d3-a456-426614174000",
  format: "pcm_s16le", sampleRate: 16_000, channels: 1,
};

function event(name: string, extraHeader: Record<string, unknown> = {}, payload: unknown = {}): unknown {
  return { header: { event: name, task_id: taskId, ...extraHeader }, payload };
}

function tone(sampleCount: number, amplitude: number): Uint8Array {
  const bytes = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    bytes.writeInt16LE(Math.round(amplitude * Math.sin(index / 8)), index * 2);
  }
  return bytes;
}

function sinkOver(events: unknown[], refine?: () => never): BailianRealtimeVoiceSink {
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => {},
    receive: () => {
      const next = events.shift();
      if (next === undefined) throw new Error("Bailian WebSocket closed");
      return next;
    },
    close: () => {},
  };
  return new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    refiner: { refine: refine ?? (() => ({ prompt: "p", summary: "s", assumptions: [], unresolved: [] })) },
  });
}

test("the documented 23 second idle limit is recognized under either error code", () => {
  for (const code of ["CLIENT_ERROR", "REQUEST_TIMEOUT"]) {
    assert.equal(classifyBailianFailure(code, "request timeout after 23 seconds."), "asr_idle_timeout");
  }
  assert.equal(classifyBailianFailure("CLIENT_ERROR", "Client disconnected before task finished!"),
    "asr_transport");
  assert.equal(classifyBailianFailure("InvalidApiKey", "Invalid API-key provided."), "asr_auth");
});

test("an upload of near-silence is reported as silent audio, not as a generic failure", async () => {
  const sink = sinkOver([event("task-started"), event("task-finished")]);
  await sink.start(start);
  await sink.write(tone(8_000, 40));
  const failure = await sink.finish({ totalBytes: 16_000, audioSha256: "0".repeat(64) })
    .then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "asr_silent_audio");
  assert.match(failure.detail, /^peak=\d+ rms=\d+ bytes=16000$/u);
  assert.equal(sink.audioStatistics.silent, true);
});

test("real audio that the cloud could not transcribe is reported separately from silence", async () => {
  const sink = sinkOver([event("task-started"), event("task-finished")]);
  await sink.start(start);
  await sink.write(tone(8_000, 12_000));
  const failure = await sink.finish({ totalBytes: 16_000, audioSha256: "0".repeat(64) })
    .then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "asr_no_speech");
  assert.equal(sink.audioStatistics.silent, false);
  assert.ok(sink.audioStatistics.peak > BailianRealtimeVoiceSink.silencePeakThreshold);
});

test("a server task failure keeps its upstream classification and measurements", async () => {
  const sink = sinkOver([
    event("task-started"),
    event("task-failed", { error_code: "CLIENT_ERROR", error_message: "request timeout after 23 seconds." }),
  ]);
  await sink.start(start);
  await sink.write(tone(8_000, 12_000));
  const failure = await sink.finish({ totalBytes: 16_000, audioSha256: "0".repeat(64) })
    .then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "asr_idle_timeout");
  assert.match(failure.detail, /peak=\d+ rms=\d+ bytes=16000/u);
});

test("a refiner fault is not misattributed to the transcription stage", async () => {
  const sink = sinkOver([
    event("task-started"),
    event("result-generated", {}, { output: { sentence: {
      sentence_id: 1, sentence_end: true, heartbeat: false, text: "跑测试" } } }),
    event("task-finished"),
  ], () => { throw new Error("qwen-plus returned 500"); });
  await sink.start(start);
  await sink.write(tone(8_000, 12_000));
  const failure = await sink.finish({ totalBytes: 16_000, audioSha256: "0".repeat(64) })
    .then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "refiner_failed");
  assert.equal(failure.detail, "qwen-plus returned 500");
});

test("a rejected handshake is transport, and no failure detail leaks the credential", async () => {
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "super-secret-key",
    socketFactory: { connect: () => { throw new Error("Bailian WebSocket handshake failed"); } },
    createTaskId: () => taskId,
    refiner: { refine: () => ({ prompt: "p", summary: "s", assumptions: [], unresolved: [] }) },
  });
  const failure = await sink.start(start).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "asr_transport");
  assert.doesNotMatch(`${failure.message} ${failure.detail}`, /super-secret-key|workspace-1/u);
});

test("voice timeout budgets are strictly nested, not equal", () => {
  // The firmware processing watchdog is 75 s (watch_voice_transfer_state.h).
  // Each inner budget must finish with room to report, otherwise the device
  // cancels first and the desktop records a successful cancellation instead of
  // the real failure.
  const firmwareProcessingMs = 75_000;
  const sinkTotal = BailianRealtimeVoiceSink.defaultFinishBudgetMs;
  assert.ok(BailianRealtimeVoiceSink.defaultTranscriptionBudgetMs +
    BailianRealtimeVoiceSink.minimumRefineBudgetMs <= sinkTotal,
    "transcription plus the refine floor must fit inside the sink budget");
  assert.ok(sinkTotal < VOICE_REVIEW_TIMEOUT_MS, "sink must fail before the receiver watchdog");
  assert.ok(VOICE_REVIEW_TIMEOUT_MS < firmwareProcessingMs,
    "receiver must fail before the device watchdog");
});

test("a refiner that never settles is cut off inside the budget, not left to the watchdog", async () => {
  const stages: string[] = [];
  const events = [
    event("task-started"),
    event("result-generated", {}, { output: { sentence: {
      sentence_id: 1, sentence_end: true, heartbeat: false, text: "跑测试" } } }),
    event("task-finished"),
  ];
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => {},
    receive: () => events.shift() ?? { header: { event: "task-finished", task_id: taskId }, payload: {} },
    close: () => {},
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    finishBudgetMs: 400, transcriptionBudgetMs: 200, minimumRefineBudgetMs: 60,
    onStage: (stage, _duration, outcome) => stages.push(`${stage}:${outcome}`),
    refiner: { refine: () => new Promise(() => { /* never settles */ }) },
  });
  await sink.start(start);
  await sink.write(tone(8_000, 12_000));
  const startedAt = Date.now();
  const failure = await sink.finish({ totalBytes: 16_000, audioSha256: "0".repeat(64) })
    .then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof VoiceFailure);
  assert.equal(failure.code, "refiner_failed");
  assert.match(failure.detail, /timed out after \d+ms/u);
  assert.ok(Date.now() - startedAt < 2_000, "finish must not outlive its own budget");
  assert.deepEqual(stages, ["asr:ok", "refine:failed"]);
});

test("a detached finish failure is reported even when the device stopped waiting", async () => {
  const settled: Array<{ outcome: string; observed: boolean; code: string | null }> = [];
  let rejectFinish: ((error: Error) => void) | null = null;
  const sink: VoicePcmSink = {
    start: () => {}, write: () => {},
    finish: () => new Promise<never>((_, reject) => { rejectFinish = reject; }),
    abort: () => {},
  };
  const receiver = new VoicePcmSessionReceiver(sink, Date.now, (settledEvent) => {
    settled.push({ outcome: settledEvent.outcome, observed: settledEvent.observed,
      code: voiceErrorCode(settledEvent.error) });
  });
  const voiceSessionId = "123e4567-e89b-42d3-a456-426614174000";
  await receiver.start({ type: "voice.start", voiceSessionId,
    format: "pcm_s16le", sampleRate: 16_000, channels: 1 });
  const audio = tone(4_000, 12_000);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId, sequence: 0, bytes: audio });
  const audioSha256 = createHash("sha256").update(audio).digest("hex");
  await receiver.finish({ type: "voice.finish", voiceSessionId, totalChunks: 1,
    totalBytes: audio.byteLength, audioSha256 });

  // The device gives up before polling, exactly as its own watchdog would.
  await receiver.cancel({ type: "voice.cancel", voiceSessionId, reason: "timeout" });
  rejectFinish!(new VoiceFailure("asr_timeout", "Bailian finish task exceeded its deadline", "peak=900"));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.outcome, "failed");
  assert.equal(settled[0]!.code, "asr_timeout");
  assert.equal(settled[0]!.observed, false, "an abandoned session must be flagged, not dropped");
});
