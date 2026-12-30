import assert from "node:assert/strict";
import test from "node:test";

import { createBailianAsrConfig } from "../src/asr/bailian-config.ts";
import { BailianRealtimeVoiceSink, type BailianRealtimeSocket } from "../src/asr/bailian-realtime-sink.ts";
import type { VoicePcmStart } from "../src/voice/pcm-session.ts";

const taskId = "2bf83b9a-baeb-4fda-8d9a-123456789abc";
const start: VoicePcmStart = { type: "voice.start",
  voiceSessionId: "123e4567-e89b-42d3-a456-426614174000",
  target: { hostId: "mac-personal", provider: "codex", sessionId: "thread-1", leaseEpoch: 7 },
  format: "pcm_s16le", sampleRate: 16_000, channels: 1 };

/** `[u16 length][packet]` back to back, the framing the Watch uploads. */
function opusChunk(packets: number, packetBytes: number): Uint8Array {
  const out = new Uint8Array(packets * (packetBytes + 2));
  for (let index = 0; index < packets; index += 1) {
    const offset = index * (packetBytes + 2);
    out[offset] = packetBytes & 0xff;
    out[offset + 1] = packetBytes >> 8;
    out.fill(0x5a, offset + 2, offset + 2 + packetBytes);
  }
  return out;
}

function server(event: string, payload: unknown = {}): unknown {
  return { header: { event, task_id: taskId, ...(event === "task-failed"
    ? { error_code: "CLIENT_ERROR", error_message: "bad request" } : {}) }, payload };
}

test("Bailian sink follows run/start/binary/finish/final ordering and returns refined review", async () => {
  const sent: Array<string | Uint8Array> = [];
  const events = [server("task-started"), server("result-generated", { output: { sentence: {
    sentence_id: 2, sentence_end: true, heartbeat: false, text: "跑 unit test。",
  } } }), server("result-generated", { output: { sentence: {
    sentence_id: 1, sentence_end: true, heartbeat: false, text: "在 code x 里",
  } } }), server("task-finished")];
  let closed = false;
  const socket: BailianRealtimeSocket = {
    sendText: (value) => { sent.push(value); }, sendBinary: (value) => { sent.push(value.slice()); },
    receive: () => events.shift(), close: () => { closed = true; },
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: ({ headers }) => {
      assert.equal(headers.Authorization, "Bearer secret");
      assert.equal(headers["X-DashScope-WorkSpace"], "workspace-1");
      return socket;
    } }, createTaskId: () => taskId, vocabularyId: "vocab-1", languageHint: "zh",
    dictionary: [{ heard: "code x", canonical: "Codex", protected: true },
      { heard: "unit test", canonical: "单元测试", protected: false }],
    refiner: { refine: ({ normalizedTranscript }) => ({
      prompt: `请${normalizedTranscript.replace("跑 单元测试", "跑单元测试")}`,
      summary: "运行测试", assumptions: [], unresolved: [],
    }) },
  });
  await sink.start(start);
  await sink.write(Buffer.alloc(1_000, 0x44));
  const review = await sink.finish({ totalBytes: 1_000, audioSha256: "0".repeat(64) });
  assert.deepEqual(review, { rawText: "在 code x 里跑 unit test。",
    refinedText: "请在 Codex 里跑单元测试。", dictionaryMatches: ["Codex", "单元测试"] });
  assert.equal(JSON.parse(sent[0] as string).header.action, "run-task");
  assert.equal(sent[1] instanceof Uint8Array, true);
  assert.equal(JSON.parse(sent[2] as string).header.action, "finish-task");
  assert.equal(closed, true);
});

test("short normalized dictation bypasses remote refinement without changing its words", async () => {
  const events = [server("task-started"), server("result-generated", { output: { sentence: {
    sentence_id: 1, sentence_end: true, heartbeat: false, text: "测试 code x。",
  } } }), server("task-finished")];
  let refined = false;
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => ({
      sendText: () => {}, sendBinary: () => {}, receive: () => events.shift(), close: () => {},
    }) }, createTaskId: () => taskId,
    dictionary: [{ heard: "code x", canonical: "Codex", protected: true }],
    localRefineMaxChars: 80,
    refiner: { refine: () => { refined = true; throw new Error("must not refine"); } },
  });
  await sink.start(start);
  const review = await sink.finish({ totalBytes: 1_000, audioSha256: "0".repeat(64) });
  assert.equal(refined, false);
  assert.deepEqual(review, {
    rawText: "测试 code x。", refinedText: "测试 Codex。", dictionaryMatches: ["Codex"],
  });
});

test("Bailian sink rejects a refiner that removes protected dictionary tokens", async () => {
  const events = [server("task-started"), server("result-generated", { output: { sentence: {
    sentence_id: 1, sentence_end: true, heartbeat: false, text: "打开 code x",
  } } }), server("task-finished")];
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => {}, receive: () => events.shift(), close: () => {},
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    dictionary: [{ heard: "code x", canonical: "Codex", protected: true }],
    refiner: { refine: () => ({ prompt: "请打开工具", summary: "打开", assumptions: [], unresolved: [] }) },
  });
  await sink.start(start);
  await assert.rejects(sink.finish({ totalBytes: 1_000, audioSha256: "0".repeat(64) }),
    /changed or removed protected token/);
});

test("Bailian sink fails closed before PCM on unexpected start and preserves protected tokens", async () => {
  let binaryWrites = 0;
  let closed = false;
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => { binaryWrites += 1; },
    receive: () => server("task-finished"), close: () => { closed = true; },
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    refiner: { refine: () => ({ prompt: "x", summary: "x", assumptions: [], unresolved: [] }) },
  });
  await assert.rejects(sink.start(start), /did not acknowledge/);
  assert.equal(binaryWrites, 0);
  assert.equal(closed, true);
});

test("Bailian sink bounds an endless valid finish event stream", async () => {
  let calls = 0;
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => {},
    receive: () => calls++ === 0 ? server("task-started") : server("result-generated", { output: { sentence: {
      sentence_id: calls % 4, sentence_end: false, heartbeat: false, text: "partial",
    } } }),
    close: () => {},
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    refiner: { refine: () => ({ prompt: "x", summary: "x", assumptions: [], unresolved: [] }) },
  });
  await sink.start(start);
  await assert.rejects(sink.finish(), /too many finish events/);
});

test("an Opus session exposes settled and live recognition while the wearer is still speaking", async () => {
  // The device sends nothing but Opus. The drain used to sit behind the PCM
  // path's early return, so no partial ever reached the Watch and every event
  // the service emitted during a recording stayed queued in the transport
  // until it overran its limit and tore the session down mid-upload.
  const events: unknown[] = [server("task-started")];
  const socket: BailianRealtimeSocket = {
    sendText: () => {}, sendBinary: () => {},
    // A drain must never wait: reading an empty queue is the bug it guards.
    receive: () => {
      if (events.length === 0) throw new Error("receive would have waited for an event");
      return events.shift();
    },
    close: () => {},
    get pending() { return events.length; },
  };
  const sink = new BailianRealtimeVoiceSink({
    config: createBailianAsrConfig("workspace-1", "cn-beijing"), apiKey: "secret",
    socketFactory: { connect: () => socket }, createTaskId: () => taskId,
    refiner: { refine: () => ({ prompt: "x", summary: "x", assumptions: [], unresolved: [] }) },
  });
  await sink.start({ ...start, format: "opus", frameDurationMs: 20, preSkip: 312 });
  assert.equal(sink.partialTranscript, "");
  events.push(server("result-generated", { output: { sentence: {
    sentence_id: 1, sentence_end: true, heartbeat: false, text: "第一句话。",
  } } }), server("result-generated", { output: { sentence: {
    sentence_id: 2, sentence_end: false, heartbeat: false, text: "还没说完",
  } } }));
  await sink.write(opusChunk(25, 40));
  assert.equal(sink.partialTranscript, "第一句话。还没说完");
  assert.equal(socket.pending, 0);
});
