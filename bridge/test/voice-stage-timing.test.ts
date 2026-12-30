import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { performance } from "node:perf_hooks";

import { createBailianAsrConfig } from "../src/asr/bailian-config.ts";
import { BailianRealtimeVoiceSink, type BailianRealtimeSocket,
  type BailianRealtimeVoiceSinkOptions } from "../src/asr/bailian-realtime-sink.ts";
import { BailianChatRefiner, bailianChatEndpoint } from "../src/asr/bailian-chat-refiner.ts";
import { createVoiceSinkFactoryFromEnvironment } from "../src/asr/voice-runtime.ts";
import { WsBailianSocketFactory } from "../src/asr/ws-bailian-socket.ts";
import type { VoiceStageTimingEvent } from "../src/asr/voice-review.ts";
import type { VoicePcmStart } from "../src/voice/pcm-session.ts";

// Fail closed even during RED, when the runtime has not implemented injection yet.
beforeEach((t) => {
  t.mock.method(WsBailianSocketFactory.prototype, "connect", () => { throw new Error("network forbidden in offline tests"); });
  t.mock.method(globalThis, "fetch", () => { throw new Error("network forbidden in offline tests"); });
});

const taskId = "2bf83b9a-baeb-4fda-8d9a-123456789abc";
const transcript = "private spoken instruction";
const start: VoicePcmStart = { type: "voice.start", voiceSessionId: "private-voice-session",
  target: { hostId: "private-host", provider: "codex", sessionId: "private-session", leaseEpoch: 7 },
  format: "pcm_s16le", sampleRate: 16_000, channels: 1 };
const draft = { prompt: "private refined instruction", summary: "private summary", assumptions: [], unresolved: [] };
const server = (event: string, payload: unknown = {}) => ({ header: { event, task_id: taskId }, payload });
const finalSentence = () => server("result-generated", { output: { sentence: {
  sentence_id: 1, sentence_end: true, heartbeat: false, text: transcript,
} } });

function fixture(overrides: Partial<BailianRealtimeVoiceSinkOptions> = {}) {
  const clock = { value: 100 };
  const timings: VoiceStageTimingEvent[] = [];
  const legacy: unknown[] = [];
  const responses: unknown[] = [server("task-started"), finalSentence(), server("task-finished")];
  let closes = 0;
  const socket: BailianRealtimeSocket = {
    sendText: (text) => { if (JSON.parse(text).header.action === "finish-task") clock.value += 5; },
    sendBinary: () => {},
    receive: () => { clock.value += 10; return responses.shift(); },
    close: () => { closes += 1; },
  };
  const options: BailianRealtimeVoiceSinkOptions = {
    config: createBailianAsrConfig("workspace-offline", "cn-beijing"), apiKey: "private-api-key",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    now: () => clock.value,
    onTiming: (event) => { timings.push(event); },
    onStage: (...event) => { legacy.push(event); },
    refiner: { refine: () => { clock.value += 30; return draft; } },
    ...overrides,
  };
  return { sink: new BailianRealtimeVoiceSink(options), options, clock, timings, legacy, responses,
    socket, closes: () => closes };
}

test("offline PCM timing separates upload, final ASR, refinement and review without changing results", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.clock.value = 160;
  await f.sink.write(Buffer.from([0x44, 0x44]));
  f.clock.value = 200;
  const result = await f.sink.finish();
  assert.deepEqual(result, { rawText: transcript, refinedText: draft.prompt, dictionaryMatches: [] });
  assert.deepEqual(f.timings, [
    { stage: "uplink_complete", durationMs: 100, elapsedMs: 100, outcome: "ok" },
    { stage: "asr_final", durationMs: 25, elapsedMs: 125, outcome: "ok" },
    { stage: "refine_complete", durationMs: 30, elapsedMs: 155, outcome: "ok" },
    { stage: "review_ready", durationMs: 0, elapsedMs: 155, outcome: "ok" },
  ]);
  assert.deepEqual(f.legacy, [["asr", 20, "ok"], ["refine", 30, "ok"]]);
  assert.equal(f.closes(), 1);
  const serialized = JSON.stringify(f.timings);
  for (const value of [transcript, draft.prompt, draft.summary, taskId, "private-api-key",
    start.voiceSessionId, start.target!.sessionId, start.target!.hostId]) {
    assert.equal(serialized.includes(value), false);
  }
  for (const event of f.timings) {
    assert.deepEqual(Object.keys(event).sort(), ["durationMs", "elapsedMs", "outcome", "stage"]);
    assert.equal(Object.isFrozen(event), true);
  }
});

test("uplink completes only after the pending Opus tail has been sent", async () => {
  const f = fixture();
  const sent: Uint8Array[] = [];
  f.socket.sendBinary = (bytes) => { sent.push(bytes); f.clock.value += 7; };
  await f.sink.start({ ...start, format: "opus", frameDurationMs: 20, preSkip: 312 });
  await f.sink.write(Uint8Array.from([1, 0, 0x5a]));
  f.clock.value = 200;
  await f.sink.finish();
  assert.ok(sent.length >= 2, "headers and EOS audio must both be flushed");
  assert.deepEqual(f.timings[0], { stage: "uplink_complete", durationMs: 107, elapsedMs: 107, outcome: "ok" });
});

test("ASR failure reports only the active stage and no transcript or exception details", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.socket.receive = () => { f.clock.value += 12; throw new Error("private-api-key private-session"); };
  await assert.rejects(f.sink.finish(), /private-api-key/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "failed"]]);
  assert.equal(f.timings[1].durationMs, 17);
  assert.equal(JSON.stringify(f.timings).includes("private"), false);
  assert.equal(f.closes(), 1);
});

test("failed finish-task send belongs to ASR, not an already completed uplink", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.socket.sendText = () => { throw new Error("send rejected"); };
  await assert.rejects(f.sink.finish(), /send rejected/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "failed"]]);
});

test("refinement failure produces one failed phase and no ready event", async () => {
  const f = fixture({ refiner: { refine: () => { throw new Error("private refined failure"); } } });
  await f.sink.start(start);
  await assert.rejects(f.sink.finish(), /Bailian refiner failed/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "ok"], ["refine_complete", "failed"]]);
});

test("protected-token review failure is distinct from successful refinement", async () => {
  const f = fixture({ dictionary: [{ heard: transcript, canonical: "KEEP_TOKEN", protected: true }] });
  await f.sink.start(start);
  await assert.rejects(f.sink.finish(), /protected token/);
  assert.deepEqual(f.timings.slice(-2).map(({ stage, outcome }) => [stage, outcome]),
    [["refine_complete", "ok"], ["review_ready", "failed"]]);
});

test("aborting upload emits cancellation exactly once and cannot emit completion", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.clock.value = 150;
  await f.sink.abort();
  await f.sink.abort();
  await assert.rejects(f.sink.finish(), /not active/);
  assert.deepEqual(f.timings, [{ stage: "uplink_complete", durationMs: 50, elapsedMs: 50, outcome: "cancelled" }]);
});

test("start and binary send errors mark the active uplink failed", async () => {
  const f = fixture({ socketFactory: { connect: () => { throw new Error("private connection failure"); } } });
  await assert.rejects(f.sink.start(start), /handshake failed/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]), [["uplink_complete", "failed"]]);
  const g = fixture();
  await g.sink.start(start);
  g.socket.sendBinary = () => { throw new Error("private binary failure"); };
  await assert.rejects(g.sink.write(Buffer.from([0x44, 0x44])), /binary failure/);
  await g.sink.abort();
  assert.deepEqual(g.timings.map(({ stage, outcome }) => [stage, outcome]), [["uplink_complete", "failed"]]);
});

test("timing observers cannot fail a successful voice review", async () => {
  const f = fixture({ onTiming: () => { throw new Error("observer unavailable"); },
    onStage: () => { throw new Error("legacy observer unavailable"); } });
  await f.sink.start(start);
  assert.equal((await f.sink.finish()).refinedText, draft.prompt);
});

test("the default clock is monotonic even when the wall clock runs backwards", async (t) => {
  const f = fixture({ now: undefined });
  t.mock.method(performance, "now", () => f.clock.value);
  t.mock.method(Date, "now", () => 100_000 - f.clock.value * 100);
  await f.sink.start(start);
  f.clock.value = 200;
  await f.sink.finish();
  assert.deepEqual(f.timings.map((event) => event.durationMs), [100, 25, 30, 0]);
});

test("a regressing injected clock cannot produce negative durations", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.clock.value = 0;
  await f.sink.finish();
  assert.equal(f.timings.length, 4);
  assert.ok(f.timings.every((event) => Number.isFinite(event.durationMs) && event.durationMs >= 0));
  assert.ok(f.timings.every((event, index) => index === 0 || event.elapsedMs >= f.timings[index - 1].elapsedMs));
});

test("standalone chat refiner timing includes HTTP body reading and schema validation", async () => {
  let clock = 10;
  const timings: VoiceStageTimingEvent[] = [];
  const refiner = new BailianChatRefiner({ endpoint: bailianChatEndpoint("workspace-offline", "cn-beijing"),
    apiKey: "private-api-key", model: "offline-fixture", now: () => clock,
    onTiming: (event) => { timings.push(event); },
    fetch: async () => { clock += 20; return { ok: true, json: async () => {
      clock += 12;
      return { choices: [{ message: { content: JSON.stringify(draft) } }] };
    } } as Response; },
  });
  assert.deepEqual(await refiner.refine({ rawTranscript: transcript, normalizedTranscript: transcript,
    protectedTokens: [], target: start.target }), draft);
  assert.deepEqual(timings, [{ stage: "refine_complete", durationMs: 32, elapsedMs: 32, outcome: "ok" }]);
  assert.equal(JSON.stringify(timings).includes("private"), false);
});

test("standalone chat refiner records malformed JSON as a failed refinement", async () => {
  const timings: VoiceStageTimingEvent[] = [];
  const refiner = new BailianChatRefiner({ endpoint: bailianChatEndpoint("workspace-offline", "cn-beijing"),
    apiKey: "private-api-key", model: "offline-fixture", now: () => 0,
    onTiming: (event) => { timings.push(event); },
    fetch: async () => new Response(JSON.stringify({ choices: [{ message: { content: "private invalid json" } }] })),
  });
  await assert.rejects(refiner.refine({ rawTranscript: transcript, normalizedTranscript: transcript,
    protectedTokens: [] }), /invalid JSON/);
  assert.deepEqual(timings, [{ stage: "refine_complete", durationMs: 0, elapsedMs: 0, outcome: "failed" }]);
});

test("runtime exposes offline dependencies and timing without changing environment or making cloud calls", async () => {
  const f = fixture();
  const environment = Object.freeze({ VIBECODING_VOICE_ENABLE: "true", DASHSCOPE_WORKSPACE_ID: "workspace-offline",
    DASHSCOPE_REGION: "cn-beijing", DASHSCOPE_API_KEY: "private-api-key", VIBECODING_REFINER_MODEL: "offline-fixture",
    VIBECODING_LOCAL_REFINE_MAX_CHARS: "0" });
  // Runtime generates task IDs; echo the run-task ID rather than patch global randomness.
  let runtimeTaskId = "";
  f.socket.sendText = (value) => { runtimeTaskId = JSON.parse(value).header.task_id; };
  f.socket.receive = () => {
    const event = f.responses.shift() as ReturnType<typeof server>;
    return { ...event, header: { ...event.header, task_id: runtimeTaskId } };
  };
  const factory = createVoiceSinkFactoryFromEnvironment(environment, {
    socketFactory: f.options.socketFactory, refiner: f.options.refiner,
    now: f.options.now, onTiming: f.options.onTiming,
  });
  assert.ok(factory);
  const sink = factory(start, {} as Parameters<typeof factory>[1]);
  await sink.start(start);
  assert.equal((await sink.finish({ totalBytes: 0, audioSha256: "0".repeat(64) }))?.refinedText, draft.prompt);
  assert.deepEqual(f.timings.map((event) => event.stage),
    ["uplink_complete", "asr_final", "refine_complete", "review_ready"]);
});

test("an empty ASR result fails ASR and does not claim final transcription success", async () => {
  const f = fixture();
  await f.sink.start(start);
  f.responses.splice(0, f.responses.length, server("task-finished"));
  await assert.rejects(f.sink.finish(), /no final transcript/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "failed"]]);
});

test("ASR deadline expiry emits one failed final stage and still closes the socket", async () => {
  const f = fixture({ transcriptionBudgetMs: 10, finishBudgetMs: 100, minimumRefineBudgetMs: 20 });
  await f.sink.start(start);
  await assert.rejects(f.sink.finish(), /exceeded its deadline/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "failed"]]);
  assert.equal(f.closes(), 1);
});

test("refinement timeout is terminal for timing even when the refiner later rejects", async () => {
  const work = Promise.withResolvers<typeof draft>();
  const f = fixture({ finishBudgetMs: 30, transcriptionBudgetMs: 20, minimumRefineBudgetMs: 5,
    refiner: { refine: () => work.promise } });
  await f.sink.start(start);
  // Avoid consuming this deliberately tiny deadline in the fake ASR receive.
  f.socket.receive = () => f.responses.shift();
  await assert.rejects(f.sink.finish(), /Bailian refiner failed/);
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "ok"], ["refine_complete", "failed"]]);
  work.reject(new Error("private late rejection"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.timings.length, 3);
});

test("cancellation during refinement suppresses late completion telemetry", async () => {
  const entered = Promise.withResolvers<void>();
  const work = Promise.withResolvers<typeof draft>();
  const f = fixture({ refiner: { refine: () => { entered.resolve(); return work.promise; } } });
  await f.sink.start(start);
  const finishing = f.sink.finish();
  await entered.promise;
  f.clock.value += 12;
  await f.sink.abort();
  work.resolve(draft);
  await finishing;
  assert.deepEqual(f.timings.map(({ stage, outcome }) => [stage, outcome]),
    [["uplink_complete", "ok"], ["asr_final", "ok"], ["refine_complete", "cancelled"]]);
  assert.equal(f.closes(), 1);
});

test("streamed sentence finals do not prematurely end the ASR stage", async () => {
  const f = fixture();
  await f.sink.start(start);
  Object.defineProperty(f.socket, "pending", { get: () => f.responses.length });
  f.responses.splice(0, f.responses.length, finalSentence());
  await f.sink.write(Buffer.from([0x44, 0x44]));
  assert.equal(f.sink.partialTranscript, transcript);
  assert.deepEqual(f.timings, []);
  f.responses.push(server("task-finished"));
  await f.sink.finish();
  assert.equal(f.timings[1].stage, "asr_final");
  assert.equal(f.timings[1].durationMs, 15);
});

test("async observer rejections cannot become unhandled rejections", async () => {
  const f = fixture({ onTiming: async () => { throw new Error("private observer failure"); },
    onStage: async () => { throw new Error("private legacy observer failure"); } });
  await f.sink.start(start);
  assert.equal((await f.sink.finish()).refinedText, draft.prompt);
  await new Promise((resolve) => setImmediate(resolve));
});

test("shared chat refiner keeps each concurrent call's timing independent", async () => {
  let clock = 0;
  const timings: VoiceStageTimingEvent[] = [];
  const pending = [Promise.withResolvers<Response>(), Promise.withResolvers<Response>()];
  let index = 0;
  const refiner = new BailianChatRefiner({ endpoint: bailianChatEndpoint("workspace-offline", "cn-beijing"),
    apiKey: "private-api-key", model: "offline-fixture", now: () => clock,
    onTiming: (event) => { timings.push(event); }, fetch: () => pending[index++].promise });
  const input = { rawTranscript: transcript, normalizedTranscript: transcript, protectedTokens: [] };
  const first = refiner.refine(input);
  clock = 10;
  const second = refiner.refine(input);
  const response = () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(draft) } }] }));
  clock = 30;
  pending[1].resolve(response());
  await second;
  clock = 50;
  pending[0].resolve(response());
  await first;
  assert.deepEqual(timings.map(({ durationMs, elapsedMs }) => [durationMs, elapsedMs]), [[20, 20], [50, 50]]);
});

test("runtime default diagnostics contain only fixed stages, outcomes and numeric timings", async (t) => {
  const f = fixture();
  const logs: string[] = [];
  t.mock.method(process.stderr, "write", (value: string) => { logs.push(value); return true; });
  let runtimeTaskId = "";
  f.socket.sendText = (value) => { runtimeTaskId = JSON.parse(value).header.task_id; };
  f.socket.receive = () => {
    const event = f.responses.shift() as ReturnType<typeof server>;
    return { ...event, header: { ...event.header, task_id: runtimeTaskId } };
  };
  const factory = createVoiceSinkFactoryFromEnvironment({ VIBECODING_VOICE_ENABLE: "true",
    DASHSCOPE_WORKSPACE_ID: "workspace-offline", DASHSCOPE_REGION: "cn-beijing",
    DASHSCOPE_API_KEY: "private-api-key", VIBECODING_REFINER_MODEL: "offline-fixture" }, {
    socketFactory: f.options.socketFactory, refiner: f.options.refiner, now: f.options.now,
  });
  assert.ok(factory);
  const sink = factory(start, {} as Parameters<typeof factory>[1]);
  await sink.start(start);
  await sink.finish({ totalBytes: 0, audioSha256: "0".repeat(64) });
  assert.equal(logs.length, 4);
  for (const line of logs) {
    assert.match(line, /^VibeCoding Voice (uplink_complete|asr_final|refine_complete|review_ready) ok in \d+ms elapsed=\d+ms\n$/u);
    assert.equal(line.includes("private"), false);
    assert.equal(line.includes(runtimeTaskId), false);
  }
});

test("standalone chat timeout is a failed phase with no error content in telemetry", async () => {
  const timings: VoiceStageTimingEvent[] = [];
  const refiner = new BailianChatRefiner({ endpoint: bailianChatEndpoint("workspace-offline", "cn-beijing"),
    apiKey: "private-api-key", model: "offline-fixture", timeoutMs: 5,
    onTiming: (event) => { timings.push(event); },
    fetch: async (_url, options) => new Promise<Response>((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(new Error("private abort detail")), { once: true });
    }),
  });
  await assert.rejects(refiner.refine({ rawTranscript: transcript, normalizedTranscript: transcript,
    protectedTokens: [] }), /private abort detail/);
  assert.equal(timings.length, 1);
  assert.equal(timings[0].stage, "refine_complete");
  assert.equal(timings[0].outcome, "failed");
  assert.ok(timings[0].durationMs >= 0);
  assert.equal(JSON.stringify(timings).includes("private"), false);
});
