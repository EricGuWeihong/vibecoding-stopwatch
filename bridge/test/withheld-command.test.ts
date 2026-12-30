import assert from "node:assert/strict";
import test from "node:test";

import type { ApprovalRequest } from "../src/domain/approval.ts";
import { DesktopDeliveryController } from "../src/input/desktop-delivery-controller.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { TestWatchClient } from "./support/watch-client.ts";

// A relay on the link can hold one request back until after the Watch has
// reported it failed, and deliver it later. These tests run the whole Bridge
// path - envelope checks, mutation ledger, command router, delivery controller -
// for "the withheld request, and then what the wearer did next".

const authKey = new Uint8Array(32).fill(0x61);
const watchSessionId = "watch-00000000-0000-4000-8000-000000000002";
const hostId = "work-pc";
const start = Date.parse("2026-09-15T12:00:00.000Z");

function bridge() {
  let clock = start;
  let pending: ApprovalRequest | null = {
    requestId: "approval-1", provider: "claude", supportsApprovalAll: true, hostId,
    sessionId: "session-1", turnId: "turn-1", itemId: "item-1", kind: "command_execution",
    title: "Run tests", detail: "npm test", risk: "standard",
    availableDecisions: ["approve_once", "reject"], createdAt: new Date(start).toISOString(),
  } as ApprovalRequest;
  const decisions: string[] = [];
  const keys: string[] = [];
  const delivery = new DesktopDeliveryController({
    async backspace() { keys.push("clear"); },
    async submit() { keys.push("enter"); },
  }, { now: () => clock });
  const router = new RuntimeCommandRouter({
    localHostId: hostId, controllerWatchSessionId: watchSessionId, controllerLeaseEpoch: 17,
    getSessions: () => [], getPendingApproval: () => pending,
    desktopInput: { clear: (command) => delivery.clear(command), submit: (command) => delivery.submit(command) },
    providerAdapters: [{
      provider: "claude", supportsApprovalAll: true,
      async respondApproval(command) { decisions.push(command.decision); },
      async interruptTurn() {},
    }],
    onApprovalResolved: () => { pending = null; },
  });
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => projectWatchDataSnapshot({ generatedAt: new Date(clock).toISOString(),
      sessions: [], tasks: [] }),
    handleCommand: (command, context) => router.handle(command, context),
    now: () => new Date(clock),
  });
  const watch = new TestWatchClient(service, { authKey, sessionId: watchSessionId,
    timestamp: () => new Date(clock).toISOString() });
  const target = { hostId, provider: "claude" as const, sessionId: "session-1", leaseEpoch: 17 };
  const respond = (commandId: string, decision: "approve_once" | "reject"): WatchCommand => ({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId, createdAt: new Date(clock).toISOString(), target,
    action: "approval.respond", requestId: "approval-1", decision,
  });
  const enter = (commandId: string, voiceSessionId: string): WatchCommand => ({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId, createdAt: new Date(clock).toISOString(), target,
    action: "desktop.input.submit", voiceSessionId,
  });
  const deliver = (voiceSessionId: string) => delivery.record({
    bundleId: "Claude.exe", graphemes: 12, voiceSessionId, target,
  });
  return { service, watch, respond, enter, deliver, decisions, keys, advance: (ms: number) => { clock += ms; } };
}

test("a withheld approval and the wearer's second tap decide the approval once", async () => {
  const app = bridge();
  await app.watch.hello();
  const withheld = app.watch.envelope("command", app.respond("command-4-2", "approve_once"));
  // The Watch waited out its timeout, showed a failure, and the wearer tapped again.
  app.advance(12_000);
  const secondTap = app.watch.envelope("command", app.respond("command-4-3", "approve_once"));

  // The relay delivers the withheld one first, then lets the second through.
  assert.deepEqual((await app.watch.exchange(withheld)).payload, { status: "accepted" });
  assert.deepEqual((await app.watch.exchange(secondTap)).payload, { status: "rejected", reason: "invalid_command" });
  assert.deepEqual(app.decisions, ["approve_once"]);
});

test("once the newer request has arrived, the withheld one is refused by its sequence", async () => {
  const app = bridge();
  await app.watch.hello();
  const withheld = app.watch.envelope("command", app.respond("command-4-2", "approve_once"));
  app.advance(12_000);
  // The wearer changed their mind after the failure and rejected instead.
  assert.deepEqual((await app.watch.send("command", app.respond("command-4-3", "reject"))).payload,
    { status: "accepted" });
  await assert.rejects(() => app.service.exchange(withheld), /replay/);
  assert.deepEqual(app.decisions, ["reject"]);
});

test("an approval withheld for longer than thirty seconds never decides anything", async () => {
  const app = bridge();
  await app.watch.hello();
  const withheld = app.watch.envelope("command", app.respond("command-4-2", "approve_once"));
  app.advance(31_000);
  assert.equal((await app.watch.exchange(withheld)).messageType, "error");
  assert.deepEqual(app.decisions, []);
  // The approval is still pending for a decision the wearer makes now.
  await app.watch.hello();
  assert.deepEqual((await app.watch.send("command", app.respond("command-4-4", "reject"))).payload,
    { status: "accepted" });
  assert.deepEqual(app.decisions, ["reject"]);
});

test("a withheld Enter cannot submit the next dictation in the same application", async () => {
  const app = bridge();
  await app.watch.hello();
  app.deliver("voice-1");
  const withheld = app.watch.envelope("command", app.enter("command-4-2", "voice-1"));
  // The wearer gives up on that draft and dictates again; the new text is now
  // sitting in the same field, unsent, with exactly the same target.
  app.advance(20_000);
  app.deliver("voice-2");

  assert.deepEqual((await app.watch.exchange(withheld)).payload,
    { status: "rejected", reason: "provider_unavailable" });
  assert.deepEqual(app.keys, []);
  // The wearer's own Enter for the draft they are looking at still works, once.
  assert.deepEqual((await app.watch.send("command", app.enter("command-4-3", "voice-2"))).payload,
    { status: "accepted" });
  assert.deepEqual((await app.watch.send("command", app.enter("command-4-4", "voice-2"))).payload,
    { status: "rejected", reason: "provider_unavailable" });
  assert.deepEqual(app.keys, ["enter"]);
});

test("a withheld Enter that does arrive in time presses the key once, never twice", async () => {
  const app = bridge();
  await app.watch.hello();
  app.deliver("voice-1");
  const withheld = app.watch.envelope("command", app.enter("command-4-2", "voice-1"));
  app.advance(15_000);
  assert.deepEqual((await app.watch.exchange(withheld)).payload, { status: "accepted" });
  // The same envelope again, and a re-send of the same command in a new one.
  await assert.rejects(() => app.service.exchange(withheld), /replay/);
  assert.deepEqual((await app.watch.send("command", app.enter("command-4-2", "voice-1"))).payload,
    { status: "rejected", reason: "invalid_command" });
  assert.deepEqual((await app.watch.send("command", app.enter("command-4-5", "voice-1"))).payload,
    { status: "rejected", reason: "provider_unavailable" });
  assert.deepEqual(app.keys, ["enter"]);
});

test("a withheld voice.start that names a target gets the acting window; an untargeted one does not", async () => {
  let clock = start;
  const started: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => projectWatchDataSnapshot({ generatedAt: new Date(clock).toISOString(),
      sessions: [], tasks: [] }),
    handleVoice: async (_type, payload) => {
      started.push((payload as { voiceSessionId: string }).voiceSessionId);
      return { status: "recording" };
    },
    now: () => new Date(clock),
  });
  const watch = new TestWatchClient(service, { authKey, sessionId: watchSessionId,
    timestamp: () => new Date(clock).toISOString() });
  await watch.hello();
  const target = { hostId, provider: "claude" as const, sessionId: "session-1", leaseEpoch: 17 };
  const targeted = watch.envelope("voice.start", { type: "voice.start", voiceSessionId: "voice-t", target,
    format: "pcm_s16le", sampleRate: 16000, channels: 1 });
  clock += 31_000;
  const late = await watch.exchange(targeted);
  assert.equal((late.payload as { code?: string }).code, "session_required");
  assert.deepEqual(started, []);
  // The same delay is within the general window for a start that moves nothing.
  await watch.hello();
  const plainLate = watch.envelope("voice.start", { type: "voice.start", voiceSessionId: "voice-p2",
    format: "pcm_s16le", sampleRate: 16000, channels: 1 });
  clock += 31_000;
  await watch.exchange(plainLate);
  assert.deepEqual(started, ["voice-p2"]);
});
