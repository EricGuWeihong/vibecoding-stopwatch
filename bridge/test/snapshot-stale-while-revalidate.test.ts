import assert from "node:assert/strict";
import test from "node:test";

import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";

function sourceWith(clock: { now: number }, discover: () => Promise<unknown>, approval: () => unknown = () => null) {
  return new LiveWatchSnapshotSource({
    hostId: "example-mac",
    getApproval: approval as never,
    allowApproveAll: () => false,
    projectSessions: (sessions) => sessions,
    getNotifications: () => [],
    now: () => clock.now,
    cacheTtlMs: 4_000,
    discoverSessions: discover as never,
    // Real usage/pet discovery talks to the Codex App Server and costs seconds;
    // this suite is about cache semantics, not that cost.
    discoverQuota: async () => null as never,
    discoverClaudeQuota: async () => null as never,
    discoverPet: async () => null,
  } as never);
}

function discovery(sampledAt: string) {
  return { sampledAt, sessions: [], tasks: [], skipped: 0 };
}

test("a stale snapshot is served immediately while the refresh runs in the background", async () => {
  const clock = { now: 100_000 };
  let calls = 0;
  const slowMs = 300;
  const source = sourceWith(clock, async () => {
    calls += 1;
    if (calls === 1) return discovery("first");
    // A slow desktop discovery previously blocked the Watch request itself,
    // which measured 2.1-3.3s per poll on real hardware.
    await new Promise((resolve) => setTimeout(resolve, slowMs));
    return discovery("second");
  });

  const first = await source.load();
  assert.equal(calls, 1);

  clock.now += 5_000; // past the TTL
  const servedAt = Date.now();
  const stale = await source.load();
  const servedIn = Date.now() - servedAt;
  assert.ok(servedIn < slowMs / 2, `stale read must not wait for the refresh (took ${servedIn}ms)`);
  assert.equal(stale.generatedAt, first.generatedAt, "the cached snapshot is served unchanged");

  await new Promise((resolve) => setTimeout(resolve, slowMs * 3));
  assert.equal(calls, 2, "a background refresh ran");

  const refreshed = await source.load();
  assert.equal(refreshed.generatedAt, "second", "the background refresh replaced the cache");
});

test("the very first load has no cache and must wait", async () => {
  const clock = { now: 100_000 };
  const source = sourceWith(clock, async () => discovery("first"));
  const snapshot = await source.load();
  assert.equal(snapshot.generatedAt, "first");
});

test("a changed approval updates the verified cache without desktop discovery", async () => {
  const clock = { now: 100_000 };
  let calls = 0;
  const approval = { requestId: "", hostId: "example-mac", provider: "codex",
    sessionId: "s1", turnId: "turn-1", title: "t", detail: "d",
    availableDecisions: ["approve_once", "reject"] };
  const source = sourceWith(clock, async () => { calls += 1; return discovery(`gen-${calls}`); },
    () => (approval.requestId ? approval : null));

  const first = await source.load();
  assert.equal(calls, 1);

  // Approvals are the one interaction that must never show stale state.
  approval.requestId = "req-1";
  const snapshot = await source.load();
  assert.equal(snapshot.approval?.requestId, "req-1");
  assert.equal(calls, 1, "approval freshness must not depend on desktop discovery");
  assert.equal(snapshot.generatedAt, first.generatedAt);
  assert.equal(snapshot.tasks, first.tasks);
});
