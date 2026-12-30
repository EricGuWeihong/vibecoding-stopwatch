import assert from "node:assert/strict";
import test from "node:test";

import { DesktopDeliveryController } from "../src/input/desktop-delivery-controller.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";

const target = {
  hostId: "windows-host", provider: "claude" as const,
  sessionId: "claude-session", leaseEpoch: 23,
};

function command(action: "desktop.input.clear" | "desktop.input.submit", provider = "claude" as const,
                 voiceSessionId: string | undefined = "voice-1"):
  Extract<WatchCommand, { action: typeof action }> {
  return {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    commandId: `command-${action}-${provider}`,
    createdAt: "2026-09-15T12:00:00.000Z",
    target: { ...target, provider },
    action,
    ...(voiceSessionId ? { voiceSessionId } : {}),
  } as Extract<WatchCommand, { action: typeof action }>;
}

test("desktop follow-ups fail closed when no delivered prompt is bound", async () => {
  let invoked = false;
  const controller = new DesktopDeliveryController({
    async backspace() { invoked = true; },
    async submit() { invoked = true; },
  });

  await assert.rejects(controller.clear(command("desktop.input.clear")), /no matching delivered prompt/i);
  await assert.rejects(controller.submit(command("desktop.input.submit")), /no matching delivered prompt/i);
  assert.equal(invoked, false);
});

test("a Claude delivery cannot be cleared or submitted by a Codex command", async () => {
  let invoked = false;
  const controller = new DesktopDeliveryController({
    async backspace() { invoked = true; },
    async submit() { invoked = true; },
  });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });

  await assert.rejects(controller.clear(command("desktop.input.clear", "codex")), /target does not match/i);
  await assert.rejects(controller.submit(command("desktop.input.submit", "codex")), /target does not match/i);
  assert.equal(invoked, false);
});

test("clear removes only the exact matching delivery and consumes it", async () => {
  const calls: unknown[] = [];
  const controller = new DesktopDeliveryController({
    async backspace(graphemes, bundleId) { calls.push([graphemes, bundleId]); return bundleId; },
    async submit() { throw new Error("unexpected submit"); },
  });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });

  assert.equal(await controller.clear(command("desktop.input.clear")), "Claude.exe");
  await assert.rejects(controller.clear(command("desktop.input.clear")), /no matching delivered prompt/i);
  assert.deepEqual(calls, [[4, "Claude.exe"]]);
});

test("an active-window voice target matches the provider-shaped Watch command", async () => {
  const calls: string[] = [];
  const controller = new DesktopDeliveryController({
    async backspace() { throw new Error("unexpected clear"); },
    async submit(bundleId) { calls.push(bundleId ?? "missing"); return "Claude.exe"; },
  });
  controller.record({
    bundleId: "Claude.exe", graphemes: 2, voiceSessionId: "voice-window",
    target: { hostId: "windows-host", provider: "window", sessionId: "claude", leaseEpoch: 23 },
  });
  const windowCommand = {
    ...command("desktop.input.submit", "claude", "voice-window"),
    target: { hostId: "windows-host", provider: "claude" as const, sessionId: "claude", leaseEpoch: 23 },
  };

  assert.equal(await controller.submit(windowCommand), "Claude.exe");
  assert.deepEqual(calls, ["Claude.exe"]);
});

test("an older failed clear never resurrects its delivery after a newer prompt was consumed", async () => {
  let rejectOld!: (error: Error) => void;
  const oldFailure = new Promise<never>((_resolve, reject) => { rejectOld = reject; });
  const controller = new DesktopDeliveryController({
    async backspace() { return await oldFailure; },
    async submit() { return "Codex.exe"; },
  });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-old", target });
  const oldClear = controller.clear(command("desktop.input.clear", "claude", "voice-old"));
  controller.record({
    bundleId: "Codex.exe", graphemes: 3, voiceSessionId: "voice-new",
    target: { ...target, provider: "codex", sessionId: "codex" },
  });
  const newSubmit = {
    ...command("desktop.input.submit", "codex", "voice-new"),
    target: { ...target, provider: "codex" as const, sessionId: "codex" },
  };
  await controller.submit(newSubmit);
  rejectOld(new Error("old clear failed"));
  await assert.rejects(oldClear, /old clear failed/);

  await assert.rejects(controller.clear(command("desktop.input.clear")),
    /no matching delivered prompt/i);
});

test("a late follow-up for an earlier dictation cannot act on the next draft in the same application", async () => {
  // A Reset or Enter can be withheld on the link, reported to the wearer as
  // failed, and delivered afterwards. By then the same application may hold a
  // newer dictation, and its target is identical in every field.
  const calls: string[] = [];
  const controller = new DesktopDeliveryController({
    async backspace() { calls.push("clear"); },
    async submit() { calls.push("submit"); },
  });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });
  controller.record({ bundleId: "Claude.exe", graphemes: 9, voiceSessionId: "voice-2", target });

  await assert.rejects(controller.submit(command("desktop.input.submit", "claude", "voice-1")),
    /does not name the delivered dictation/i);
  await assert.rejects(controller.clear(command("desktop.input.clear", "claude", "voice-1")),
    /does not name the delivered dictation/i);
  // A command that names no dictation at all is not a wildcard.
  await assert.rejects(controller.submit(command("desktop.input.submit", "claude", undefined)),
    /does not name the delivered dictation/i);
  assert.deepEqual(calls, []);
  // The refusals did not consume the newer draft: its own follow-up still works, once.
  await controller.submit(command("desktop.input.submit", "claude", "voice-2"));
  await assert.rejects(controller.submit(command("desktop.input.submit", "claude", "voice-2")),
    /no matching delivered prompt/i);
  assert.deepEqual(calls, ["submit"]);
});

test("a delivered draft can be acted on from the Watch only while it is recent", async () => {
  let clock = 1_000;
  const calls: string[] = [];
  const controller = new DesktopDeliveryController({
    async backspace() { calls.push("clear"); },
    async submit() { calls.push("submit"); },
  }, { now: () => clock });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });
  clock += 2 * 60_000 + 1;
  await assert.rejects(controller.submit(command("desktop.input.submit")), /expired/i);
  // Expiry disarms it for good, not just for this attempt.
  clock = 1_000;
  await assert.rejects(controller.clear(command("desktop.input.clear")), /no matching delivered prompt/i);

  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });
  clock += 2 * 60_000;
  await controller.clear(command("desktop.input.clear"));
  assert.deepEqual(calls, ["clear"]);
});

test("a failed keystroke keeps the delivery, and keeps its age", async () => {
  let clock = 0;
  let fail = true;
  const controller = new DesktopDeliveryController({
    async backspace() { throw new Error("unexpected clear"); },
    async submit() { if (fail) throw new Error("window lost focus"); return "ok"; },
  }, { now: () => clock, deliveryLifetimeMs: 10_000 });
  controller.record({ bundleId: "Claude.exe", graphemes: 4, voiceSessionId: "voice-1", target });
  clock = 6_000;
  await assert.rejects(controller.submit(command("desktop.input.submit")), /window lost focus/);
  fail = false;
  clock = 11_000;  // retrying did not restart the clock
  await assert.rejects(controller.submit(command("desktop.input.submit")), /expired/i);
});
