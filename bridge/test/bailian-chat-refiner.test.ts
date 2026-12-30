import assert from "node:assert/strict";
import test from "node:test";

import { BailianChatRefiner, bailianChatEndpoint } from "../src/asr/bailian-chat-refiner.ts";
import { createVoiceSinkFactoryFromEnvironment } from "../src/asr/voice-runtime.ts";

test("Bailian Chat refiner uses HTTPS JSON mode and parses only the fixed draft schema", async () => {
  let request: RequestInit | undefined;
  const refiner = new BailianChatRefiner({
    endpoint: bailianChatEndpoint("workspace-1", "cn-beijing"), apiKey: "secret", model: "qwen-plus",
    fetch: async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        prompt: "请运行测试。", summary: "运行测试", assumptions: [], unresolved: [],
      }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  assert.deepEqual(await refiner.refine({ rawTranscript: "跑测试", normalizedTranscript: "运行测试",
    protectedTokens: [], target: { hostId: "mac", provider: "codex", sessionId: "thread", leaseEpoch: 7 } }), {
    prompt: "请运行测试。", summary: "运行测试", assumptions: [], unresolved: [],
  });
  const body = JSON.parse(String(request?.body));
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(body.enable_thinking, false);
  assert.equal((request?.headers as Record<string, string>).Authorization, "Bearer secret");
});

test("voice runtime is disabled by default and fails closed on partial configuration", () => {
  assert.equal(createVoiceSinkFactoryFromEnvironment({}), undefined);
  assert.throws(() => createVoiceSinkFactoryFromEnvironment({ VIBECODING_VOICE_ENABLE: "true" }),
    /DASHSCOPE_WORKSPACE_ID/);
  assert.throws(() => createVoiceSinkFactoryFromEnvironment({
    VIBECODING_VOICE_ENABLE: "true", DASHSCOPE_WORKSPACE_ID: "workspace-1",
    DASHSCOPE_REGION: "cn-beijing", DASHSCOPE_API_KEY: "secret",
  }), /REFINER_MODEL/);
  assert.equal(typeof createVoiceSinkFactoryFromEnvironment({
    VIBECODING_VOICE_ENABLE: "true", DASHSCOPE_WORKSPACE_ID: "workspace-1",
    DASHSCOPE_REGION: "cn-beijing", DASHSCOPE_API_KEY: "secret",
    VIBECODING_REFINER_MODEL: "qwen-plus",
    VIBECODING_VOICE_DICTIONARY_JSON: JSON.stringify([
      { heard: "code x", canonical: "Codex", protected: true },
    ]),
  }), "function");
});
