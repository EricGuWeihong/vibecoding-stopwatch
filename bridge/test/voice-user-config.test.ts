import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { loadVoiceRuntimeEnvironmentFile, parseVoiceUserConfig,
  resolveVoiceRuntimeEnvironment } from "../src/asr/voice-user-config.ts";

test("user Voice config loads a separate private API key and optional dictionary", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-voice-config-"));
  const keyPath = join(directory, "bailian-api-key");
  const dictionaryPath = join(directory, "dictionary.json");
  const configPath = join(directory, "voice.json");
  await writeFile(keyPath, "secret-key\n", { mode: 0o600 });
  await chmod(keyPath, 0o600);
  await writeFile(dictionaryPath, JSON.stringify([{ heard: "code x", canonical: "Codex", protected: true }]));
  await writeFile(configPath, JSON.stringify({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "file", apiKeyPath: keyPath, language: "zh", vocabularyId: "vocab-1", dictionaryPath }));
  const environment = await loadVoiceRuntimeEnvironmentFile(configPath, "darwin");
  assert.equal(environment.DASHSCOPE_API_KEY, "secret-key");
  assert.equal(environment.VIBECODING_ASR_LANGUAGE, "zh");
  assert.match(environment.VIBECODING_VOICE_DICTIONARY_JSON ?? "", /Codex/u);
});

test("Voice runtime resolves one whole profile without mixing partial environment fields", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-voice-resolve-"));
  const keyPath = join(directory, "key");
  const configPath = join(directory, "voice.json");
  await writeFile(keyPath, "file-secret", { mode: 0o600 });
  await chmod(keyPath, 0o600);
  await writeFile(configPath, JSON.stringify({ version: 2, enabled: true,
    workspaceId: "file-workspace", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "file", apiKeyPath: keyPath }));
  const fileProfile = await resolveVoiceRuntimeEnvironment(configPath, {
    DASHSCOPE_WORKSPACE_ID: "partial-env-must-not-win",
  }, "darwin");
  assert.equal(fileProfile.source, "file");
  assert.equal(fileProfile.environment.DASHSCOPE_WORKSPACE_ID, "file-workspace");
  assert.equal(fileProfile.environment.DASHSCOPE_API_KEY, "file-secret");
  const environmentProfile = await resolveVoiceRuntimeEnvironment(configPath, {
    VIBECODING_VOICE_ENABLE: "true", DASHSCOPE_WORKSPACE_ID: "env-workspace",
    DASHSCOPE_REGION: "cn-beijing", DASHSCOPE_API_KEY: "env-secret",
    VIBECODING_REFINER_MODEL: "qwen-plus",
  }, "darwin");
  assert.equal(environmentProfile.source, "environment");
  assert.equal(environmentProfile.environment.DASHSCOPE_WORKSPACE_ID, "env-workspace");
  assert.equal((await resolveVoiceRuntimeEnvironment(configPath,
    { VIBECODING_VOICE_ENABLE: "false" }, "darwin")).source, "disabled");
});

test("user Voice config rejects extra fields and non-private Unix secrets", async (context) => {
  assert.throws(() => parseVoiceUserConfig({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "file", apiKeyPath: "/tmp/key", surprise: true }), /Invalid Voice config fields/);
  if (process.platform === "win32") return context.skip("Unix permission fixture");
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-voice-secret-"));
  const keyPath = join(directory, "key");
  const configPath = join(directory, "voice.json");
  await writeFile(keyPath, "secret", { mode: 0o644 });
  await chmod(keyPath, 0o644);
  await writeFile(configPath, JSON.stringify({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "file", apiKeyPath: keyPath }));
  await assert.rejects(loadVoiceRuntimeEnvironmentFile(configPath, "darwin"), /current user/);
});

test("user Voice config can reference only the host DASHSCOPE_API_KEY environment", async () => {
  const directory = await mkdtemp(join(tmpdir(), "vibecoding-voice-env-"));
  const configPath = join(directory, "voice.json");
  await writeFile(configPath, JSON.stringify({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "environment" }));
  const loaded = await loadVoiceRuntimeEnvironmentFile(configPath, "darwin", { DASHSCOPE_API_KEY: "env-secret" });
  assert.equal(loaded.DASHSCOPE_API_KEY, "env-secret");
  await assert.rejects(loadVoiceRuntimeEnvironmentFile(configPath, "darwin", {}), /not configured/);
  assert.throws(() => parseVoiceUserConfig({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "cn-beijing", refinerModel: "qwen-plus",
    apiKeySource: "environment", apiKeyPath: "/must/not/be/mixed" }), /Invalid Voice config fields/);
  assert.throws(() => parseVoiceUserConfig({ version: 2, enabled: true,
    workspaceId: "workspace-1", region: "ap-southeast-1", refinerModel: "qwen-plus",
    apiKeySource: "environment" }), /Invalid Voice config fields/);
});
