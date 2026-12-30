import assert from "node:assert/strict";
import test from "node:test";

import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import type { CodexAccountUsageProjection } from "../src/providers/codex/account-usage.ts";
import type { ApprovalRequest } from "../src/domain/approval.ts";

const quota: CodexAccountUsageProjection = {
  left: { mode: "remaining", label: "WEEK", remainingRatio: 0.42, valueText: "42% LEFT", sampledAt: "2026-08-11T12:00:00.000Z" },
  right: { mode: "token_count", label: "MONTH", valueText: "88M TOKENS", sampledAt: "2026-08-11T12:00:00.000Z" },
};
const claudeQuota = {
  left: { mode: "unavailable" as const, label: "ACCOUNT", valueText: "SIGN IN", sampledAt: null },
  right: { mode: "unavailable" as const, label: "USAGE", valueText: "OFFLINE", sampledAt: null },
};

test("live snapshot source shares a cached refresh across consumers", async () => {
  let calls = 0;
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 4_000,
    now: () => 1_000,
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => {
      calls += 1;
      return { sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [] };
    },
  });
  const [first, second] = await Promise.all([source.load(), source.load()]);
  assert.equal(calls, 1);
  assert.equal(first, second);
  assert.equal(first.providers.codex.leftQuota.valueText, "42% LEFT");
});

test("Codex quota remains available when the independent Claude probe fails", async () => {
  const source = new LiveWatchSnapshotSource({
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => { throw new Error("Claude CLI unavailable"); },
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
  });

  const snapshot = await source.load();
  assert.equal(snapshot.providers.codex.leftQuota.valueText, "42% LEFT");
  assert.equal(snapshot.providers.claude.leftQuota.valueText, "N/A");
});

test("live snapshot source preserves the last verified quota and pet across transient failures", async () => {
  let now = 0;
  let refresh = 0;
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 1,
    now: () => now,
    discoverQuota: async () => {
      if (refresh > 0) throw new Error("transient quota failure");
      return quota;
    },
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => {
      if (refresh > 0) throw new Error("transient pet failure");
      return {
        displayName: "Red Panda",
        spritePath: "/verified/sprite.webp",
        profile: { assetId: "codex.pet.custom.redpanda", interactionPhrases: ["READY!"] },
      };
    },
    discoverSessions: async () => ({
      sampledAt: `2026-08-11T12:00:0${refresh++}.000Z`,
      providers: [],
      sessions: [],
      tasks: [],
    }),
  });

  await source.load();
  now = 2;
  const second = await source.load();
  assert.equal(second.providers.codex.leftQuota.valueText, "42% LEFT");
  assert.equal(second.providers.codex.pet.assetId, "codex.pet.custom.redpanda");
});

test("live snapshot publishes the current approval and invalidates it after a decision", async () => {
  let now = 1;
  let approval: ApprovalRequest | null = {
    requestId: "approval-1",
    provider: "codex" as const,
    hostId: "macbook-air",
    sessionId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    kind: "command_execution" as const,
    title: "Run tests",
    detail: "npm test",
    risk: "standard" as const,
    availableDecisions: ["approve_once", "approve_for_session", "reject"] as const,
    createdAt: "2026-08-11T12:00:00.000Z",
  };
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 60_000,
    now: () => now,
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: `2026-08-11T12:00:0${now}.000Z`, providers: [], sessions: [], tasks: [],
    }),
    getApproval: () => approval,
    allowApproveAll: () => true,
  });
  assert.equal((await source.load()).approval?.allowApproveAll, true);
  approval = null;
  source.invalidate();
  now = 2;
  assert.equal((await source.load()).approval, null);
});

test("live snapshot projects Provider-managed ownership before command routing consumes discovery", async () => {
  const source = new LiveWatchSnapshotSource({
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], tasks: [], sessions: [{
        hostId: "macbook-air", provider: "codex", sessionId: "thread-1", ownership: "observed",
        connectivity: "online", execution: "waiting", outcome: "none", attention: "needs_approval",
        delivery: "accepted", updatedAt: "2026-08-11T12:00:00.000Z",
      }],
    }),
    projectSessions: (sessions) => sessions.map((session) => ({ ...session, ownership: "managed" })),
  });
  await source.load();
  assert.equal(source.lastDiscovery?.sessions[0]?.ownership, "managed");
});

test("live snapshot includes only the supplied recent approval notification history", async () => {
  const source = new LiveWatchSnapshotSource({
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
    getNotifications: () => [{
      id: "notice-1", hostId: "macbook-air", provider: "claude", sessionId: "session-1",
      title: "Claude Bash approval", action: "interrupted",
      occurredAt: "2026-08-11T11:59:00.000Z", timeText: "11:59",
    }],
  });
  assert.deepEqual((await source.load()).notifications.map((notice) => notice.id), ["notice-1"]);
});

test("a new approval bypasses the ordinary snapshot cache on the next Watch poll", async () => {
  let approval: ApprovalRequest | null = null;
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 60_000, now: () => 1,
    discoverQuota: async () => quota, discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
    getApproval: () => approval,
  });
  assert.equal((await source.load()).approval, null);
  approval = {
    requestId: "approval-new", provider: "claude", hostId: "work-pc", sessionId: "session-1",
    turnId: "approval-new", itemId: "Bash", kind: "command_execution", title: "Run tests",
    detail: "npm test", risk: "unknown", availableDecisions: ["approve_once", "reject"],
    createdAt: "2026-08-11T12:00:00.000Z",
  };
  assert.equal((await source.load()).approval?.requestId, "approval-new");
});

// Tapping a task invalidates the cache, so the next poll does a blocking
// refresh. Measured live, the Codex usage endpoint costs ~5s through a proxy
// while session discovery costs ~0.2s - so every tap was followed by a
// multi-second stall for a number that changes by the hour. Claude's quota was
// already throttled to a minute; Codex's was not.
test("live snapshot refetches the Codex quota at most once a minute", async () => {
  let now = 0;
  let quotaCalls = 0;
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 4_000,
    now: () => now,
    discoverQuota: async () => { quotaCalls += 1; return quota; },
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
  });

  await source.load();
  assert.equal(quotaCalls, 1);

  // Three taps in quick succession, each invalidating the cache.
  for (let tap = 0; tap < 3; tap += 1) {
    source.invalidate();
    now += 1_000;
    await source.load();
  }
  assert.equal(quotaCalls, 1, "a tap must not pay for a fresh usage lookup");

  // Past the minute the number is refreshed again.
  source.invalidate();
  now += 60_000;
  await source.load();
  assert.equal(quotaCalls, 2);
});

test("live snapshot keeps serving the last known Codex quota while throttled", async () => {
  let now = 0;
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 4_000,
    now: () => now,
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
  });

  await source.load();
  source.invalidate();
  now += 1_000;
  const second = await source.load();

  assert.equal(second.providers.codex.leftQuota.mode, "remaining");
  assert.equal(second.providers.codex.leftQuota.mode === "remaining"
    ? second.providers.codex.leftQuota.valueText : null, "42% LEFT");
});

test("live snapshot refreshes DSH independently without waiting for full discovery", async () => {
  let now = 0;
  let fullCalls = 0;
  let dshCalls = 0;
  let dshTitle = "DSH old";
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 4_000,
    dshCacheTtlMs: 1_000,
    now: () => now,
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => {
      fullCalls += 1;
      return { sampledAt: `2026-08-11T12:00:0${fullCalls}.000Z`, providers: [], sessions: [], tasks: [] };
    },
    discoverDshSessions: async () => {
      dshCalls += 1;
      return {
        sampledAt: `2026-08-11T12:00:1${dshCalls}.000Z`,
        providers: [{ provider: "dsh", available: true, sessions: [], tasks: [], skippedCount: 0 }],
        sessions: [{
          hostId: "local-host", provider: "dsh", sessionId: "dsh-1", ownership: "observed",
          connectivity: "online", execution: "waiting", outcome: "none", attention: "none",
          delivery: "accepted", updatedAt: "2026-08-11T12:00:10.000Z",
        }],
        tasks: [{
          hostId: "local-host", provider: "dsh", sessionId: "dsh-1", title: dshTitle,
          status: "running", updatedAt: "2026-08-11T12:00:10.000Z",
        }],
      };
    },
  });

  assert.equal((await source.load()).tasks[0]?.title, "DSH old");
  assert.equal(fullCalls, 1);
  assert.equal(dshCalls, 1);

  dshTitle = "DSH new";
  now = 1_001;
  assert.equal((await source.load()).tasks[0]?.title, "DSH new");
  assert.equal(fullCalls, 1, "DSH refresh must not wait for Codex/Claude discovery");
  assert.equal(dshCalls, 2);
});

test("live snapshot preserves the last good DSH catalog and backs off after a transient failure", async () => {
  let now = 0;
  let dshCalls = 0;
  let available = true;
  let title = "DSH confirmed";
  const source = new LiveWatchSnapshotSource({
    cacheTtlMs: 4_000,
    dshCacheTtlMs: 1_000,
    now: () => now,
    discoverQuota: async () => quota,
    discoverClaudeQuota: async () => claudeQuota,
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: "2026-08-11T12:00:00.000Z", providers: [], sessions: [], tasks: [],
    }),
    discoverDshSessions: async () => {
      dshCalls += 1;
      return {
        sampledAt: `2026-08-11T12:00:1${dshCalls}.000Z`,
        providers: [{ provider: "dsh", available, sessions: [], tasks: [], skippedCount: 0,
          ...(available ? {} : { reason: "provider_error" as const }) }],
        sessions: available ? [{
          hostId: "local-host", provider: "dsh" as const, sessionId: "dsh-1", ownership: "observed" as const,
          connectivity: "online" as const, execution: "waiting" as const, outcome: "none" as const,
          attention: "none" as const, delivery: "accepted" as const, updatedAt: "2026-08-11T12:00:10.000Z",
        }] : [],
        tasks: available ? [{ hostId: "local-host", provider: "dsh" as const, sessionId: "dsh-1", title,
          status: "running" as const, updatedAt: "2026-08-11T12:00:10.000Z" }] : [],
      };
    },
  });

  assert.equal((await source.load()).tasks[0]?.title, "DSH confirmed");
  available = false;
  now = 1_001;
  assert.equal((await source.load()).tasks[0]?.title, "DSH confirmed");
  assert.equal(dshCalls, 2);

  now = 1_500;
  assert.equal((await source.load()).tasks[0]?.title, "DSH confirmed");
  assert.equal(dshCalls, 2, "failed DSH discovery must observe retry backoff");

  available = true;
  title = "DSH recovered";
  now = 2_002;
  assert.equal((await source.load()).tasks[0]?.title, "DSH recovered");
  assert.equal(dshCalls, 3);
});
