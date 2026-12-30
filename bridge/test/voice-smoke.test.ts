import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import type { BailianRealtimeSocket } from "../src/asr/bailian-realtime-sink.ts";
import { decodeSmokeAudio, runVoiceSmoke, voiceSmokeTest } from "../src/asr/voice-smoke.ts";

test("Voice cloud smoke validates ASR lifecycle and refiner without printing secrets or transcript", async () => {
  const taskEvents: unknown[] = [];
  let taskId = "";
  const socket: BailianRealtimeSocket = {
    sendText: (text) => {
      const value = JSON.parse(text) as { header: { action: string; task_id: string } };
      taskId = value.header.task_id;
      if (value.header.action === "run-task") taskEvents.push({ header: { event: "task-started", task_id: taskId } });
      if (value.header.action === "finish-task") taskEvents.push({ header: { event: "task-finished", task_id: taskId } });
    },
    sendBinary: (bytes) => { assert.equal(bytes.byteLength, 3_200); },
    receive: () => taskEvents.shift(), close: () => {},
  };
  let output = "";
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((value: string | Uint8Array) => { output += String(value); return true; }) as typeof process.stdout.write;
  try {
    await runVoiceSmoke({
      DASHSCOPE_WORKSPACE_ID: "workspace-1", DASHSCOPE_REGION: "cn-beijing",
      DASHSCOPE_API_KEY: "do-not-print", VIBECODING_REFINER_MODEL: "qwen-plus",
    }, { connect: ({ headers }) => {
      assert.equal(headers.Authorization, "Bearer do-not-print"); return socket;
    } }, async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      prompt: "请运行测试", summary: "运行测试", assumptions: [], unresolved: [],
    }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    new Uint8Array(3_200).fill(1));
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.equal(output, "ASR_HANDSHAKE OK\nASR_TASK OK\nREFINER OK\nVOICE_CLOUD READY\n");
  assert.doesNotMatch(output, /workspace|do-not-print|请运行测试/u);
});

test("Voice cloud smoke arguments are strict", () => {
  assert.equal(voiceSmokeTest.parseArguments(["--audio", "./test.pcm", "--config", "./voice.json"]).configPath,
    resolve("voice.json"));
  assert.equal(voiceSmokeTest.parseArguments(["--audio", "./test.pcm"]).audioPath,
    resolve("test.pcm"));
  assert.throws(() => voiceSmokeTest.parseArguments(["--key", "secret"]), /Usage/u);
});

test("Voice cloud smoke rejects silent or ambiguous audio before any cloud request", () => {
  assert.throws(() => decodeSmokeAudio("silent.pcm", new Uint8Array(3_200)), /silent/u);
  assert.throws(() => decodeSmokeAudio("audio.mp3", new Uint8Array(3_200).fill(1)), /\.wav, \.pcm or \.opus/u);
  assert.throws(() => decodeSmokeAudio("short.pcm", new Uint8Array(3_198).fill(1)), /0.1 to 10/u);
  // Opus arrives already encoded, so only the container is checked - but it is
  // checked, so a mislabelled file cannot reach the cloud.
  assert.throws(() => decodeSmokeAudio("bad.opus", new Uint8Array(3_200).fill(1)), /Ogg container/u);
  const ogg = new Uint8Array(3_200);
  ogg.set(new TextEncoder().encode("OggS"), 0);
  assert.equal(decodeSmokeAudio("good.opus", ogg).byteLength, 3_200);
});
