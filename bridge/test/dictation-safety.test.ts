import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { BailianChatRefiner, bailianChatEndpoint } from "../src/asr/bailian-chat-refiner.ts";
import {
  ActiveWindowPromptAdapter,
  applicationOfTarget,
  isTerminalApplication,
} from "../src/input/active-window-adapter.ts";
import { ActiveWindowInput, type HelperInvocation, type HelperRunner } from "../src/input/active-window-input.ts";
import { sanitizeDictationText } from "../src/voice/dictation-text.ts";
import { VoicePcmSessionReceiver } from "../src/voice/pcm-session.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";

const ok = (value: Record<string, unknown>): HelperInvocation =>
  ({ stdout: JSON.stringify(value), stderr: "", exitCode: 0 });

/** A helper whose frontmost application is fixed, recording every call it receives. */
function recordingInput(frontmost: string, calls: Array<{ args: string[]; stdin: string | null }>): ActiveWindowInput {
  const runner: HelperRunner = async (_executable, args, stdin) => {
    calls.push({ args: [...args], stdin });
    const bundleId = args[0] === "frontmost" ? frontmost : args[1] ?? frontmost;
    return ok({ ok: true, app: "Window title that must not be logged", bundleId });
  };
  return new ActiveWindowInput({ executable: "helper", runner });
}

test("dictation text loses control characters and folds line breaks to one space", () => {
  assert.equal(sanitizeDictationText("ls\r\nrm -rf build"), "ls rm -rf build");
  assert.equal(sanitizeDictationText("a \n\n b\tc"), "a b c");
  assert.equal(sanitizeDictationText("x\u001b[2Jy\u0000z\u007f\u009b"), "x[2Jyz");
  assert.equal(sanitizeDictationText("first\u2028second\u2029third\u0085fourth"), "first second third fourth");
  assert.equal(sanitizeDictationText("keep  two spaces"), "keep  two spaces");
  assert.equal(sanitizeDictationText("中文，标点。OK"), "中文，标点。OK");
  assert.equal(sanitizeDictationText("\n\t\r"), "");
});

test("every paste is sanitised at the helper boundary", async () => {
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const input = recordingInput("com.example.editor", calls);
  await input.paste("echo ok\nshutdown now\u001b", "com.example.editor");
  assert.deepEqual(calls.map((call) => call.stdin), ["echo ok shutdown now"]);
  await assert.rejects(input.paste("\r\n\u0000"), /input_empty/u);
});

test("the count kept for Reset is of the sanitised text that was inserted", async () => {
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const delivered: Array<{ graphemes: number }> = [];
  const adapter = new ActiveWindowPromptAdapter({
    input: recordingInput("com.anthropic.claudefordesktop", calls),
    onDelivered: (delivery) => delivered.push(delivery),
  });
  await adapter.submitText("claude", "ab\r\ncd");
  assert.equal(calls.at(-1)?.stdin, "ab cd");
  assert.equal(delivered[0]?.graphemes, 5);
});

test("a Watch-chosen bundle id is honoured only as the window already in front", async () => {
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const adapter = new ActiveWindowPromptAdapter({ input: recordingInput("com.example.editor", calls) });
  const error = await adapter.submitText("com.example.other", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "window_focus_changed");
  // Refused before anything was raised or pasted.
  assert.deepEqual(calls.map((call) => call.args[0]), ["frontmost"]);
});

test("a terminal in front is refused for Watch-chosen and focus-following dictation", async () => {
  for (const terminal of ["com.apple.Terminal", "com.googlecode.iterm2", "dev.warp.Warp-Stable",
    "org.alacritty", "net.kovidgoyal.kitty", "com.github.wez.wezterm", "com.mitchellh.ghostty"]) {
    for (const target of [terminal, ""]) {
      const calls: Array<{ args: string[]; stdin: string | null }> = [];
      const adapter = new ActiveWindowPromptAdapter({ input: recordingInput(terminal, calls) });
      const error = await adapter.submitText(target, "rm -rf ~").catch((caught: unknown) => caught);
      assert.ok(error instanceof VoiceFailure, `${terminal} must be refused`);
      assert.equal(error.code, "target_not_writable");
      assert.equal(calls.some((call) => call.args[0] === "paste" || call.args[0] === "activate"), false);
    }
  }
});

test("focus-following dictation pins the paste to the verified frontmost application", async () => {
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const adapter = new ActiveWindowPromptAdapter({ input: recordingInput("com.example.editor", calls) });
  assert.equal(await adapter.submitText("", "hi"), "window-com.example.editor");
  assert.deepEqual(calls.map((call) => call.args), [["frontmost"], ["paste", "com.example.editor"]]);
});

test("a Watch-chosen identifier is never raised while recording", async () => {
  const calls: Array<{ args: string[]; stdin: string | null }> = [];
  const adapter = new ActiveWindowPromptAdapter({ input: recordingInput("com.example.editor", calls) });
  await adapter.prepareTarget("com.example.other");
  assert.deepEqual(calls, []);
  await adapter.prepareTarget("codex");
  assert.deepEqual(calls.map((call) => call.args), [["activate", "com.openai.codex"]]);
});

test("terminal detection covers macOS bundle ids and Windows window tokens", () => {
  assert.equal(isTerminalApplication("win32-window:12:34:WindowsTerminal.exe"), true);
  assert.equal(isTerminalApplication("win32-window:12:34:cmd.exe"), true);
  assert.equal(isTerminalApplication("win32-window:12:34:Codex.exe"), false);
  assert.equal(isTerminalApplication("com.anthropic.claudefordesktop"), false);
  assert.equal(applicationOfTarget("win32-window:12:34:DeepSeek Harness.exe"), "DeepSeek Harness.exe");
});

test("the delivery event names the application for the log, separately from the window title", async () => {
  const seen: Array<{ app: string; application: string }> = [];
  const runner: HelperRunner = async () =>
    ok({ ok: true, app: "Quarterly plan - draft", bundleId: "win32-window:12:34:Codex.exe" });
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: false,
    resolveApplication: () => "win32-window:12:34:Codex.exe",
    input: new ActiveWindowInput({ executable: "helper", runner }),
    onDelivery: (event) => seen.push(event),
  });
  await adapter.submitText("codex", "hi");
  assert.equal(seen[0]?.application, "Codex.exe");
  assert.equal(seen[0]?.app, "Quarterly plan - draft");
});

test("the Bridge start-up log uses the application name, not the window title", async () => {
  const source = await readFile(new URL("../src/runtime/start.ts", import.meta.url), "utf8");
  const start = source.indexOf("onDelivery:");
  const body = source.slice(start, source.indexOf("})", start));
  assert.match(body, /application/u);
  assert.doesNotMatch(body, /\$\{app\}/u);
});

test("the review shown on the Watch is the sanitised text that will be delivered", async () => {
  let now = 1_000;
  const receiver = new VoicePcmSessionReceiver({
    start: () => undefined, write: () => undefined, abort: () => undefined,
    finish: () => ({ rawText: "raw", refinedText: "line one\nline two\u001b", dictionaryMatches: [] }),
  }, () => now);
  const id = "123e4567-e89b-42d3-a456-426614174000";
  await receiver.start({ type: "voice.start", voiceSessionId: id, format: "opus", sampleRate: 16_000,
    channels: 1, frameDurationMs: 20, preSkip: 312 });
  const audio = Buffer.alloc(1_024, 7);
  await receiver.chunk({ type: "voice.chunk", voiceSessionId: id, sequence: 0, bytes: audio });
  const { createHash } = await import("node:crypto");
  await receiver.finish({ type: "voice.finish", voiceSessionId: id, totalChunks: 1, totalBytes: audio.byteLength,
    audioSha256: createHash("sha256").update(audio).digest("hex") });
  await new Promise((resolve) => setImmediate(resolve));
  now += 10;
  const ack = await receiver.status({ type: "voice.status", voiceSessionId: id });
  assert.equal(ack.review?.refinedText, "line one line two");
  assert.equal(ack.review?.rawText, "raw");
});

test("the cloud refiner receives the words only, never the routing target, and its output is sanitised", async () => {
  let request: RequestInit | undefined;
  const refiner = new BailianChatRefiner({
    endpoint: bailianChatEndpoint("workspace-1", "cn-beijing"), apiKey: "secret", model: "qwen-plus",
    fetch: async (_url, init) => {
      request = init;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        prompt: "run tests\nthen deploy\u0007", summary: "run\ttests", assumptions: [], unresolved: [],
      }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    },
  });
  const draft = await refiner.refine({ rawTranscript: "run tests", normalizedTranscript: "run tests",
    protectedTokens: [],
    target: { hostId: "example-pc", provider: "codex", sessionId: "thread-secret", leaseEpoch: 4_242 } });
  assert.equal(draft.prompt, "run tests then deploy");
  assert.equal(draft.summary, "run tests");
  const body = String(request?.body);
  for (const leaked of ["example-pc", "thread-secret", "4242", "leaseEpoch", "hostId", "sessionId", "target"]) {
    assert.equal(body.includes(leaked), false, `${leaked} must not be sent to the refiner`);
  }
  const user = JSON.parse(JSON.parse(body).messages[1].content) as Record<string, unknown>;
  assert.deepEqual(Object.keys(user).sort(), ["protectedTokens", "rawTranscript", "transcript"]);
});

const HELPER = fileURLToPath(new URL("../native/windows/VibeCodingInputHelper.py", import.meta.url));

function python(script: string): { status: number | null; stdout: string; stderr: string } {
  const prelude = "import importlib.util\n" +
    `s=importlib.util.spec_from_file_location('h', r'${HELPER.replaceAll("'", "''")}')\n` +
    "m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\n";
  const result = spawnSync("py.exe", ["-3", "-c", prelude + script], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("the Windows helper strips control characters itself before pasting",
  { skip: process.platform !== "win32" }, () => {
    const result = python(
      "import json\n" +
      "print(json.dumps([m.sanitize_paste_text('a\\r\\n b\\x1b[2Jc\\x00 d  e\\u2028f\\t'), " +
      "m.sanitize_paste_text('\\n\\t')]))\n");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), ["a b[2Jc d  e f", ""]);
  });

test("the Windows helper restores the clipboard it borrowed, unless the user copied since",
  { skip: process.platform !== "win32" }, () => {
    // Runs against the real clipboard: the snapshot taken first is put back by
    // the restore under test, so the clipboard ends as it started.
    const result = python(
      "import json\n" +
      "before=m.snapshot_clipboard()\n" +
      "assert before is not None\n" +
      "sequence=m.set_clipboard('vibecoding-clipboard-probe')\n" +
      "borrowed=m.snapshot_clipboard()\n" +
      "restored=m.restore_clipboard(before, sequence)\n" +
      "after=m.snapshot_clipboard()\n" +
      "stale=m.restore_clipboard(before, sequence)\n" +
      "print(json.dumps({'borrowed': any(f==13 and b'v\\x00i\\x00b\\x00e' in d for f,d in borrowed)," +
      "'restored': restored, 'equal': before==after, 'stale': stale}))\n");
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { borrowed: true, restored: true, equal: true, stale: false });
  });

test("the Windows paste path snapshots before and restores after, with no Return", async () => {
  const source = await readFile(HELPER, "utf8");
  const start = source.indexOf("def run_paste");
  const body = source.slice(start, source.indexOf("\ndef ", start + 1));
  assert.ok(body.indexOf("sanitize_paste_text") < body.indexOf("set_clipboard(text)"));
  assert.ok(body.indexOf("snapshot_clipboard()") < body.indexOf("set_clipboard(text)"));
  assert.ok(body.indexOf("send_paste()") < body.lastIndexOf("schedule_clipboard_restore"));
  assert.doesNotMatch(body, /VK_RETURN/u);
  assert.match(source, /flush_pending_clipboard_restore\(\)\r?\n\r?\n\r?\ndef main/u);
});

test("the macOS helper sanitises the text it pastes", async () => {
  const source = await readFile(new URL("../native/macos/VibeCodingInputHelper.swift", import.meta.url), "utf8");
  assert.match(source, /private func sanitizePasteText/u);
  assert.match(source, /let text = sanitizePasteText\(decoded\)/u);
  assert.match(source, /snapshotPasteboard\(pasteboard\)/u);
  assert.match(source, /restorePasteboard\(pasteboard, snapshot\)/u);
});
