import assert from "node:assert/strict";
import test from "node:test";
import { createBailianAsrConfig, readBailianApiKey, readBailianAsrConfig } from "../src/asr/bailian-config.ts";
import { buildBailianFinishTask, buildBailianRunTask, parseBailianServerEvent } from "../src/asr/bailian-protocol.ts";
import { createVoiceReviewBundle, normalizeTranscript } from "../src/asr/voice-review.ts";

test("Bailian ASR baseline uses secure WebSocket and documented realtime model", () => {
  const config = createBailianAsrConfig("workspace-1", "cn-beijing");
  assert.equal(config.endpoint.href, "wss://workspace-1.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference");
  assert.equal(config.model, "fun-asr-realtime");
  assert.equal(config.enableHotwords, true);
  assert.throws(() => createBailianAsrConfig("workspace-1", "ap-southeast-1" as never), /cn-beijing/);
});

test("ASR key must come from host environment", () => {
  assert.equal(readBailianApiKey({ DASHSCOPE_API_KEY: " test-key " }), "test-key");
  assert.throws(() => readBailianApiKey({}));
  assert.throws(() => readBailianAsrConfig({ DASHSCOPE_WORKSPACE_ID: "workspace-1" }));
  assert.throws(() => readBailianAsrConfig({ DASHSCOPE_WORKSPACE_ID: "workspace-1",
    DASHSCOPE_REGION: "ap-southeast-1" }), /cn-beijing/);
});

test("Bailian frames follow run, final result, and finish protocol", () => {
  const config = createBailianAsrConfig("workspace-1", "cn-beijing");
  const taskId = "2bf83b9a-baeb-4fda-8d9a-123456789abc";
  const run = buildBailianRunTask(config, { taskId, vocabularyId: "vocab-1", languageHint: "zh" });
  assert.equal((run.header as { action: string }).action, "run-task");
  assert.deepEqual(buildBailianFinishTask(taskId), {
    header: { action: "finish-task", task_id: taskId, streaming: "duplex" },
    payload: { input: {} },
  });
  assert.deepEqual(parseBailianServerEvent({
    header: { event: "result-generated", task_id: taskId },
    payload: { output: { sentence: { sentence_id: 1, sentence_end: true, heartbeat: false, text: "运行测试" } } },
  }), { type: "final", taskId, sentenceId: 1, text: "运行测试" });
});

test("voice refinement preserves raw text and protected dictionary tokens", () => {
  const normalized = normalizeTranscript("在 code x 里跑 unit test", [
    { heard: "code x", canonical: "Codex", protected: true },
    { heard: "unit test", canonical: "单元测试", protected: false },
  ]);
  const bundle = createVoiceReviewBundle(normalized, {
    prompt: "请在 Codex 中运行单元测试。",
    summary: "运行测试",
    assumptions: [],
    unresolved: [],
  });
  assert.equal(bundle.rawTranscript, "在 code x 里跑 unit test");
  assert.equal(bundle.mustReview, true);
  assert.throws(() => createVoiceReviewBundle(normalized, {
    prompt: "请运行单元测试。",
    summary: "运行测试",
    assumptions: [],
    unresolved: [],
  }));
});
