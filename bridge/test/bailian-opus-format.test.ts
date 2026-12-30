import assert from "node:assert/strict";
import test from "node:test";

import { buildBailianRunTask } from "../src/asr/bailian-protocol.ts";

const config = {
  apiKey: "sk-test",
  workspaceId: "llm-test",
  region: "cn-beijing",
  model: "fun-asr-realtime",
} as never;

const taskId = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";

test("PCM stays the default so existing firmware is unaffected", () => {
  const task = buildBailianRunTask(config, { taskId });
  const parameters = (task as { payload: { parameters: Record<string, unknown> } }).payload.parameters;
  assert.equal(parameters.format, "pcm");
  assert.equal(parameters.sample_rate, 16_000);
});

test("opus is declared with the original sample rate, not the 48kHz granule rate", () => {
  // Bailian documents "opus/speex：必须使用Ogg封装"; the container carries 48kHz
  // granule positions internally but the declared rate stays the capture rate.
  const task = buildBailianRunTask(config, { taskId, audioFormat: "opus" });
  const parameters = (task as { payload: { parameters: Record<string, unknown> } }).payload.parameters;
  assert.equal(parameters.format, "opus");
  assert.equal(parameters.sample_rate, 16_000);
});

test("an unsupported format is rejected before any credential is used", () => {
  assert.throws(
    () => buildBailianRunTask(config, { taskId, audioFormat: "mp3" as never }),
    /audio format/iu,
  );
});
