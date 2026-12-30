import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main, voiceConfigCliTest } from "../src/asr/voice-config-cli.ts";
import { loadPrivateBailianApiKey } from "../src/asr/voice-user-config.ts";

test("Voice config CLI accepts only explicit bounded setup fields", () => {
  const parsed = voiceConfigCliTest.parseArguments([
    "--workspace-id", "workspace-1", "--region", "cn-beijing", "--model", "qwen-plus",
    "--language", "zh", "--api-key-file", "./key",
  ]);
  assert.equal(parsed.workspaceId, "workspace-1");
  assert.equal(parsed.region, "cn-beijing");
  assert.match(parsed.apiKeyPath ?? "", /key$/u);
  assert.equal(parsed.apiKeySource, "file");
  assert.equal(voiceConfigCliTest.parseArguments([
    "--workspace-id", "workspace-1", "--region", "cn-beijing", "--model", "qwen-plus",
    "--api-key-env", "DASHSCOPE_API_KEY",
  ]).apiKeySource, "environment");
  assert.throws(() => voiceConfigCliTest.parseArguments([
    "--workspace-id", "x", "--region", "bad", "--model", "qwen-plus",
  ]), /region/);
  assert.throws(() => voiceConfigCliTest.parseArguments([
    "--workspace-id", "x", "--region", "cn-beijing", "--model", "qwen-plus", "--secret", "x",
  ]), /Unknown/);
  assert.throws(() => voiceConfigCliTest.parseArguments([
    "--workspace-id", "x", "--region", "cn-beijing", "--model", "qwen-plus",
    "--api-key-file", "./key", "--api-key-env", "DASHSCOPE_API_KEY",
  ]), /only one/);
  assert.throws(() => voiceConfigCliTest.parseArguments([
    "--workspace-id", "", "--region", "cn-beijing", "--model", "qwen-plus",
  ]), /workspace/);
  assert.throws(() => voiceConfigCliTest.parseArguments([
    "--workspace-id", "workspace-1", "--region", "cn-beijing", "--model", "",
  ]), /model/);
});

test("Voice config CLI stores a hidden key separately and never embeds it in JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-voice-cli-"));
  let prompts = 0;
  await main([
    "--workspace-id", "workspace-1", "--region", "cn-beijing", "--model", "qwen-plus",
    "--config-dir", directory,
  ], async (_text, hidden) => {
    prompts += 1;
    assert.equal(hidden, true);
    return "never-store-this-key-in-json";
  });
  const config = await readFile(join(directory, "voice.json"), "utf8");
  const key = await readFile(join(directory, "bailian-api-key"), "utf8");
  assert.equal(prompts, 1);
  assert.doesNotMatch(config, /never-store-this-key-in-json/u);
  assert.match(config, /"apiKeySource": "file"/u);
  // On Windows the stored form is encrypted for this user; elsewhere the
  // private file holds the key itself. Either way it reads back unchanged.
  if (process.platform === "win32") {
    assert.match(key.trim(), /^dpapi:v1:[A-Za-z0-9+/]+={0,2}$/u);
    assert.doesNotMatch(key, /never-store-this-key-in-json/u);
  } else {
    assert.equal(key.trim(), "never-store-this-key-in-json");
  }
  assert.equal(await loadPrivateBailianApiKey(join(directory, "bailian-api-key")), "never-store-this-key-in-json");
});
