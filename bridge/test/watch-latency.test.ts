import assert from "node:assert/strict";
import test from "node:test";

import { createBridgeEnvelope, decodeBridgeEnvelope, encodeBridgeEnvelope } from "../src/protocol/bridge-envelope.ts";
import { BRIDGE_PROTOCOL_VERSION, isMutatingWatchCommand, isWatchCommand, type WatchCommand } from "../src/protocol/watch-command.ts";
import { WatchExchangeService, watchExchangeServiceTest } from "../src/service/watch-exchange-service.ts";
import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { DshCompanionClient } from "../src/providers/dsh/companion-client.ts";
import { BleWatchServer } from "../src/transport/ble-watch-server.ts";
import { bleDoorbellFrame } from "../src/transport/ble-contract.ts";
import type { TransportAdapter, TransportFrameHandler, TransportSendOptions } from "../src/transport/transport-adapter.ts";
import type { SessionDiscoverySnapshot } from "../src/session-discovery.ts";
import type { WatchTaskRow } from "../../shared/watch-ui/model.ts";
import { TEST_COMPANION_TOKEN, withCompanionServer, type FakeCompanionRequest } from "./fixtures/dsh-companion-server.ts";

const authKey = new Uint8Array(32).fill(0x44);
const watchId = "watch-00000000-0000-4000-8000-000000000001";
const timestamp = "2026-12-13T12:00:00.000Z";
const SESSION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TOKEN = TEST_COMPANION_TOKEN;

function envelope(sequence: number, payload: unknown, messageType: "hello" | "snapshot.request" | "command",
                  sessionNonce?: string, stamp = timestamp) {
  return encodeBridgeEnvelope(createBridgeEnvelope({
    messageType, requestId: `request-${sequence}`, sessionId: watchId, ...(sessionNonce ? { sessionNonce } : {}),
    sequence, leaseEpoch: 4, timestamp: stamp, payload,
  }, authKey));
}

const watchSessions = new WeakMap<WatchExchangeService, string>();

/**
 * One request from the test Watch. The first one to a service opens a session
 * with `hello` (sequence 1), as the firmware does; the test's own sequence
 * numbers follow it, shifted by one, bound to that session's nonce.
 */
async function send(service: WatchExchangeService, sequence: number, payload: unknown, kind: "ble" | "wifi",
                    messageType: "snapshot.request" | "command" = "snapshot.request",
                    /** Envelope time; must be within the service clock's allowed skew. */
                    stamp = timestamp): Promise<Uint8Array> {
  let nonce = watchSessions.get(service);
  if (nonce === undefined) {
    const ack = decodeBridgeEnvelope(await service.exchange(
      envelope(1, { watchNonce: "AAAAAAAAAAAAAAAAAAAAAA" }, "hello", undefined, stamp), kind), authKey);
    nonce = (ack.payload as { sessionNonce: string }).sessionNonce;
    watchSessions.set(service, nonce);
  }
  return service.exchange(envelope(sequence + 1, payload, messageType, nonce, stamp), kind);
}

// ---------------------------------------------------------------- notice.read command shape

test("notice.read is a mutating Watch command with a fixed kind", () => {
  const command = { protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "c-1", createdAt: timestamp,
    action: "notice.read", kind: "completed",
    target: { hostId: "pc", provider: "dsh", sessionId: SESSION, leaseEpoch: 7 } };
  assert.equal(isWatchCommand(command), true);
  assert.equal(isMutatingWatchCommand(command), true);
  assert.equal(isWatchCommand({ ...command, kind: "error" }), false);
  assert.equal(isWatchCommand({ ...command, kind: undefined }), false);
  assert.equal(isWatchCommand({ ...command, target: { ...command.target, leaseEpoch: 0 } }), false);
});

// ---------------------------------------------------------------- exchange service: doorbell and poll negotiation

function service(options: Partial<ConstructorParameters<typeof WatchExchangeService>[0]> & { version?: { value: number } } = {}) {
  const snapshot = projectWatchDataSnapshot({ generatedAt: timestamp, sessions: [], tasks: [] });
  const version = options.version ?? { value: 1 };
  return {
    snapshot,
    version,
    exchange: new WatchExchangeService({
      resolveAuthKey: () => authKey,
      loadSnapshot: async () => snapshot,
      platform: "win32",
      snapshotVersion: () => version.value,
      now: () => new Date(timestamp),
      ...options,
    }),
  };
}

/** A doorbell Watch whose clock the test drives; answer timers still run in real time. */
function doorbellRig(options: Partial<ConstructorParameters<typeof WatchExchangeService>[0]> = {}) {
  const clock = { ms: Date.parse(timestamp) };
  const rings: number[] = [];
  const outcome: { next: boolean | null } = { next: true };
  const rig = service({
    ringDoorbell: async (stillNeeded) => {
      if (stillNeeded && !stillNeeded()) return null;
      rings.push(rig.version.value);
      return outcome.next;
    },
    doorbellThrottleMs: 0,
    now: () => new Date(clock.ms),
    ...options,
  });
  const revision = watchExchangeServiceTest.snapshotRevision(rig.snapshot);
  let sequence = 0;
  const poll = async (payload: Record<string, unknown> = { capabilities: ["doorbell"] }, kind: "ble" | "wifi" = "ble") =>
    (decodeBridgeEnvelope(await send(rig.exchange, ++sequence, { knownRevision: revision, ...payload }, kind),
      authKey).payload as { nextPollMs?: number }).nextPollMs;
  const change = async () => {
    rig.version.value += 1;
    rig.exchange.notifySnapshotChanged();
    for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const nextSequence = () => ++sequence;
  return { ...rig, clock, rings, outcome, poll, change, nextSequence };
}

test("a doorbell Watch stays on the 2 s poll until a doorbell is seen to wake it", async () => {
  const rig = doorbellRig();
  assert.equal(await rig.poll(), 2_000, "not relaxed before the doorbell is known to work");
  assert.equal(await rig.poll({}), 2_000, "old firmware keeps the 2 s Windows BLE poll");
  assert.equal(await rig.poll({ capabilities: ["doorbell"] }, "wifi"), undefined);
  assert.deepEqual(rig.rings, []);
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  assert.deepEqual(rig.rings, [2]);
  rig.clock.ms += 300;
  assert.equal(await rig.poll(), 5_000, "polled 300 ms into a 2 s wait: the doorbell woke it");
  rig.exchange.close();
});

test("a poll that was due anyway does not prove the doorbell works", async () => {
  const rig = doorbellRig();
  assert.equal(await rig.poll(), 2_000);
  rig.clock.ms += 1_900;
  await rig.change();
  assert.equal(rig.rings.length, 1);
  rig.clock.ms += 100;
  assert.equal(await rig.poll(), 2_000, "the regular 2 s poll followed the doorbell by chance");
  rig.exchange.close();
});

test("an unanswered doorbell counts a failure and is retried once; three failures restore the 2 s poll", async () => {
  const rig = doorbellRig();
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  rig.clock.ms += 200;
  assert.equal(await rig.poll(), 5_000, "loop observed");
  // Acknowledged by GATT but the Watch never polls: a failure after 1.5 s,
  // the single retry, and a second failure 1.5 s later.
  await rig.change();
  await new Promise((resolve) => setTimeout(resolve, 3_300));
  assert.equal(rig.rings.length, 3, "the doorbell and its one retry");
  assert.equal(await rig.poll(), 5_000, "two failures keep the relaxed poll");
  rig.outcome.next = false;
  await rig.change();
  assert.equal(rig.rings.length, 4);
  assert.equal(await rig.poll(), 2_000, "the third (a failed write) falls back to the fast poll");
  rig.outcome.next = true;
  await rig.change();
  rig.clock.ms += 300;
  assert.equal(await rig.poll(), 5_000, "relaxed again once a doorbell is seen to work");
  rig.exchange.close();
});

test("a Watch busy with other exchanges is not blamed for missing a doorbell", async () => {
  const rig = doorbellRig({ handleCommand: async () => ({ status: "accepted" }) });
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  rig.clock.ms += 200;
  assert.equal(await rig.poll(), 5_000);
  rig.outcome.next = true;
  for (let round = 0; round < 2; round += 1) {
    await rig.change();
    rig.clock.ms += 10;
    // Not a valid command: still an exchange from this Watch after the doorbell.
    await send(rig.exchange, rig.nextSequence(), { action: "nope" }, "ble", "command");
    await new Promise((resolve) => setTimeout(resolve, 1_650));
  }
  rig.outcome.next = false;
  await rig.change();
  assert.equal(await rig.poll(), 5_000, "only the failed write counted");
  rig.exchange.close();
});

test("no doorbell while voice holds the link; the held change rings on release", async () => {
  let held = true;
  const rig = doorbellRig({ doorbellHeld: () => held });
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  assert.deepEqual(rig.rings, [], "held");
  held = false;
  rig.exchange.notifySnapshotChanged();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rig.rings, [2], "rung once on release");
  rig.exchange.close();
});

test("a doorbell the Watch no longer needs once the link is free is skipped, not counted", async () => {
  const rig = doorbellRig();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const rings: string[] = [];
  const exchange = new WatchExchangeService({
    resolveAuthKey: () => authKey, loadSnapshot: async () => rig.snapshot, platform: "win32",
    snapshotVersion: () => rig.version.value, now: () => new Date(rig.clock.ms), doorbellThrottleMs: 0,
    ringDoorbell: async (stillNeeded) => { await gate; if (stillNeeded && !stillNeeded()) { rings.push("skipped"); return null; }
      rings.push("rung"); return false; },
  });
  const revision = watchExchangeServiceTest.snapshotRevision(rig.snapshot);
  const poll = async (sequence: number) => (decodeBridgeEnvelope(await send(
    exchange, sequence, { knownRevision: revision, capabilities: ["doorbell"] }, "ble"), authKey).payload as { nextPollMs?: number }).nextPollMs;
  await poll(1);
  rig.version.value += 1;
  exchange.notifySnapshotChanged();
  await poll(2); // The Watch polled the change while the doorbell waited for the link.
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(rings, ["skipped"]);
  exchange.close();
  rig.exchange.close();
});

test("losing the BLE link forgets what the doorbell learnt", async () => {
  const rig = doorbellRig();
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  rig.clock.ms += 200;
  assert.equal(await rig.poll(), 5_000);
  rig.exchange.forgetDoorbellWatches();
  assert.equal(await rig.poll(), 2_000, "a new link starts on the fast poll");
  rig.exchange.close();
});

test("without a doorbell writer the capability is ignored and nothing changes", async () => {
  const { snapshot, exchange } = service();
  const revision = watchExchangeServiceTest.snapshotRevision(snapshot);
  const response = decodeBridgeEnvelope(await send(
    exchange, 1, { knownRevision: revision, capabilities: ["doorbell"] }, "ble"), authKey);
  assert.equal((response.payload as { nextPollMs?: number }).nextPollMs, 2_000);
  exchange.notifySnapshotChanged();
});

test("bridgeCapabilities ride on full snapshots only, outside the revision", async () => {
  const { snapshot, exchange } = service({ bridgeCapabilities: ["notice.read"] });
  const full = decodeBridgeEnvelope(await send(exchange, 1, {}, "ble"), authKey);
  assert.deepEqual(full.payload, { ...snapshot, revision: watchExchangeServiceTest.snapshotRevision(snapshot),
    bridgeCapabilities: ["notice.read"] });
  const revision = watchExchangeServiceTest.snapshotRevision(snapshot);
  const unchanged = decodeBridgeEnvelope(await send(exchange, 2, { knownRevision: revision }, "ble"), authKey);
  assert.equal((unchanged.payload as { status?: string }).status, "unchanged");
  assert.equal("bridgeCapabilities" in (unchanged.payload as object), false);
});

test("the doorbell rings only for a doorbell Watch holding an older snapshot, throttled", async () => {
  const rings: number[] = [];
  const { exchange, version } = service({ ringDoorbell: async () => { rings.push(version.value); return true; },
    doorbellThrottleMs: 200, now: () => new Date() });
  exchange.notifySnapshotChanged();
  assert.deepEqual(rings, [], "no doorbell Watch has polled yet");
  // This service runs on the real clock, so the envelopes are stamped with it.
  await send(exchange, 1, { capabilities: ["doorbell"] }, "ble", "snapshot.request", new Date().toISOString());
  exchange.notifySnapshotChanged();
  assert.deepEqual(rings, [], "it was served the current version");
  version.value = 2;
  exchange.notifySnapshotChanged();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rings, [2]);
  version.value = 3;
  exchange.notifySnapshotChanged();
  assert.deepEqual(rings, [2], "throttled");
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(rings, [2, 3], "the trailing change still rings");
  await send(exchange, 2, { capabilities: ["doorbell"] }, "ble", "snapshot.request", new Date().toISOString());
  exchange.notifySnapshotChanged();
  await new Promise((resolve) => setTimeout(resolve, 260));
  assert.deepEqual(rings, [2, 3], "after polling the Watch holds the current version");
  exchange.close();
});

test("an out-of-range relaxed poll is refused at construction", () => {
  assert.throws(() => new WatchExchangeService({ resolveAuthKey: () => authKey,
    loadSnapshot: async () => projectWatchDataSnapshot({ generatedAt: timestamp, sessions: [], tasks: [] }),
    doorbellPollMs: 1_000 }), /doorbellPollMs/);
});

// ---------------------------------------------------------------- BLE server doorbell

class RecordingTransport implements TransportAdapter {
  readonly kind = "memory" as const;
  readonly maxFrameBytes = 512;
  readonly sent: { frame: Uint8Array; options?: TransportSendOptions }[] = [];
  fail = false;
  async send(frame: Uint8Array, options?: TransportSendOptions): Promise<void> {
    if (this.fail) throw new Error("gatt-ProtocolError");
    this.sent.push({ frame, ...(options ? { options } : {}) });
  }
  onFrame(_handler: TransportFrameHandler): () => void { return () => undefined; }
  async close(): Promise<void> {}
}

test("the BLE server writes the 8-byte doorbell best-effort and reports a failure as false", async () => {
  const transport = new RecordingTransport();
  const server = new BleWatchServer({ transport, authKey, exchangeService: service().exchange });
  assert.equal(await server.ringDoorbell(), false, "not started");
  server.start();
  assert.equal(await server.ringDoorbell(), true);
  assert.deepEqual([...transport.sent[0]!.frame], [...bleDoorbellFrame()]);
  assert.equal(transport.sent[0]!.frame.byteLength, 8);
  assert.deepEqual(transport.sent[0]!.options, { bestEffort: true });
  transport.fail = true;
  assert.equal(await server.ringDoorbell(), false);
  await server.close();
});

test("the BLE server skips a doorbell no longer needed once the link is free", async () => {
  const transport = new RecordingTransport();
  const server = new BleWatchServer({ transport, authKey, exchangeService: service().exchange });
  server.start();
  assert.equal(await server.ringDoorbell(() => false), null);
  assert.equal(transport.sent.length, 0);
  assert.equal(await server.ringDoorbell(() => true), true);
  assert.equal(transport.sent.length, 1);
  await server.close();
});

test("the BLE server makes the exchange service forget doorbell Watches when the link is lost", async () => {
  class LinkTransport extends RecordingTransport {
    lost = new Set<() => void>();
    onLinkLost(handler: () => void): () => void { this.lost.add(handler); return () => this.lost.delete(handler); }
  }
  const transport = new LinkTransport();
  const rig = doorbellRig();
  const server = new BleWatchServer({ transport, authKey, exchangeService: rig.exchange });
  server.start();
  assert.equal(await rig.poll(), 2_000);
  await rig.change();
  rig.clock.ms += 200;
  assert.equal(await rig.poll(), 5_000);
  for (const handler of transport.lost) handler();
  assert.equal(await rig.poll(), 2_000);
  await server.close();
  assert.equal(transport.lost.size, 0, "unsubscribed on close");
  rig.exchange.close();
});

// ---------------------------------------------------------------- snapshot source: background DSH, overrides

function dshDiscovery(tasks: readonly WatchTaskRow[], sampledAt = timestamp): SessionDiscoverySnapshot {
  return {
    sampledAt,
    providers: [{ provider: "dsh", available: true, sessions: [], tasks: [], skippedCount: 0 }],
    sessions: tasks.map((task) => ({
      hostId: "pc", provider: "dsh" as const, sessionId: task.sessionId, ownership: "observed" as const,
      connectivity: "online" as const, execution: task.status === "attention" ? "waiting" as const
        : task.status === "running" ? "running" as const : "idle" as const,
      outcome: "none" as const, attention: task.status === "attention" ? "needs_user" as const : "none" as const,
      delivery: "draft" as const, updatedAt: task.updatedAt,
    })),
    tasks,
  };
}

function dshTask(status: WatchTaskRow["status"], attentionKind?: WatchTaskRow["attentionKind"],
                 updatedAt = "2026-12-13T11:59:00.000Z"): WatchTaskRow {
  return { id: `dsh:${SESSION}`, hostId: "pc", provider: "dsh", sessionId: SESSION, title: "DSH task", status,
    updatedAt, ...(attentionKind ? { attentionKind } : {}) };
}

function source(state: { tasks: WatchTaskRow[] }, extra: Partial<ConstructorParameters<typeof LiveWatchSnapshotSource>[0]> = {}) {
  let dshCalls = 0;
  const changes: number[] = [];
  const snapshotSource = new LiveWatchSnapshotSource({
    hostId: "pc",
    cacheTtlMs: 60_000,
    backgroundIntervalMs: 20,
    discoverQuota: async () => { throw new Error("offline"); },
    discoverClaudeQuota: async () => { throw new Error("offline"); },
    discoverPet: async () => null,
    discoverSessions: async () => ({ sampledAt: timestamp, providers: [], sessions: [], tasks: [] }),
    discoverDshSessions: async () => { dshCalls += 1; return dshDiscovery(state.tasks); },
    onChange: () => changes.push(snapshotSource.version),
    ...extra,
  });
  return { snapshotSource, changes, dshCalls: () => dshCalls };
}

test("after start() DSH is discovered in the background and load() only reads the cache", async () => {
  const state = { tasks: [dshTask("running")] };
  const { snapshotSource, changes, dshCalls } = source(state);
  await snapshotSource.load();
  const callsAfterFirst = dshCalls();
  snapshotSource.start();
  state.tasks = [dshTask("attention", "question")];
  for (let i = 0; i < 50 && snapshotSource.lastDiscovery?.tasks[0]?.status !== "attention"; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(snapshotSource.lastDiscovery?.tasks[0]?.status, "attention", "found without any Watch request");
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(changes.length >= 1, "the change was announced (doorbell)");
  const before = dshCalls();
  const loaded = await snapshotSource.load();
  assert.equal(loaded.tasks[0]?.attentionKind, "question");
  assert.ok(dshCalls() - before <= 1, "load() does not await its own DSH discovery");
  assert.ok(callsAfterFirst >= 1);
  snapshotSource.close();
});

test("version moves only when the served snapshot changes, not with generatedAt", async () => {
  const state = { tasks: [dshTask("running")] };
  let sampled = 0;
  const { snapshotSource } = source(state, {
    discoverDshSessions: async () => dshDiscovery(state.tasks, `2026-12-13T12:00:0${(sampled++) % 10}.000Z`),
  });
  await snapshotSource.load();
  const first = snapshotSource.version;
  snapshotSource.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(snapshotSource.version, first, "re-sampled but unchanged");
  state.tasks = [dshTask("done")];
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.ok(snapshotSource.version > first);
  snapshotSource.close();
});

test("an accepted answer takes the row out of attention at once and keeps the rest of the cache", async () => {
  const state = { tasks: [dshTask("attention", "question")] };
  let fullCalls = 0;
  const { snapshotSource } = source(state, {
    commandSuppressMs: 5_000,
    discoverSessions: async () => { fullCalls += 1; return { sampledAt: timestamp, providers: [], sessions: [], tasks: [] }; },
  });
  assert.equal((await snapshotSource.load()).tasks[0]?.status, "attention");
  const command = { action: "question.answer", target: { provider: "dsh", sessionId: SESSION } };
  snapshotSource.noteCommandAccepted(command);
  const after = await snapshotSource.load();
  assert.equal(after.tasks[0]?.status, "running");
  assert.equal(after.tasks[0]?.attentionKind, undefined);
  assert.equal(after.providers.dsh.attentionCount, 0);
  assert.equal(fullCalls, 1, "no full rediscovery was forced");
  // The desktop catches up (row no longer waiting): the suppression ends, so a
  // later question in the same session shows at once.
  state.tasks = [dshTask("running")];
  await new Promise((resolve) => setTimeout(resolve, 20));
  snapshotSource.noteCommandAccepted({ action: "desktop.session.focus", target: { provider: "dsh", sessionId: SESSION } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  state.tasks = [dshTask("attention", "question")];
  snapshotSource.noteCommandAccepted({ action: "desktop.session.focus", target: { provider: "dsh", sessionId: SESSION } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await snapshotSource.load()).tasks[0]?.status, "attention");
});

function codexDiscovery(status: WatchTaskRow["status"], attentionKind?: WatchTaskRow["attentionKind"],
                        available = true): SessionDiscoverySnapshot {
  const task: WatchTaskRow = { id: "codex:thread-1", hostId: "pc", provider: "codex", sessionId: "thread-1",
    title: "Codex task", status, updatedAt: "2026-12-13T11:58:00.000Z", ...(attentionKind ? { attentionKind } : {}) };
  return {
    sampledAt: timestamp,
    providers: [{ provider: "codex", available, sessions: [], tasks: [], skippedCount: 0 }],
    sessions: available ? [{ hostId: "pc", provider: "codex" as const, sessionId: "thread-1", ownership: "observed" as const,
      connectivity: "online" as const, execution: status === "attention" ? "waiting" as const : "idle" as const,
      outcome: "none" as const, attention: status === "attention" ? "needs_user" as const : "none" as const,
      delivery: "draft" as const, updatedAt: task.updatedAt }] : [],
    tasks: available ? [task] : [],
  };
}

const codexRow = (snapshot: { tasks: readonly WatchTaskRow[] }) => snapshot.tasks.find((task) => task.provider === "codex");

test("a Codex answer starts full discovery and stays hidden past 5 s until Codex was sampled after it", async () => {
  let now = 0;
  let fullCalls = 0;
  let failFull = false;
  const { snapshotSource } = source({ tasks: [] }, {
    now: () => now, commandSuppressMs: 5_000,
    discoverSessions: async () => {
      fullCalls += 1;
      if (failFull) throw new Error("Codex App Server down");
      return codexDiscovery("attention", "approval");
    },
  });
  assert.equal(codexRow(await snapshotSource.load())?.attentionKind, "approval");
  now = 100;
  failFull = true;
  snapshotSource.noteCommandAccepted({ action: "approval.respond", target: { provider: "codex", sessionId: "thread-1" } });
  assert.equal(codexRow(await snapshotSource.load())?.status, "running");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(fullCalls, 2, "full discovery started behind the command");
  now = 6_000;
  assert.equal(codexRow(await snapshotSource.load())?.status, "running",
    "5 s passed but the only Codex sample predates the answer: no bounce back to attention");
  now = 100 + 5_000 + 25_000;
  assert.equal(codexRow(await snapshotSource.load())?.attentionKind, "approval",
    "a provider that is never rediscovered does not hide a wait forever");
});

test("a Codex suppression ends after its minimum once Codex was sampled after the command", async () => {
  let now = 0;
  const { snapshotSource } = source({ tasks: [] }, {
    now: () => now, commandSuppressMs: 5_000,
    discoverSessions: async () => codexDiscovery("attention", "approval"),
  });
  await snapshotSource.load();
  now = 100;
  snapshotSource.noteCommandAccepted({ action: "approval.respond", target: { provider: "codex", sessionId: "thread-1" } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(codexRow(await snapshotSource.load())?.status, "running", "sampled, but within the minimum");
  now = 5_200;
  assert.equal(codexRow(await snapshotSource.load())?.attentionKind, "approval",
    "a post-command sample still waiting is a real wait");
});

test("only urgent changes advance urgentVersion and announce a change", async () => {
  const state = { tasks: [dshTask("running")] };
  let now = 0;
  const { snapshotSource, changes } = source(state, { now: () => now });
  await snapshotSource.load();
  await new Promise((resolve) => setImmediate(resolve));
  const announced = changes.length;
  const version = snapshotSource.version;
  const urgent = snapshotSource.urgentVersion;
  state.tasks = [{ ...dshTask("running", undefined, "2026-12-13T11:59:30.000Z"), title: "Renamed" }];
  now += 2_000;
  await snapshotSource.load();
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(snapshotSource.version > version, "the served snapshot changed");
  assert.equal(snapshotSource.urgentVersion, urgent, "a title and timestamp are not urgent");
  assert.equal(changes.length, announced, "no doorbell for it");
  state.tasks = [dshTask("attention", "completed")];
  now += 2_000;
  await snapshotSource.load();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(snapshotSource.urgentVersion, urgent + 1, "a finished run is urgent");
  assert.equal(changes.length, announced + 1);
});

test("a read mark survives a discovery in which its provider was unavailable", async () => {
  let codex = codexDiscovery("attention", "completed");
  const { snapshotSource } = source({ tasks: [] }, { discoverSessions: async () => codex });
  await snapshotSource.load();
  assert.equal(snapshotSource.markNoticeRead("codex", "thread-1"), true);
  assert.equal(codexRow(await snapshotSource.load())?.status, "done");
  codex = codexDiscovery("attention", "completed", false);
  snapshotSource.invalidate();
  assert.equal(codexRow(await snapshotSource.load()), undefined);
  codex = codexDiscovery("attention", "completed");
  snapshotSource.invalidate();
  assert.equal(codexRow(await snapshotSource.load())?.status, "done", "still read: Codex was down, not the session gone");
  codex = { ...codexDiscovery("running"), tasks: [], sessions: [] };
  snapshotSource.invalidate();
  await snapshotSource.load();
  codex = codexDiscovery("attention", "completed");
  snapshotSource.invalidate();
  assert.equal(codexRow(await snapshotSource.load())?.attentionKind, "completed",
    "Codex was available and no longer listed it: the mark was forgotten");
});

test("invalidate() rediscovers behind the caller", async () => {
  let fullCalls = 0;
  const { snapshotSource } = source({ tasks: [] }, {
    discoverSessions: async () => { fullCalls += 1; return { sampledAt: timestamp, providers: [], sessions: [], tasks: [] }; },
  });
  await snapshotSource.load();
  assert.equal(fullCalls, 1);
  snapshotSource.invalidate();
  for (let i = 0; i < 20 && fullCalls < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fullCalls, 2, "without any Watch poll");
  await snapshotSource.load();
  assert.equal(fullCalls, 2, "the next poll is served by it");
});

test("a DSH refresh interrupted by invalidate() never serves an empty snapshot", async () => {
  let now = 0;
  let release!: () => void;
  let gated = false;
  let available = true;
  const { snapshotSource } = source({ tasks: [dshTask("running")] }, {
    now: () => now, dshCacheTtlMs: 1_000,
    discoverDshSessions: async () => {
      if (gated) await new Promise<void>((resolve) => { release = resolve; });
      return available ? dshDiscovery([dshTask("running")])
        : { sampledAt: timestamp, providers: [{ provider: "dsh", available: false, sessions: [], tasks: [], skippedCount: 0 }],
            sessions: [], tasks: [] };
    },
  });
  await snapshotSource.load();
  for (const dshAvailable of [false, true]) {
    gated = true;
    available = dshAvailable;
    now += 2_000; // DSH due, full discovery not.
    const pending = snapshotSource.load();
    await new Promise((resolve) => setImmediate(resolve));
    snapshotSource.invalidate();
    gated = false;
    release();
    const served = await pending;
    assert.ok(served && Array.isArray(served.tasks), `served a snapshot (DSH available=${dshAvailable})`);
  }
});

test("a read finished run stays done until the session runs or finishes again", async () => {
  const state = { tasks: [dshTask("attention", "completed")] };
  const { snapshotSource } = source(state);
  assert.equal((await snapshotSource.load()).tasks[0]?.attentionKind, "completed");
  assert.equal(snapshotSource.markNoticeRead("dsh", "unknown-session"), false);
  assert.equal(snapshotSource.markNoticeRead("dsh", SESSION), true);
  let loaded = await snapshotSource.load();
  assert.equal(loaded.tasks[0]?.status, "done");
  assert.equal(loaded.tasks[0]?.attentionKind, undefined);
  assert.equal(loaded.providers.dsh.attentionCount, 0);
  // Companion has not caught up: still reported unread, still shown done.
  snapshotSource.noteCommandAccepted({ action: "notice.read", target: { provider: "dsh", sessionId: SESSION } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await snapshotSource.load()).tasks[0]?.status, "done");
  // It finished again (new updatedAt): the new completion is unread.
  state.tasks = [dshTask("attention", "completed", "2026-12-13T12:05:00.000Z")];
  snapshotSource.noteCommandAccepted({ action: "notice.read", target: { provider: "dsh", sessionId: SESSION } });
  await new Promise((resolve) => setTimeout(resolve, 20));
  loaded = await snapshotSource.load();
  assert.equal(loaded.tasks[0]?.attentionKind, "completed");
});

// ---------------------------------------------------------------- router and companion client

test("the router routes notice.read under the controller lease and answers unsupported without a reader", async () => {
  const seen: string[] = [];
  const router = (withReader: boolean) => new RuntimeCommandRouter({
    localHostId: "pc", controllerWatchSessionId: "watch-1", controllerLeaseEpoch: 7, getSessions: () => [],
    ...(withReader ? { noticeReader: { markRead: async (command) => { seen.push(command.target.sessionId); return { status: "accepted" as const }; } } } : {}),
  });
  const command = { protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "c-1", createdAt: timestamp,
    action: "notice.read", kind: "completed",
    target: { hostId: "pc", provider: "dsh", sessionId: SESSION, leaseEpoch: 7 } } as WatchCommand;
  const context = { watchSessionId: "watch-1", transportLeaseEpoch: 1 };
  assert.deepEqual(await router(true).handle({ ...command, target: { ...command.target, leaseEpoch: 3 } }, context),
    { status: "rejected", reason: "stale_lease" });
  assert.deepEqual(await router(true).handle(command, context), { status: "accepted" });
  assert.deepEqual(seen, [SESSION]);
  assert.deepEqual(await router(false).handle(command, context), { status: "rejected", reason: "unsupported" });
});

// Authenticated mock Companion; `unrouted` paths get the unsigned 404 of an older one.
async function withCompanion(handle: (request: FakeCompanionRequest, body: string) => { status: number; body?: unknown },
                             run: (client: DshCompanionClient) => Promise<void>, unrouted?: readonly string[]): Promise<void> {
  await withCompanionServer({ ...(unrouted ? { unrouted } : {}), handle: (request) => {
    const result = handle(request, request.body.toString("utf8"));
    return { status: result.status, body: result.body === undefined ? "" : result.body };
  } }, async (port) => run(new DshCompanionClient({ port, token: TOKEN })));
}

test("mark-read: ok, and a Companion without the route or without Desktop support is unsupported", async () => {
  await withCompanion((request, body) => {
    assert.equal(request.url, "/v1/sessions/read");
    assert.equal(request.method, "POST");
    assert.match(request.headers.authorization ?? "", /^VibeCoding-HMAC-SHA256 challenge=/u);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    assert.deepEqual(parsed, { protocolVersion: "2", commandId: "c-1", sessionId: SESSION });
    return { status: 200, body: { protocolVersion: "2", status: "ok", sessionId: SESSION, commandId: "c-1", cleared: true } };
  }, async (client) => assert.equal(await client.markRead(SESSION, "c-1"), "ok"));
  await withCompanion(() => { throw new Error("an older Companion has no mark-read route"); },
    async (client) => assert.equal(await client.markRead(SESSION, "c-1"), "unsupported"), ["/v1/sessions/read"]);
  await withCompanion(() => ({ status: 501, body: { protocolVersion: "2", sessionId: SESSION, status: "unsupported" } }),
    async (client) => assert.equal(await client.markRead(SESSION, "c-1"), "unsupported"));
  await withCompanion(() => ({ status: 503, body: { protocolVersion: "2", sessionId: SESSION, status: "unavailable" } }),
    async (client) => assert.rejects(client.markRead(SESSION, "c-1"), /mark-read failed \(503\)/));
  await withCompanion(() => ({ status: 200, body: { protocolVersion: "2", status: "ok", sessionId: SESSION, commandId: "other" } }),
    async (client) => assert.rejects(client.markRead(SESSION, "c-1"), /mark-read failed/));
  await assert.rejects(new DshCompanionClient({ port: 1234, token: TOKEN }).markRead("nope", "c-1"), /session ID/);
});
