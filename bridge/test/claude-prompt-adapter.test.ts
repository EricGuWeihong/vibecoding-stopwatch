import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { ClaudeCliPromptAdapter, spawnClaudePrompt } from "../src/providers/claude/prompt-adapter.ts";

test("Claude voice input resumes the exact session and keeps reviewed text out of argv", async () => {
  const calls: Array<{ executable: string; args: readonly string[]; prompt: string; expectedSessionId: string }> = [];
  const adapter = new ClaudeCliPromptAdapter({ executable: "claude.exe", runner: async (executable, args, prompt, expectedSessionId) => {
    calls.push({ executable, args, prompt, expectedSessionId });
    return "dispatch-1";
  } });
  assert.equal(await adapter.submitText("123e4567-e89b-42d3-a456-426614174000", "运行测试。"), "dispatch-1");
  assert.equal(calls[0].executable, "claude.exe");
  assert.deepEqual(calls[0].args, ["--print", "--resume", "123e4567-e89b-42d3-a456-426614174000",
    "--input-format", "stream-json", "--output-format", "stream-json", "--replay-user-messages",
    "--verbose", "--permission-mode", "default"]);
  assert.equal(calls[0].args.includes("运行测试。"), false);
  assert.equal(calls[0].prompt, "运行测试。");
  assert.equal(calls[0].expectedSessionId, "123e4567-e89b-42d3-a456-426614174000");
  await assert.rejects(adapter.submitText("bad\nsession", "x"), /Invalid Claude sessionId/);
});

test("Claude subprocess requires an exact replay acknowledgement for the reviewed prompt", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/fake-claude-stream.mjs", import.meta.url));
  const sessionId = "123e4567-e89b-42d3-a456-426614174000";
  assert.match(await spawnClaudePrompt(process.execPath, [fixture, sessionId], "运行测试。\n只执行一次。", sessionId),
    /^claude-dispatch-/u);
  await assert.rejects(
    spawnClaudePrompt(process.execPath, [fixture, "00000000-0000-4000-8000-000000000000"], "x", sessionId),
    /different session/u,
  );
});
