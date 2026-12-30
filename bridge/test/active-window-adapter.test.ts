import assert from "node:assert/strict";
import test from "node:test";

import { ActiveWindowPromptAdapter } from "../src/input/active-window-adapter.ts";
import { ActiveWindowInput, type HelperInvocation, type HelperRunner } from "../src/input/active-window-input.ts";
import { VoiceFailure } from "../src/voice/voice-failure.ts";
import type { VoiceDeliveryContext } from "../src/voice/wifi-voice-session.ts";

function adapterOver(invocation: HelperInvocation): ActiveWindowPromptAdapter {
  const runner: HelperRunner = async () => invocation;
  return new ActiveWindowPromptAdapter({
    input: new ActiveWindowInput({ executable: "helper", runner }),
  });
}

const ok = (stdout: string): HelperInvocation => ({ stdout, stderr: "", exitCode: 0 });

/** Records which application was activated and which one the paste targeted. */
function stubInput(activated: string[], pasted: string[]): ActiveWindowInput {
  const runner: HelperRunner = async (_executable, args) => {
    const [command, argument] = args;
    if (command === "activate") activated.push(argument ?? "");
    if (command === "paste") pasted.push(argument ?? "");
    return ok(JSON.stringify({ ok: true, app: argument ?? "", bundleId: argument ?? "" }));
  };
  return new ActiveWindowInput({ executable: "helper", runner });
}

test("a confirmed delivery succeeds", async () => {
  const adapter = adapterOver(ok('{"ok":true,"app":"文本编辑","bundleId":"com.apple.TextEdit","verified":true}'));
  assert.equal(await adapter.submitText("com.apple.TextEdit", "hi"), "window-com.apple.TextEdit");
});

test("an application that cannot be read back still succeeds", async () => {
  // Claude Desktop is Electron and never exposes its input box, so treating
  // "unverifiable" as failure would fail the most common path on this machine.
  const adapter = adapterOver(ok('{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop"}'));
  assert.equal(await adapter.submitText("com.anthropic.claudefordesktop", "hi"),
    "window-com.anthropic.claudefordesktop");
});

test("a paste proven not to have landed fails with an actionable reason", async () => {
  const adapter = adapterOver(ok('{"ok":true,"app":"Safari","bundleId":"com.apple.Safari","verified":false}'));
  const error = await adapter.submitText("com.apple.Safari", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.match(error.message, /Safari did not accept/);
});

test("a focus change is reported with the helper's own actionable hint", async () => {
  // The Watch renders this text, so a generic "delivery failed" would strand the
  // user without knowing that focus, not the Bridge, is the problem.
  const adapter = adapterOver({
    stdout: "",
    stderr: '{"error":"focus_changed","hint":"Focus moved to Safari before sending. Click back into the intended window and retry."}',
    exitCode: 1,
  });
  const error = await adapter.submitText("com.apple.TextEdit", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.match(error.message, /Focus moved to Safari/);
});

test("a missing Accessibility grant tells the user where to grant it", async () => {
  const adapter = adapterOver({
    stdout: "",
    stderr: '{"error":"accessibility_denied","hint":"Grant Accessibility in System Settings > Privacy & Security."}',
    exitCode: 1,
  });
  const error = await adapter.submitText("com.apple.TextEdit", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.match(error.message, /System Settings/);
});

test("the delivery observation carries the tri-state the Watch does not show", async () => {
  // The Watch only sees success or failure; the third state has to survive
  // somewhere, and that somewhere is the Bridge log.
  const seen: Array<{ app: string; verified: boolean | null; editableFocused: boolean | null;
                      focusedRole: string | null }> = [];
  const runner: HelperRunner = async () =>
    ok('{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop"}');
  const adapter = new ActiveWindowPromptAdapter({
    input: new ActiveWindowInput({ executable: "helper", runner }),
    onDelivery: (event) => seen.push(event),
  });
  await adapter.submitText("com.anthropic.claudefordesktop", "hi");
  assert.deepEqual(seen, [{ app: "Claude", application: "com.anthropic.claudefordesktop",
    verified: null, editableFocused: null, focusedRole: null }]);
});

test("a paste with nowhere to land is distinguishable from one the app hid", async () => {
  // Both report `verified` unknown and both are reported as delivered, so
  // without the second field a Cmd+V that reached no field at all was
  // indistinguishable in the log from Electron simply not exposing its text.
  const seen: Array<{ app: string; verified: boolean | null; editableFocused: boolean | null;
                      focusedRole: string | null }> = [];
  const runner: HelperRunner = async () =>
    ok('{"ok":true,"app":"Claude","bundleId":"com.anthropic.claudefordesktop",' +
       '"editableFocused":false,"focusedRole":"AXWebArea"}');
  const adapter = new ActiveWindowPromptAdapter({
    input: new ActiveWindowInput({ executable: "helper", runner }),
    onDelivery: (event) => seen.push(event),
  });
  await adapter.submitText("com.anthropic.claudefordesktop", "hi");
  assert.deepEqual(seen, [{ app: "Claude", application: "com.anthropic.claudefordesktop",
    verified: null, editableFocused: false, focusedRole: "AXWebArea" }]);
});

test("helper failures map to bounded codes rather than shipping free text", async () => {
  // The Watch renders a fixed string per code. Sending the helper's own hint
  // would put unbounded desktop-derived text on the wire and on a 466x466 screen.
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["focus_changed", "window_focus_changed"],
    ["accessibility_denied", "window_input_denied"],
    ["helper_missing", "window_helper_missing"],
    ["helper_timeout", "window_helper_missing"],
    ["no_frontmost_application", "window_focus_changed"],
  ];
  for (const [helperCode, expected] of cases) {
    const adapter = adapterOver({
      stdout: "", stderr: JSON.stringify({ error: helperCode, hint: "h" }), exitCode: 1,
    });
    const error = await adapter.submitText("com.apple.TextEdit", "hi").catch((caught: unknown) => caught);
    assert.ok(error instanceof VoiceFailure, `${helperCode} must raise a VoiceFailure`);
    assert.equal(error.code, expected, `${helperCode} must map to ${expected}`);
  }
});

test("an unrecognised helper code degrades to provider_rejected", async () => {
  const adapter = adapterOver({
    stdout: "", stderr: JSON.stringify({ error: "something_new", hint: "h" }), exitCode: 1,
  });
  const error = await adapter.submitText("com.apple.TextEdit", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "provider_rejected");
});

test("a paste that did not land is its own code, not a generic rejection", async () => {
  const adapter = adapterOver(ok('{"ok":true,"app":"Safari","bundleId":"com.apple.Safari","verified":false}'));
  const error = await adapter.submitText("com.apple.Safari", "hi").catch((caught: unknown) => caught);
  assert.ok(error instanceof VoiceFailure);
  assert.equal(error.code, "window_not_applied");
});

// The Watch names a provider, not an application, and claude used to map
// unconditionally to Claude Desktop. A Claude session running in a terminal is
// hosted by the terminal, so that pasted into an application the wearer was not
// looking at - and the focus command had just raised the other one.
test("dictation follows the application the focus actually raised", async () => {
  const activated: string[] = [];
  const pasted: string[] = [];
  const adapter = new ActiveWindowPromptAdapter({
    resolveApplication: (provider) => provider === "claude" ? "com.mitchellh.ghostty" : null,
    input: stubInput(activated, pasted),
  });

  await adapter.submitText("claude", "你好");

  assert.deepEqual(activated, ["com.mitchellh.ghostty"]);
  assert.deepEqual(pasted, ["com.mitchellh.ghostty"]);
});

test("Windows delivery trusts the prepared target and performs one focus-checked paste", async () => {
  const activated: string[] = [];
  const pasted: string[] = [];
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: false,
    resolveApplication: () => "ChatGPT.exe",
    input: stubInput(activated, pasted),
  });

  await adapter.submitText("codex", "测试");

  assert.deepEqual(activated, []);
  assert.deepEqual(pasted, ["ChatGPT.exe"]);
});

test("Windows provider aliases resolve to an exact foreground window before paste", async () => {
  const calls: string[][] = [];
  const exact = "win32-window:123:456:ChatGPT.exe";
  const runner: HelperRunner = async (_executable, args) => {
    calls.push([...args]);
    if (args[0] === "frontmost") {
      return ok(JSON.stringify({ ok: true, app: "Codex", bundleId: exact }));
    }
    return ok(JSON.stringify({ ok: true, app: "Codex", bundleId: exact, characters: 2 }));
  };
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: false,
    resolveApplication: () => "provider:codex",
    input: new ActiveWindowInput({ executable: "helper", runner }),
  });

  await adapter.submitText("codex", "测试");

  assert.deepEqual(calls, [
    ["frontmost", "provider:codex", "0"],
    ["paste", exact],
  ]);
});

test("dictation falls back to the provider application when no focus is remembered", async () => {
  const activated: string[] = [];
  const pasted: string[] = [];
  const adapter = new ActiveWindowPromptAdapter({
    resolveApplication: () => null,
    input: stubInput(activated, pasted),
  });

  await adapter.submitText("claude", "你好");

  assert.deepEqual(activated, ["com.anthropic.claudefordesktop"]);
});

test("a delivered prompt retains its voice session and original target", async () => {
  const delivered: unknown[] = [];
  const context: VoiceDeliveryContext = {
    voiceSessionId: "voice-claude-1",
    target: {
      hostId: "windows-host", provider: "window", sessionId: "claude",
      leaseEpoch: 23, conversationId: "claude-thread-1",
    },
  };
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: false,
    resolveApplication: () => "Claude.exe",
    isConversationFocused: () => true,
    input: stubInput([], []),
    onDelivered: (delivery) => delivered.push(delivery),
  });

  await adapter.submitText("claude", "测试", context);

  assert.deepEqual(delivered, [{
    bundleId: "Claude.exe", graphemes: 2,
    voiceSessionId: "voice-claude-1", target: context.target,
  }]);
});

test("window delivery refuses to paste when the selected conversation was not focused", async () => {
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: false,
    resolveApplication: () => "Claude.exe",
    isConversationFocused: () => false,
    input: stubInput([], []),
  });
  await assert.rejects(() => adapter.submitText("claude", "测试", {
    voiceSessionId: "voice-claude-2",
    target: { hostId: "windows-host", provider: "window", sessionId: "claude",
      leaseEpoch: 23, conversationId: "local_expected" },
  }), (error: unknown) => error instanceof VoiceFailure && error.detail === "conversation_not_focused");
});

test("window delivery rechecks the exact conversation after async focus work and before paste", async () => {
  let focusedConversation = "thread-a";
  const pasted: string[] = [];
  const runner: HelperRunner = async (_executable, args) => {
    const [command, argument] = args;
    if (command === "frontmost") {
      focusedConversation = "thread-b";
      return ok(JSON.stringify({ ok: true, app: "Codex", bundleId: "ChatGPT.exe" }));
    }
    if (command === "paste") pasted.push(argument ?? "");
    return ok(JSON.stringify({ ok: true, app: "Codex", bundleId: "ChatGPT.exe" }));
  };
  const adapter = new ActiveWindowPromptAdapter({
    activateBeforePaste: true,
    resolveApplication: () => "ChatGPT.exe",
    isConversationFocused: (_provider, conversationId) => focusedConversation === conversationId,
    input: new ActiveWindowInput({ executable: "helper", runner }),
  });

  await assert.rejects(() => adapter.submitText("codex", "不能误投", {
    voiceSessionId: "voice-codex-race",
    target: { hostId: "windows-host", provider: "window", sessionId: "codex",
      leaseEpoch: 23, conversationId: "thread-a" },
  }), (error: unknown) => error instanceof VoiceFailure && error.detail === "conversation_not_focused");
  assert.deepEqual(pasted, []);
});
