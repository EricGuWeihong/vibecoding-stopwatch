import assert from "node:assert/strict";
import test from "node:test";

import { DshDesktopAdapter } from "../src/providers/dsh/desktop-adapter.ts";
import type {
  DshCompanionCommand,
  DshCompanionReceipt,
} from "../src/providers/dsh/companion-client.ts";
import type { WatchCommand } from "../src/protocol/watch-command.ts";

const SESSION_ID = "5e551011-0000-4000-8000-000000000001";
const TARGET = { hostId: "windows-host", provider: "dsh" as const, sessionId: SESSION_ID, leaseEpoch: 7 };

function receipt(command: DshCompanionCommand): DshCompanionReceipt {
  return {
    protocolVersion: "2",
    commandId: command.commandId,
    requested: { sessionId: command.sessionId, operation: command.operation },
    actual: { activeSessionId: command.sessionId },
    status: "ok",
    replayed: false,
  };
}

// The dictation the most recent draft in a test belongs to; follow-ups name it, as the Watch does.
let currentVoice = "voice-1";

function followUp(action: "desktop.input.clear" | "desktop.input.submit", provider = "dsh" as const,
  voiceSessionId: string | null = currentVoice): WatchCommand {
  return {
    protocolVersion: "0.1.0-m0",
    commandId: `watch-${action}`,
    createdAt: new Date().toISOString(),
    action,
    target: { ...TARGET, provider },
    ...(voiceSessionId === null ? {} : { voiceSessionId }),
  } as WatchCommand;
}

test("DSH desktop adapter focuses and writes the exact selected session", async () => {
  const calls: DshCompanionCommand[] = [];
  const activations: string[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => {
    calls.push(command);
    return receipt(command);
  } }, { activate: async (target) => {
    activations.push(target);
    return { bundleId: target === "provider:dsh"
      ? "win32-window:123:456:DeepSeek Harness.exe" : target };
  } });

  assert.deepEqual(await adapter.focus({
    ...TARGET,
    ownership: "observed",
    connectivity: "online",
    execution: "idle",
    outcome: "none",
    attention: "none",
    delivery: "draft",
    updatedAt: "2026-09-28T14:00:00.000Z",
  }), { status: "focused", app: "win32-window:123:456:DeepSeek Harness.exe" });
  currentVoice = "voice-1";
  await adapter.submitText(SESSION_ID, "测试 DSH。", { voiceSessionId: "voice-1", target: TARGET });
  await adapter.clear(followUp("desktop.input.clear"));

  assert.deepEqual(calls.map((call) => [call.operation, call.sessionId, call.text]), [
    ["focus", SESSION_ID, undefined],
    ["focus", SESSION_ID, undefined],
    ["draft", SESSION_ID, "测试 DSH。"],
    ["focus", SESSION_ID, undefined],
    ["clear", SESSION_ID, undefined],
  ]);
  assert.deepEqual(activations, [
    "provider:dsh", "win32-window:123:456:DeepSeek Harness.exe",
    "provider:dsh", "win32-window:123:456:DeepSeek Harness.exe",
    "provider:dsh", "win32-window:123:456:DeepSeek Harness.exe",
  ]);
});

function activationRefused(): Error {
  // Shape of ActiveWindowInputError: the hint may name a window, the code does not.
  return Object.assign(new Error("activation_refused: Windows did not keep DeepSeek Harness - secret task in front."),
    { code: "activation_refused" });
}

test("DSH desktop adapter still focuses the exact session when Windows refuses the foreground", async () => {
  const calls: DshCompanionCommand[] = [];
  const diagnostics: string[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => {
    calls.push(command);
    return receipt(command);
  } }, { activate: async () => { throw activationRefused(); } },
  { onTiming: null, onDiagnostic: (line) => diagnostics.push(line) });

  const result = await adapter.focus({
    ...TARGET,
    ownership: "observed", connectivity: "online", execution: "idle",
    outcome: "none", attention: "none", delivery: "draft",
    updatedAt: "2026-09-29T06:00:00.000Z",
  });
  assert.deepEqual(result, { status: "focused" }, "no app is claimed when it was not raised");
  assert.deepEqual(calls.map((call) => call.operation), ["focus"]);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /window activate failed \(code=activation_refused session=5e551011-/u);
  assert.match(diagnostics[0]!, /Companion exact-session route/u);
  assert.doesNotMatch(diagnostics[0]!, /secret task/u, "only the code is logged, not the hint");
});

test("DSH voice delivery, Reset and Send go through the Companion while Windows refuses the foreground", async () => {
  const calls: DshCompanionCommand[] = [];
  const diagnostics: string[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => {
    calls.push(command);
    return receipt(command);
  } }, { activate: async () => { throw activationRefused(); } },
  { onTiming: null, onDiagnostic: (line) => diagnostics.push(line) });

  await adapter.prepareTarget(SESSION_ID);
  assert.equal(await adapter.submitText(SESSION_ID, "语音", { voiceSessionId: "voice-bg", target: TARGET }),
    `dsh-${SESSION_ID}`);
  await adapter.submit(followUp("desktop.input.submit", "dsh", "voice-bg"));
  assert.deepEqual(calls.map((call) => [call.operation, call.sessionId]), [
    ["focus", SESSION_ID],
    ["focus", SESSION_ID], ["draft", SESSION_ID],
    ["focus", SESSION_ID], ["submit", SESSION_ID],
  ]);
  assert.equal(diagnostics.length, 3);
});

test("DSH foreground refusal never bypasses the Companion exact-session confirmation", async () => {
  const adapter = new DshDesktopAdapter({ execute: async (command) => ({
    ...receipt(command),
    actual: { activeSessionId: "e824d8b5-2ac3-4d4a-91ba-2a8b6b62ff66" },
  }) }, { activate: async () => { throw activationRefused(); } },
  { onTiming: null, onDiagnostic: null });

  const result = await adapter.focus({
    ...TARGET,
    ownership: "observed", connectivity: "online", execution: "idle",
    outcome: "none", attention: "none", delivery: "draft",
    updatedAt: "2026-09-29T06:00:00.000Z",
  });
  assert.deepEqual(result, { status: "failed", reason: "DSH Companion target confirmation mismatch" });
  await assert.rejects(adapter.submitText(SESSION_ID, "x", { voiceSessionId: "voice-mm", target: TARGET }),
    /target confirmation mismatch/u);
});

test("DSH foreground lost between navigation and reactivation keeps the confirmed session", async () => {
  let activations = 0;
  const diagnostics: string[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => receipt(command) }, {
    activate: async (target) => {
      activations += 1;
      if (activations === 2) return { bundleId: "win32-window:9:9:Other.exe" };
      return { bundleId: target === "provider:dsh" ? "win32-window:1:2:DeepSeek Harness.exe" : target };
    },
  }, { onTiming: null, onDiagnostic: (line) => diagnostics.push(line) });

  await adapter.prepareTarget(SESSION_ID);
  assert.equal(activations, 2);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /window reactivate failed \(code=focus_changed/u);
});

test("DSH desktop adapter rejects mismatched follow-ups and restores a failed delivery", async () => {
  let failClear = true;
  const calls: DshCompanionCommand[] = [];
  const adapter = new DshDesktopAdapter({ execute: async (command) => {
    calls.push(command);
    if (command.operation === "clear" && failClear) {
      failClear = false;
      throw new Error("renderer changed");
    }
    return receipt(command);
  } });

  currentVoice = "voice-2";
  await adapter.submitText(SESSION_ID, "draft", { voiceSessionId: "voice-2", target: TARGET });
  await assert.rejects(adapter.submit(followUp("desktop.input.submit", "codex" as never)), /does not match/u);
  await assert.rejects(adapter.clear(followUp("desktop.input.clear")), /renderer changed/u);
  await adapter.clear(followUp("desktop.input.clear"));
  assert.deepEqual(calls.map((call) => call.operation), ["focus", "draft", "focus", "clear", "focus", "clear"]);
});

test("DSH Send retry reuses the exact mutation ID after a lost acknowledgement", async () => {
  const applied = new Map<string, DshCompanionReceipt>();
  let actualSubmissions = 0;
  let loseReply = true;
  const adapter = new DshDesktopAdapter({ execute: async command => {
    if (command.operation !== "submit") return receipt(command);
    const prior = applied.get(command.commandId);
    if (prior) return { ...prior, replayed: true };
    actualSubmissions++;
    applied.set(command.commandId, receipt(command));
    if (loseReply) { loseReply = false; throw new Error("reply lost after application accepted Send"); }
    return receipt(command);
  } });
  currentVoice = "voice-retry";
  await adapter.submitText(SESSION_ID, "send once", { voiceSessionId: "voice-retry", target: TARGET });
  await assert.rejects(adapter.submit(followUp("desktop.input.submit")), /reply lost/u);
  await adapter.submit(followUp("desktop.input.submit"));
  assert.equal(actualSubmissions, 1, "an ambiguous Send must not become a second app request");
});

test("DSH delayed Reset cannot erase a newer delivered draft", async () => {
  let text = "";
  let focusCalls = 0;
  let release = () => {};
  let focused = () => {};
  const resetFocusStarted = new Promise<void>(resolve => { focused = resolve; });
  const blockedFocus = new Promise<void>(resolve => { release = resolve; });
  const adapter = new DshDesktopAdapter({ execute: async command => {
    if (command.operation === "focus" && ++focusCalls === 2) { focused(); await blockedFocus; }
    if (command.operation === "draft") text = command.text!;
    if (command.operation === "clear") text = "";
    return receipt(command);
  } });
  currentVoice = "voice-old";
  await adapter.submitText(SESSION_ID, "old", { voiceSessionId: "voice-old", target: TARGET });
  const reset = adapter.clear(followUp("desktop.input.clear"));
  await resetFocusStarted;
  currentVoice = "voice-new";
  const newer = adapter.submitText(SESSION_ID, "new", { voiceSessionId: "voice-new", target: TARGET });
  await new Promise<void>(resolve => setImmediate(resolve));
  release();
  await Promise.all([reset, newer]);
  assert.equal(text, "new", "old Reset must precede, not erase, a newer draft");
});

test("DSH pending retry refuses a different Watch ID, operation, task, host or lease", async () => {
  const calls: DshCompanionCommand[] = [];
  const adapter = new DshDesktopAdapter({ execute: async command => {
    calls.push(command);
    if (command.operation === "submit") throw new Error("reply lost");
    return receipt(command);
  } });
  currentVoice = "voice-1";
  await adapter.submitText(SESSION_ID, "first", { voiceSessionId: "voice-1", target: TARGET });
  const send = followUp("desktop.input.submit");
  await assert.rejects(adapter.submit(send), /reply lost/u);
  const count = calls.length;
  await assert.rejects(adapter.submit({ ...send, commandId: "different-watch-id" }), /original command/u);
  await assert.rejects(adapter.clear(followUp("desktop.input.clear")), /original command/u);
  for (const changed of [ { hostId: "wrong" }, { sessionId: "other" }, { provider: "codex" }, { leaseEpoch: 8 } ]) {
    await assert.rejects(adapter.submit({ ...send, target: { ...TARGET, ...changed } } as never), /does not match/u);
  }
  assert.equal(calls.length, count, "reject changed requests before app focus or input");
});

test("DSH failed newer delivery retires the old Reset/Send binding", async () => {
  let failDraft = false;
  const adapter = new DshDesktopAdapter({ execute: async command => {
    if (command.operation === "draft" && failDraft) throw new Error("new draft acknowledgement lost");
    return receipt(command);
  } });
  currentVoice = "voice-old";
  await adapter.submitText(SESSION_ID, "old", { voiceSessionId: "voice-old", target: TARGET });
  failDraft = true;
  currentVoice = "voice-new";
  await assert.rejects(adapter.submitText(SESSION_ID, "new", { voiceSessionId: "voice-new", target: TARGET }), /acknowledgement lost/u);
  await assert.rejects(adapter.clear(followUp("desktop.input.clear")), /does not match/u);
  await assert.rejects(adapter.submit(followUp("desktop.input.submit")), /does not match/u);
});

test("DSH expired Send retry refuses before any app focus or mutation", async t => {
  const commands: DshCompanionCommand[] = [];
  const adapter = new DshDesktopAdapter({ execute: async command => {
    commands.push(command);
    if (command.operation === "submit") throw new Error("lost reply");
    return receipt(command);
  } });
  currentVoice = "voice-old";
  await adapter.submitText(SESSION_ID, "old", { voiceSessionId: "voice-old", target: TARGET });
  const send = followUp("desktop.input.submit");
  await assert.rejects(adapter.submit(send), /lost reply/u);
  const expiresAt = commands.find(command => command.operation === "submit")!.expiresAt;
  t.mock.method(Date, "now", () => Date.parse(expiresAt) + 1);
  const count = commands.length;
  await assert.rejects(adapter.submit(send), /deadline expired/u);
  assert.equal(commands.length, count);
  await assert.rejects(adapter.clear(followUp("desktop.input.clear")), /does not match/u);
});

test("DSH Send after a focus failure accepts the Watch's next fresh command ID", async () => {
  const commands: DshCompanionCommand[] = [];
  let failFocus = false;
  const adapter = new DshDesktopAdapter({ execute: async command => {
    commands.push(command);
    // A Companion that cannot reach the renderer is what still fails closed;
    // a refused window raise no longer does.
    if (command.operation === "focus" && failFocus) throw new Error("DSH Companion rejected command (409)");
    return receipt(command);
  } }, { activate: async target => {
    return { bundleId: target === "provider:dsh" ? "win32-window:1:2:DeepSeek Harness.exe" : target };
  } });
  currentVoice = "voice-focus";
  await adapter.submitText(SESSION_ID, "draft", { voiceSessionId: "voice-focus", target: TARGET });
  failFocus = true;
  await assert.rejects(adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-10" }), /\(409\)/u);
  failFocus = false;
  await adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-11" });
  assert.equal(commands.filter(command => command.operation === "submit").length, 1);
});

test("DSH Send after a definite Companion 4xx rejection accepts a fresh command ID", async () => {
  const submits: DshCompanionCommand[] = [];
  let reject = true;
  const adapter = new DshDesktopAdapter({ execute: async command => {
    if (command.operation === "submit") {
      submits.push(command);
      if (reject) { reject = false; throw new Error("DSH Companion rejected command (422)"); }
    }
    return receipt(command);
  } });
  currentVoice = "voice-422";
  await adapter.submitText(SESSION_ID, "draft", { voiceSessionId: "voice-422", target: TARGET });
  await assert.rejects(adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-10" }), /\(422\)/u);
  await adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-11" });
  assert.equal(submits.length, 2);
  assert.notEqual(submits[0]!.commandId, submits[1]!.commandId, "a refused mutation is not replayed");
});

test("DSH Send after an ambiguous Companion 5xx still requires the original mutation", async () => {
  const adapter = new DshDesktopAdapter({ execute: async command => {
    if (command.operation === "submit") throw new Error("DSH Companion rejected command (503)");
    return receipt(command);
  } });
  currentVoice = "voice-503";
  await adapter.submitText(SESSION_ID, "draft", { voiceSessionId: "voice-503", target: TARGET });
  await assert.rejects(adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-10" }), /\(503\)/u);
  await assert.rejects(adapter.submit({ ...followUp("desktop.input.submit"), commandId: "command-7-11" }), /original command/u);
});

test("DSH desktop timing stays quiet when fast and reports searchable slow stages without content", async () => {
  const events: unknown[] = [];
  let now = 0;
  const adapter = new DshDesktopAdapter({ execute: async (command) => receipt(command) }, {
    activate: async (target) => ({ bundleId: target === "provider:dsh" ? "private-window-token" : target }),
  }, {
    now: () => { now += 10; return now; },
    slowThresholdMs: 1,
    onTiming: (event) => events.push(event),
  });

  currentVoice = "voice-3";
  await adapter.submitText(SESSION_ID, "private transcript", { voiceSessionId: "voice-3", target: TARGET });
  await adapter.submit(followUp("desktop.input.submit"));
  currentVoice = "voice-4";
  await adapter.submitText(SESSION_ID, "another private transcript", { voiceSessionId: "voice-4", target: TARGET });
  await adapter.clear(followUp("desktop.input.clear"));

  assert.deepEqual(events.map((event) => (event as { stage: string }).stage), [
    "app_activate", "companion_focus", "exact_session_confirm", "draft",
    "app_activate", "companion_focus", "exact_session_confirm", "submit",
    "app_activate", "companion_focus", "exact_session_confirm", "draft",
    "app_activate", "companion_focus", "exact_session_confirm", "reset",
  ]);
  for (const event of events) {
    assert.equal((event as { sessionId: string }).sessionId, SESSION_ID);
    assert.equal(typeof (event as { durationMs: number }).durationMs, "number");
    const serialized = JSON.stringify(event);
    assert.doesNotMatch(serialized, /private transcript|another private transcript|private-window-token/u);
  }

  const quiet: unknown[] = [];
  let fastNow = 0;
  const quietAdapter = new DshDesktopAdapter({ execute: async (command) => receipt(command) }, undefined, {
    now: () => fastNow++, slowThresholdMs: 100, onTiming: (event) => quiet.push(event),
  });
  await quietAdapter.prepareTarget(SESSION_ID);
  assert.deepEqual(quiet, []);
});

test("DSH desktop timing reports failures with stage, duration and session only", async () => {
  const events: unknown[] = [];
  const diagnostics: string[] = [];
  let now = 20;
  const adapter = new DshDesktopAdapter({ execute: async (command) => receipt(command) }, {
    activate: async () => { throw new Error("sensitive window detail"); },
  }, { now: () => now++, onTiming: (event) => events.push(event),
    onDiagnostic: (line) => diagnostics.push(line) });

  const result = await adapter.focus({
    ...TARGET,
    ownership: "observed", connectivity: "online", execution: "idle",
    outcome: "none", attention: "none", delivery: "draft",
    updatedAt: "2026-10-13T00:00:00.000Z",
  });
  // The refused raise is reported, then delivery continues through the Companion.
  assert.equal(result.status, "focused");
  assert.deepEqual(events, [{
    event: "vibecoding.dsh.timing",
    stage: "app_activate",
    durationMs: 1,
    sessionId: SESSION_ID,
    outcome: "failed",
  }]);
  assert.doesNotMatch(JSON.stringify(events), /sensitive window detail/u);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0]!, /code=unknown/u);
  assert.doesNotMatch(diagnostics[0]!, /sensitive window detail/u);
});

test("DSH desktop timing preserves exact-session fail-closed confirmation", async () => {
  const events: unknown[] = [];
  let now = 0;
  const adapter = new DshDesktopAdapter({ execute: async (command) => ({
    ...receipt(command),
    actual: { activeSessionId: "5e551019-0000-4000-8000-000000000009" },
  }) }, undefined, { now: () => now++, onTiming: (event) => events.push(event) });

  await assert.rejects(adapter.prepareTarget(SESSION_ID), /target confirmation mismatch/u);
  assert.deepEqual(events, [{
    event: "vibecoding.dsh.timing",
    stage: "exact_session_confirm",
    durationMs: 1,
    sessionId: SESSION_ID,
    outcome: "failed",
  }]);
});

test("DSH Reset/Send act only on the named dictation and only while the draft is fresh", async () => {
  const calls: DshCompanionCommand[] = [];
  let wall = 1_000_000;
  const adapter = new DshDesktopAdapter({ execute: async (command) => { calls.push(command); return receipt(command); } },
    { activate: async () => ({ bundleId: "win32-window:123:456:DeepSeek Harness.exe" }) },
    { onTiming: null, wallClock: () => wall, deliveryLifetimeMs: 120_000 });

  currentVoice = "voice-1";
  await adapter.submitText(SESSION_ID, "first", { voiceSessionId: "voice-1", target: TARGET });
  // A command naming another dictation, or none, is refused and leaves the draft usable.
  await assert.rejects(adapter.submit(followUp("desktop.input.submit", "dsh", "voice-0")), /does not match/u);
  await assert.rejects(adapter.submit(followUp("desktop.input.submit", "dsh", null)), /does not match/u);
  wall += 119_000;
  await adapter.submit(followUp("desktop.input.submit"));
  assert.deepEqual(calls.filter((call) => call.operation === "submit").length, 1);

  // A withheld Send arriving after the lifetime presses nothing.
  currentVoice = "voice-2";
  await adapter.submitText(SESSION_ID, "second", { voiceSessionId: "voice-2", target: TARGET });
  wall += 120_001;
  await assert.rejects(adapter.submit(followUp("desktop.input.submit", "dsh", "voice-2")), /expired/u);
  await assert.rejects(adapter.submit(followUp("desktop.input.submit", "dsh", "voice-2")), /does not match/u);
  assert.deepEqual(calls.filter((call) => call.operation === "submit").length, 1);
});
