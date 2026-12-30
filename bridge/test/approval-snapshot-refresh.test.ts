import assert from "node:assert/strict";
import test from "node:test";

import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import type { ApprovalRequest } from "../src/domain/approval.ts";
import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import type { SessionDiscoverySnapshot } from "../src/session-discovery.ts";
import { parseWatchDataSnapshot, type WatchDataSnapshot } from "../../shared/watch-ui/snapshot.ts";

const sampledAt = "2026-11-03T08:00:00.000Z";
const quota = {
  left: { mode: "remaining" as const, label: "WEEK", remainingRatio: 0.42,
    valueText: "42% LEFT", sampledAt },
  right: { mode: "unavailable" as const, label: "MONTH", valueText: "N/A", sampledAt: null },
};

function request(requestId: string, overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    requestId, provider: "codex", hostId: "windows-desktop", sessionId: "thread-1",
    turnId: `turn-${requestId}`, itemId: `item-${requestId}`, kind: "command_execution",
    title: `Run ${requestId}`, detail: `command ${requestId}`, risk: "standard",
    availableDecisions: ["approve_once", "approve_for_session", "reject"],
    createdAt: sampledAt, ...overrides,
  };
}

function fixture(t: { after: (fn: () => void) => void }) {
  const broker = new ApprovalBroker();
  t.after(() => {
    for (const approval of broker.list()) broker.resolve(approval.requestId, "reject");
  });
  const clock = { now: Date.parse(sampledAt) };
  const calls = { sessions: 0, dsh: 0, quota: 0, claudeQuota: 0, pet: 0,
    projectSessions: 0, notifications: 0, activeWindow: 0 };
  const state = { allowApproveAll: true, approvalReads: 0 };
  const discovery: SessionDiscoverySnapshot = {
    sampledAt, providers: [],
    sessions: [{ hostId: "windows-desktop", provider: "codex", sessionId: "thread-1",
      ownership: "observed", connectivity: "online", execution: "running", outcome: "none",
      attention: "none", delivery: "accepted", updatedAt: sampledAt }],
    tasks: [{ id: "task-1", hostId: "windows-desktop", provider: "codex", sessionId: "thread-1",
      title: "Verified task", status: "running", updatedAt: sampledAt }],
  };
  const source = new LiveWatchSnapshotSource({
    hostId: "windows-desktop", cacheTtlMs: 4_000, dshCacheTtlMs: 1_000,
    now: () => clock.now,
    getApproval: () => { state.approvalReads += 1; return broker.current; },
    allowApproveAll: () => state.allowApproveAll,
    discoverSessions: async () => { calls.sessions += 1; return discovery; },
    discoverDshSessions: async () => {
      calls.dsh += 1;
      return { sampledAt, providers: [{ provider: "dsh", available: true,
        sessions: [], tasks: [], skippedCount: 0 }], sessions: [], tasks: [] };
    },
    discoverQuota: async () => { calls.quota += 1; return quota; },
    discoverClaudeQuota: async () => { calls.claudeQuota += 1; return quota; },
    discoverPet: async () => {
      calls.pet += 1;
      return { displayName: "Verified pet", spritePath: "/verified/pet.webp",
        profile: { assetId: "codex.pet.verified", interactionPhrases: ["READY!"] } };
    },
    projectSessions: (sessions) => { calls.projectSessions += 1; return sessions; },
    getNotifications: () => {
      calls.notifications += 1;
      return [{ id: "notice-1", hostId: "windows-desktop", provider: "codex", sessionId: "thread-1",
        title: "Previous approval", action: "approved", occurredAt: sampledAt, timeText: "08:00" }];
    },
    getActiveWindow: () => {
      calls.activeWindow += 1;
      return { app: "Codex", bundleId: "codex-desktop", hostId: "windows-desktop" };
    },
    inputTargets: ["codex", "window"],
  });
  return { broker, clock, calls, source, state };
}

function assertOnlyApprovalChanged(actual: WatchDataSnapshot, cached: WatchDataSnapshot): void {
  const { approval: _actualApproval, ...actualRest } = actual;
  const { approval: _cachedApproval, ...cachedRest } = cached;
  assert.deepEqual(actualRest, cachedRest, "an approval overlay must not rewrite verified snapshot data");
  assert.equal(actual.tasks, cached.tasks, "task array identity must stay unchanged");
  assert.equal(actual.providers, cached.providers, "quotas, pets and provider summaries must stay unchanged");
  assert.equal(actual.notifications, cached.notifications);
  assert.equal(actual.activeWindow, cached.activeWindow);
  assert.equal(actual.inputTargets, cached.inputTargets);
}

test("a new broker request is visible during voice suspension without any discovery", async (t) => {
  const { broker, clock, calls, source } = fixture(t);
  const first = await source.load();
  const verifiedDiscovery = source.lastDiscovery;
  const beforePause = { ...calls };
  source.suspendRefresh();
  clock.now += 120_000; // Both snapshot and quota TTLs have expired.
  void broker.request(request("new-during-voice"));

  const current = await source.load();
  assert.equal(current.approval?.requestId, "new-during-voice");
  assert.equal(current.approval?.turnId, "turn-new-during-voice");
  assert.equal(current.approval?.allowApproveAll, true);
  assertOnlyApprovalChanged(current, first);
  assert.equal(source.lastDiscovery, verifiedDiscovery);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, beforePause, "no heavy, DSH or projection callbacks may run during the pause");
});

test("a resolved broker request disappears during voice suspension", async (t) => {
  const { broker, clock, calls, source } = fixture(t);
  const decision = broker.request(request("resolved-during-voice"));
  const first = await source.load();
  const beforePause = { ...calls };
  source.suspendRefresh();
  clock.now += 120_000;
  assert.equal(broker.resolve("resolved-during-voice", "approve_once"), true);
  assert.equal(await decision, "approve_once");

  const resolved = await source.load();
  assert.equal(resolved.approval, null, "the resolved request must no longer be actionable");
  assertOnlyApprovalChanged(resolved, first);
  assert.equal(await source.load(), resolved, "an unchanged idle poll keeps the cached fastpath");
  assert.deepEqual(calls, beforePause);
});

test("voice polls follow new request, resolution and the next request without stale identity", async (t) => {
  const { broker, clock, calls, source } = fixture(t);
  const first = await source.load();
  const beforePause = { ...calls };
  source.suspendRefresh();
  clock.now += 120_000;
  const firstDecision = broker.request(request("first"));
  assert.equal((await source.load()).approval?.requestId, "first");
  broker.resolve("first", "approve_once");
  await firstDecision;
  assert.equal((await source.load()).approval, null);

  const next = request("next", { provider: "claude", hostId: "next-host", sessionId: "next-session",
    turnId: "next-turn", availableDecisions: ["approve_once", "reject"] });
  void broker.request(next);
  const snapshot = await source.load();
  assert.deepEqual(snapshot.approval, { requestId: next.requestId, provider: next.provider,
    hostId: next.hostId, sessionId: next.sessionId, turnId: next.turnId,
    title: next.title, detail: next.detail, allowApproveAll: false });
  assertOnlyApprovalChanged(snapshot, first);
  assert.deepEqual(calls, beforePause);
});

test("a queued successor replaces the resolved head on the very next voice poll", async (t) => {
  const { broker, clock, calls, source } = fixture(t);
  const headDecision = broker.request(request("head"));
  void broker.request(request("queued", { sessionId: "queued-session", turnId: "queued-turn" }));
  const first = await source.load();
  const beforePause = { ...calls };
  source.suspendRefresh();
  clock.now += 120_000;
  broker.resolve("head", "approve_once");
  await headDecision;

  const current = await source.load();
  assert.equal(current.approval?.requestId, "queued");
  assert.equal(current.approval?.sessionId, "queued-session");
  assert.equal(current.approval?.turnId, "queued-turn");
  assert.equal(broker.resolve("head", "approve_once"), false);
  assertOnlyApprovalChanged(current, first);
  assert.deepEqual(calls, beforePause);
});

test("a reused request ID cannot retain the resolved request's routing identity", async (t) => {
  const { broker, source } = fixture(t);
  const oldDecision = broker.request(request("reused"));
  const first = await source.load();
  source.suspendRefresh();
  broker.resolve("reused", "approve_once");
  await oldDecision;
  void broker.request(request("reused", { provider: "claude", hostId: "replacement-host",
    sessionId: "replacement-session", turnId: "replacement-turn", title: "Replacement request" }));

  const current = await source.load();
  assert.equal(current.approval?.provider, "claude");
  assert.equal(current.approval?.hostId, "replacement-host");
  assert.equal(current.approval?.sessionId, "replacement-session");
  assert.equal(current.approval?.turnId, "replacement-turn");
  assert.equal(current.approval?.title, "Replacement request");
  assertOnlyApprovalChanged(current, first);
});

test("cached approval overlays retain wire text bounds and current approve-all policy", async (t) => {
  const { broker, source, state } = fixture(t);
  const first = await source.load();
  source.suspendRefresh();
  void broker.request(request("bounded", { title: "测".repeat(80) + "\r\nTitle",
    detail: "详".repeat(160) + "\nDetail" }));

  const current = await source.load();
  assert.ok(current.approval);
  assert.equal(current.approval.title, "测".repeat(53));
  // A detail is shown whole or not at all: this one fits once its line break is folded.
  assert.equal(current.approval.detail, "详".repeat(160) + " Detail");
  assert.equal(current.approval.allowApproveAll, true);
  assert.equal(parseWatchDataSnapshot(current), current);
  assertOnlyApprovalChanged(current, first);
  state.allowApproveAll = false;
  const revoked = await source.load();
  assert.equal(revoked.approval?.allowApproveAll, false);
  assertOnlyApprovalChanged(revoked, first);
  assert.equal(await source.load(), revoked, "unchanged approval polls retain cache identity");
});

test("approval-only cache changes do not reset discovery TTL when voice resumes", async (t) => {
  const { broker, clock, calls, source } = fixture(t);
  await source.load();
  source.suspendRefresh();
  clock.now += 120_000;
  void broker.request(request("resume"));
  const paused = await source.load();
  source.resumeRefresh();
  assert.equal((await source.load()).approval?.requestId, "resume");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls.sessions, 2, "overdue discovery resumes in the background");
  assert.equal(calls.quota, 2);
  assert.equal(calls.claudeQuota, 2);
  assert.equal((await source.load()).approval?.requestId, paused.approval?.requestId);
});

test("idle cached reads keep snapshot identity and invoke no discovery callbacks", async (t) => {
  const { source, calls, state } = fixture(t);
  const first = await source.load();
  const before = { ...calls };
  const reads = state.approvalReads;
  assert.equal(await source.load(), first);
  assert.deepEqual(calls, before);
  assert.equal(state.approvalReads, reads + 1, "one broker read supplies the entire cached poll");
});

test("a suspended cold source still verifies its first snapshot rather than inventing cached tasks", async (t) => {
  const { broker, calls, source } = fixture(t);
  void broker.request(request("cold"));
  assert.equal(source.lastDiscovery, null);
  source.suspendRefresh();

  const first = await source.load();
  assert.equal(calls.sessions, 1, "without a verified cache, the existing bootstrap still discovers");
  assert.equal(first.tasks[0]?.title, "Verified task");
  assert.equal(first.approval?.requestId, "cold");
  const before = { ...calls };
  assert.equal(await source.load(), first);
  assert.deepEqual(calls, before, "once verified, suspended polling performs no further discovery");
});
