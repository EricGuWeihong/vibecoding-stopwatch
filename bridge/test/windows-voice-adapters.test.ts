import assert from "node:assert/strict";
import test from "node:test";

import { desktopInputSupportedOnPlatform, voicePromptAdaptersForPlatform } from "../src/runtime/start.ts";
import type { VoicePromptAdapter } from "../src/voice/wifi-voice-session.ts";

const codex = { provider: "codex", canResumeObserved: true,
  async submitText() { return "codex"; } } satisfies VoicePromptAdapter;
const windowInput = { provider: "window", canResumeObserved: true,
  async submitText() { return "window"; } } satisfies VoicePromptAdapter;

test("Windows routes Codex and Claude dictation through the visible focused window", () => {
  assert.deepEqual(voicePromptAdaptersForPlatform("win32", codex, windowInput), [windowInput]);
});

test("macOS preserves the existing Codex App Server and window adapters", () => {
  assert.deepEqual(voicePromptAdaptersForPlatform("darwin", codex, windowInput), [codex, windowInput]);
});

test("Windows exposes explicit Reset and Send desktop commands", () => {
  assert.equal(desktopInputSupportedOnPlatform("win32"), true);
  assert.equal(desktopInputSupportedOnPlatform("darwin"), true);
  assert.equal(desktopInputSupportedOnPlatform("linux"), false);
});
