import assert from "node:assert/strict";
import test from "node:test";

import {
  createBridgeEnvelope,
  decodeBridgeEnvelope,
  encodeBridgeEnvelope,
} from "../src/protocol/bridge-envelope.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { WatchExchangeService, watchExchangeServiceTest } from "../src/service/watch-exchange-service.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";
import { sessionRequiredFor, TestWatchClient } from "./support/watch-client.ts";

const authKey = new Uint8Array(32).fill(0x33);
const sessionId = "watch-00000000-0000-4000-8000-000000000001";
const timestamp = "2026-08-11T12:00:00.000Z";
const snapshot = projectWatchDataSnapshot({ generatedAt: timestamp, sessions: [], tasks: [] });
const now = () => new Date(timestamp);

function watchFor(service: WatchExchangeService, options: {
  leaseEpoch?: number; transportKind?: "wifi" | "ble"; timestamp?: string | (() => string);
} = {}) {
  return new TestWatchClient(service, { authKey, sessionId, timestamp, ...options });
}

test("paired Watch can negotiate and request a signed live snapshot", async () => {
  const contexts: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: (candidate) => candidate === sessionId ? authKey : null,
    loadSnapshot: async (context) => {
      contexts.push(`${context.watchSessionId}:${context.transportLeaseEpoch}`);
      return snapshot;
    },
    now,
  });
  const watch = watchFor(service);
  const hello = await watch.hello({ device: "StopWatch" });
  assert.equal(hello.messageType, "hello.ack");
  assert.equal(hello.sessionNonce, undefined);
  const ack = hello.payload as { capabilities: string[]; sessionNonce: string; bridgeTime: number };
  assert.ok(ack.capabilities.includes("session-nonce"));
  assert.match(ack.sessionNonce, /^[A-Za-z0-9_-]{22}$/u);
  assert.equal(ack.bridgeTime, Date.parse(timestamp) / 1000);
  const response = await watch.send("snapshot.request", {});
  assert.equal(response.messageType, "snapshot");
  assert.equal(response.sessionNonce, ack.sessionNonce);
  assert.deepEqual(response.payload, {
    ...snapshot,
    revision: watchExchangeServiceTest.snapshotRevision(snapshot),
  });
  assert.equal(response.leaseEpoch, 4);
  assert.deepEqual(contexts, [`${sessionId}:4`]);
});

test("matching semantic snapshot revision returns a compact authenticated unchanged response", async () => {
  const revision = watchExchangeServiceTest.snapshotRevision(snapshot);
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    platform: "win32",
    now,
  });
  const response = await watchFor(service, { transportKind: "ble" })
    .send("snapshot.request", { knownRevision: revision });
  assert.equal(response.messageType, "snapshot");
  assert.deepEqual(response.payload, {
    status: "unchanged",
    revision,
    controllerLeaseEpoch: snapshot.controllerLeaseEpoch,
    nextPollMs: 2_000,
  });
});

test("snapshot revision ignores generatedAt but includes controller lease and visible data", () => {
  const revision = watchExchangeServiceTest.snapshotRevision(snapshot);
  assert.equal(watchExchangeServiceTest.snapshotRevision({
    ...snapshot,
    generatedAt: "2026-08-11T12:01:00.000Z",
  }), revision);
  assert.notEqual(watchExchangeServiceTest.snapshotRevision({
    ...snapshot,
    controllerLeaseEpoch: snapshot.controllerLeaseEpoch + 1,
  }), revision);
  assert.notEqual(watchExchangeServiceTest.snapshotRevision({
    ...snapshot,
    activeWindow: { app: "Codex", bundleId: "codex", hostId: "windows-host" },
  }), revision);
});

test("exchange context identifies the transport that carried the request", async () => {
  const transports: Array<"wifi" | "ble" | undefined> = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async (context) => {
      transports.push(context.transportKind);
      return snapshot;
    },
    now,
  });

  await watchFor(service, { transportKind: "ble" }).send("snapshot.request", {});
  assert.deepEqual(transports, ["ble"]);
});

test("exchange fails closed for unknown devices, tampering, and replay", async () => {
  const service = new WatchExchangeService({
    resolveAuthKey: (candidate) => candidate === sessionId ? authKey : null,
    loadSnapshot: async () => snapshot,
    now,
  });
  const watch = watchFor(service);
  await watch.hello();
  const bytes = watch.envelope("snapshot.request", {});
  await service.exchange(bytes);
  await assert.rejects(() => service.exchange(bytes), /replay/);

  const unknown = encodeBridgeEnvelope(createBridgeEnvelope({
    messageType: "hello",
    requestId: "unknown",
    sessionId: "unknown-watch",
    sequence: 1,
    leaseEpoch: 0,
    timestamp,
    payload: {},
  }, authKey));
  await assert.rejects(() => service.exchange(unknown), /not paired/);
});

function recordingService(extra: Partial<ConstructorParameters<typeof WatchExchangeService>[0]> = {}) {
  const rejected: string[] = [];
  let snapshots = 0;
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => { snapshots += 1; return snapshot; },
    onExchangeRejected: (event) => rejected.push(event.reason),
    now,
    ...extra,
  });
  return { service, rejected, snapshots: () => snapshots };
}

test("an envelope captured before a Bridge restart opens nothing after it", async () => {
  // Replay protection used to live only in the memory of the process that had
  // seen the envelope. A restarted Bridge had seen nothing, so it accepted a
  // captured envelope as if it were new.
  const before = recordingService();
  const watch = watchFor(before.service);
  await watch.hello();
  const captured = watch.envelope("snapshot.request", {});
  assert.equal((await watch.exchange(captured)).messageType, "snapshot");

  const restarted = recordingService();
  const replayed = decodeBridgeEnvelope(await restarted.service.exchange(captured), authKey);
  assert.equal(replayed.messageType, "error");
  // The refusal names the refused request by its tag, so it fits no other one.
  assert.deepEqual(replayed.payload, sessionRequiredFor(captured));
  assert.equal(replayed.sessionNonce, undefined);
  assert.equal(restarted.snapshots(), 0);

  // The honest Watch is told the same thing, opens a new session and carries on.
  watch.attach(restarted.service);
  assert.equal((await watch.exchange(watch.envelope("snapshot.request", {}))).messageType, "error");
  await watch.hello();
  assert.equal((await watch.send("snapshot.request", {})).messageType, "snapshot");
  // Shown again to the same process, the capture is a replay and gets nothing
  // signed at all - not even a refusal.
  await assert.rejects(() => restarted.service.exchange(captured), /replay/);
  assert.equal(restarted.snapshots(), 1);
  assert.deepEqual(restarted.rejected, ["session_required", "session_required", "replay_rejected"]);
});

test("a request this process already executed cannot obtain a signed 'not executed'", async () => {
  // session_required tells the Watch "this was not executed, send it again".
  // The session check used to run before the replay check, so replaying an
  // executed command after its session had been replaced earned exactly that
  // statement, signed, for a command that had in fact run.
  const executed: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async (command) => { executed.push(command.commandId); return { status: "accepted" }; },
    now,
  });
  const watch = watchFor(service);
  await watch.hello();
  const command = watch.envelope("command", inputSubmit);
  assert.deepEqual((await watch.exchange(command)).payload, { status: "accepted" });
  await watch.hello();  // the session the command was signed for is gone

  await assert.rejects(() => service.exchange(command), /replay/);
  assert.deepEqual(executed, [inputSubmit.commandId]);
});

test("a replayed hello gives its replayer a session it cannot use", async () => {
  const before = recordingService();
  const watch = watchFor(before.service);
  const capturedHello = watch.envelope("hello", { watchNonce: "AAAAAAAAAAAAAAAAAAAAAA" });
  await before.service.exchange(capturedHello);

  const restarted = recordingService();
  const ack = decodeBridgeEnvelope(await restarted.service.exchange(capturedHello), authKey);
  assert.equal(ack.messageType, "hello.ack");
  // Knowing the nonce is not enough: binding an envelope to it needs the MAC key.
  const forged = JSON.parse(Buffer.from(watch.envelope("snapshot.request", {}, { sessionNonce: null })).toString());
  forged.sessionNonce = (ack.payload as { sessionNonce: string }).sessionNonce;
  await assert.rejects(() => restarted.service.exchange(Buffer.from(JSON.stringify(forged))), /authentication/);
  // And the same hello is not accepted twice by one process.
  await assert.rejects(() => restarted.service.exchange(capturedHello), /replay/);
  assert.equal(restarted.snapshots(), 0);
});

test("requests outside a session, or bound to another lease, never reach a handler", async () => {
  const { service, snapshots, rejected } = recordingService();
  const watch = watchFor(service);
  const unboundRequest = watch.envelope("snapshot.request", {});
  const unbound = await watch.exchange(unboundRequest);
  assert.deepEqual(unbound.payload, sessionRequiredFor(unboundRequest));
  await watch.hello();

  // Same pairing, same nonce, but a later transport lease: the session is not
  // portable across a Watch reboot or a Wi-Fi/BLE switch.
  const rebooted = watchFor(service, { leaseEpoch: 5 });
  rebooted.sessionNonce = watch.sessionNonce;
  const rebootedRequest = rebooted.envelope("snapshot.request", {});
  assert.deepEqual((await rebooted.exchange(rebootedRequest)).payload, sessionRequiredFor(rebootedRequest));
  assert.equal(snapshots(), 0);
  assert.deepEqual(rejected, ["session_required", "session_required"]);
  await assert.rejects(() => service.exchange(watch.envelope("hello", {})), /malformed/);
});

test("a timestamp outside the freshness window ends the session instead of being served", async () => {
  // The reviewer's probe: an envelope stamped 2001 was accepted as long as the
  // timestamp parsed.
  const { service, snapshots, rejected } = recordingService();
  const watch = watchFor(service);
  await watch.hello();
  const staleRequest = watch.envelope("snapshot.request", {}, { timestamp: "2001-01-01T00:00:00.000Z" });
  assert.deepEqual((await watch.exchange(staleRequest)).payload, sessionRequiredFor(staleRequest));
  const ahead = new Date(Date.parse(timestamp) + 5 * 60_000 + 1_000).toISOString();
  await watch.hello();
  const aheadRequest = watch.envelope("snapshot.request", {}, { timestamp: ahead });
  assert.deepEqual((await watch.exchange(aheadRequest)).payload, sessionRequiredFor(aheadRequest));
  assert.equal(snapshots(), 0);
  assert.deepEqual(rejected, ["stale_timestamp", "stale_timestamp"]);

  // hello itself carries the Watch's own, possibly unset, clock and is exempt:
  // its freshness comes from the nonce exchange.
  await service.exchange(watch.envelope("hello", { watchNonce: "BBBBBBBBBBBBBBBBBBBBBB" },
    { timestamp: "1970-01-01T00:00:10.000Z" }));
  const inside = new Date(Date.parse(timestamp) - 4 * 60_000).toISOString();
  await watch.hello();
  assert.equal((await watch.exchange(watch.envelope("snapshot.request", {}, { timestamp: inside }))).messageType,
    "snapshot");
});

test("commands are validated before they reach a Provider adapter", async () => {
  let invoked = false;
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async () => {
      invoked = true;
      return { status: "accepted" };
    },
    now,
  });
  const response = await watchFor(service).send("command", { action: "guess" });
  assert.equal(invoked, false);
  assert.deepEqual(response.payload, { status: "rejected", reason: "invalid_command" });
});

const inputSubmit: Extract<WatchCommand, { action: "desktop.input.submit" }> = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "desktop-submit-1",
  createdAt: timestamp,
  target: { hostId: "windows-host", provider: "claude", sessionId: "claude", leaseEpoch: 7 },
  action: "desktop.input.submit",
};

test("an exact mutating command retry returns one result without executing twice", async () => {
  let invoked = 0;
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async () => { invoked += 1; await blocked; return { status: "accepted" }; },
    now,
  });
  const watch = watchFor(service);
  await watch.hello();

  const first = watch.send("command", inputSubmit);
  const retry = watch.send("command", inputSubmit);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(invoked, 1);
  release();
  const responses = await Promise.all([first, retry]);
  assert.deepEqual(responses.map((envelope) => envelope.payload),
    [{ status: "accepted" }, { status: "accepted" }]);
});

test("reusing a command id with a different target is rejected without mutation", async () => {
  let invoked = 0;
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async () => { invoked += 1; return { status: "accepted" }; },
    now,
  });
  const watch = watchFor(service);
  await watch.send("command", inputSubmit);
  const conflicting = {
    ...inputSubmit,
    target: { ...inputSubmit.target, provider: "codex" as const, sessionId: "codex" },
  };
  const response = await watch.send("command", conflicting);

  assert.equal(invoked, 1);
  assert.deepEqual(response.payload, { status: "rejected", reason: "invalid_command" });
});

test("mutation dedupe fails closed at capacity instead of evicting executable history", async () => {
  let invoked = 0;
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    maxRememberedMutations: 2,
    handleCommand: async () => { invoked += 1; return { status: "accepted" }; },
    now,
  });
  const watch = watchFor(service);
  const second = { ...inputSubmit, commandId: "desktop-submit-2" };
  const overflow = { ...inputSubmit, commandId: "desktop-submit-3" };
  await watch.send("command", inputSubmit);
  await watch.send("command", second);
  const overflowResponse = await watch.send("command", overflow);
  const retryResponse = await watch.send("command", inputSubmit);

  assert.equal(invoked, 2);
  assert.deepEqual(overflowResponse.payload, { status: "rejected", reason: "invalid_command" });
  assert.deepEqual(retryResponse.payload, { status: "accepted" });
});

test("a full mutation ledger recovers once its entries can no longer be replayed", async () => {
  // It used to stay full: from the 4,097th mutation on, every approval and
  // every dictation follow-up was refused until the Bridge was restarted.
  let clock = Date.parse(timestamp);
  const executed: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    maxRememberedMutations: 2,
    handleCommand: async (command) => { executed.push(command.commandId); return { status: "accepted" }; },
    now: () => new Date(clock),
  });
  const watch = watchFor(service, { timestamp: () => new Date(clock).toISOString() });
  const command = (commandId: string) => ({ ...inputSubmit, commandId, createdAt: new Date(clock).toISOString() });
  const first = command("mutation-1");
  await watch.send("command", first);
  await watch.send("command", command("mutation-2"));
  assert.deepEqual((await watch.send("command", command("mutation-3"))).payload,
    { status: "rejected", reason: "invalid_command" });

  // Still inside the window in which `first` could be retried: nothing is forgotten.
  clock += 6 * 60_000;
  assert.deepEqual((await watch.send("command", command("mutation-4"))).payload,
    { status: "rejected", reason: "invalid_command" });

  clock += 6 * 60_000;
  assert.deepEqual((await watch.send("command", command("mutation-5"))).payload, { status: "accepted" });
  // Forgetting `first` did not make it executable again: it is too old to pass.
  assert.deepEqual((await watch.send("command", first)).payload, { status: "rejected", reason: "invalid_command" });
  assert.deepEqual(executed, ["mutation-1", "mutation-2", "mutation-5"]);
});

test("desktop focus is bound to the session and to a fresh command like any mutation", async () => {
  const focused: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async (command) => { focused.push(command.action); return { status: "accepted" }; },
    now,
  });
  const focus: WatchCommand = {
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "focus-1", createdAt: timestamp,
    target: { hostId: "windows-host", provider: "codex", sessionId: "thread-1", leaseEpoch: 7 },
    action: "desktop.session.focus", source: "task", sourceId: "task-1",
  };
  const watch = watchFor(service);
  // No session: the command router that skips the lease check for focus is never reached.
  const outside = watch.envelope("command", focus);
  assert.deepEqual((await watch.exchange(outside)).payload, sessionRequiredFor(outside));
  await watch.hello();
  const captured = watch.envelope("command", focus);
  assert.deepEqual((await watch.exchange(captured)).payload, { status: "accepted" });
  await assert.rejects(() => service.exchange(captured), /replay/);
  // An old focus command re-wrapped in a new envelope is refused on its own age.
  assert.deepEqual((await watch.send("command", { ...focus, createdAt: "2026-08-11T11:00:00.000Z" })).payload,
    { status: "rejected", reason: "invalid_command" });
  assert.deepEqual(focused, ["desktop.session.focus"]);
});

test("Voice diagnostics expose only bounded failure stages and categories", () => {
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("stale controller lease"), "stale_lease");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("Voice target session is not writable"), "target_unavailable");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("voice sink start failed"), "sink_start");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("voice sink write failed"), "sink_write");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("voice sink finish failed"), "sink_finish");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("voice session timeout"), "session_timeout");
  assert.equal(watchExchangeServiceTest.voiceFailureCategory("secret transcript text"), "invalid_voice");
});

test("an acting request withheld past thirty seconds is refused, then retried with a new stamp", async () => {
  // The independent review's experiment: a relay holds one command back, the
  // Watch reports the action failed, and the relay delivers the command later.
  // Session, sequence and tag are all in order; only its age is not. Under the
  // general five-minute window it was executed at T+290s.
  let clock = Date.parse(timestamp);
  const executed: string[] = [];
  const voice: string[] = [];
  const rejected: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async (command) => { executed.push(command.commandId); return { status: "accepted" }; },
    handleVoice: async (type) => { voice.push(type); return { status: "recording", nextSequence: 0,
      acceptedBytes: 0, creditBytes: 8_192 } as never; },
    onExchangeRejected: (event) => rejected.push(event.reason),
    now: () => new Date(clock),
  });
  const stamp = () => new Date(clock).toISOString();
  const watch = watchFor(service, { timestamp: stamp });
  const approve = (commandId: string): WatchCommand => ({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId, createdAt: stamp(),
    target: { hostId: "windows-host", provider: "claude", sessionId: "session-1", leaseEpoch: 7 },
    action: "approval.respond", requestId: "approval-1", decision: "approve_once",
  });
  await watch.hello();

  // To the Bridge a withheld request is simply one whose stamp is old when it
  // arrives. Each is followed by what the firmware does next: a new hello.
  const heldAt = stamp();
  const heldApprove = approve("held-approve");
  const heldFocus = { ...approve("held-focus"), action: "desktop.session.focus", source: "task", sourceId: "task-1" };
  clock += 31_000;
  const withheld = [
    () => watch.envelope("command", heldApprove, { timestamp: heldAt }),
    () => watch.envelope("voice.submit", { type: "voice.submit", voiceSessionId: "voice-1" }, { timestamp: heldAt }),
    () => watch.envelope("command", heldFocus, { timestamp: heldAt }),
  ];
  for (const build of withheld) {
    const late = build();
    assert.deepEqual((await watch.exchange(late)).payload, sessionRequiredFor(late));
    await watch.hello();
  }
  const heldStatus = watch.envelope("voice.status", { type: "voice.status", voiceSessionId: "voice-1" },
    { timestamp: heldAt });
  assert.deepEqual(executed, []);
  assert.deepEqual(voice, []);
  assert.deepEqual(rejected, ["stale_timestamp", "stale_timestamp", "stale_timestamp"]);
  // Reads and voice transfer keep the general window: nothing acts on them.
  assert.equal((await watch.exchange(heldStatus)).messageType, "voice.ack");
  assert.equal((await watch.send("snapshot.request", {})).messageType, "snapshot");

  // The honest retry carries a new stamp and a new command id, and runs once.
  assert.deepEqual((await watch.send("command", approve("retried-approve"))).payload, { status: "accepted" });
  // Just inside the window still works, in either direction of clock error.
  const early = watch.envelope("command", approve("inside-window"));
  clock += 29_000;
  assert.deepEqual((await watch.exchange(early)).payload, { status: "accepted" });
  assert.deepEqual(executed, ["retried-approve", "inside-window"]);

  // A fresh envelope cannot smuggle an old command either.
  const rewrapped = { ...approve("rewrapped"), createdAt: new Date(clock - 31_000).toISOString() };
  assert.deepEqual((await watch.send("command", rewrapped)).payload, { status: "rejected", reason: "invalid_command" });
  assert.equal(executed.length, 2);
});

test("the acting window is configurable but never wider than the general one", async () => {
  let clock = Date.parse(timestamp);
  const executed: string[] = [];
  const service = new WatchExchangeService({
    resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot,
    handleCommand: async (command) => { executed.push(command.commandId); return { status: "accepted" }; },
    maxClockSkewMs: 60_000, maxMutationSkewMs: 10 * 60_000,
    now: () => new Date(clock),
  });
  const watch = watchFor(service, { timestamp: () => new Date(clock).toISOString() });
  await watch.hello();
  const command = watch.envelope("command", { ...inputSubmit, createdAt: new Date(clock).toISOString() });
  clock += 61_000;
  assert.deepEqual((await watch.exchange(command)).payload, sessionRequiredFor(command));
  assert.deepEqual(executed, []);
  assert.throws(() => new WatchExchangeService({ resolveAuthKey: () => authKey,
    loadSnapshot: async () => snapshot, maxMutationSkewMs: 10 }), /maxMutationSkewMs/);
});
