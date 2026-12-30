import assert from "node:assert/strict";
import test from "node:test";

import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";

function sourceWith(clock: { now: number }, onDiscover: () => void) {
  return new LiveWatchSnapshotSource({
    hostId: "example-mac",
    getApproval: () => null,
    allowApproveAll: () => false,
    projectSessions: (sessions) => sessions,
    getNotifications: () => [],
    now: () => clock.now,
    cacheTtlMs: 4_000,
    discoverSessions: async () => {
      onDiscover();
      return { sampledAt: `gen-${clock.now}`, sessions: [], tasks: [], skipped: 0 };
    },
    discoverQuota: async () => null as never,
    discoverClaudeQuota: async () => null as never,
    discoverPet: async () => null,
  } as never);
}

test("refresh is suspended while a voice upload is in flight", async () => {
  const clock = { now: 100_000 };
  let discoveries = 0;
  const source = sourceWith(clock, () => { discoveries += 1; });

  await source.load();
  assert.equal(discoveries, 1);

  // Desktop discovery costs seconds of mostly-synchronous work, which stalls
  // the event loop and delays every voice chunk sharing this process.
  source.suspendRefresh();
  clock.now += 60_000;
  await source.load();
  await source.load();
  assert.equal(discoveries, 1, "no refresh may run while suspended");

  source.resumeRefresh();
  await source.load();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(discoveries, 2, "refresh resumes once the upload is done");
});

test("a suspended source still serves the cached snapshot", async () => {
  const clock = { now: 100_000 };
  const source = sourceWith(clock, () => {});
  const first = await source.load();

  source.suspendRefresh();
  clock.now += 60_000;
  const stale = await source.load();

  assert.equal(stale.generatedAt, first.generatedAt);
});

test("suspension is reference counted so overlapping sessions cannot resume early", async () => {
  const clock = { now: 100_000 };
  let discoveries = 0;
  const source = sourceWith(clock, () => { discoveries += 1; });
  await source.load();

  source.suspendRefresh();
  source.suspendRefresh();
  source.resumeRefresh();
  clock.now += 60_000;
  await source.load();
  assert.equal(discoveries, 1, "still suspended by the second holder");

  source.resumeRefresh();
  await source.load();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(discoveries, 2);
});
