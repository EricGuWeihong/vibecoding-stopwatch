import assert from "node:assert/strict";
import test from "node:test";

import type { SessionState } from "../src/domain/session.ts";
import { projectWatchUi } from "../src/ui/watch-ui-projector.ts";
import type { QuotaArc } from "../../shared/watch-ui/model.ts";
import { DEFAULT_WATCH_PET_PROFILES } from "../src/config/watch-profile.ts";

const quota: QuotaArc = {
  mode: "unavailable",
  label: "WEEK",
  valueText: "N/A",
  sampledAt: null,
};

const sessions: readonly SessionState[] = [
  {
    hostId: "mac",
    provider: "codex",
    sessionId: "codex-1",
    ownership: "managed",
    connectivity: "online",
    execution: "running",
    outcome: "none",
    attention: "needs_approval",
    delivery: "accepted",
    updatedAt: "2026-08-10T23:24:00+08:00",
  },
  {
    hostId: "windows",
    provider: "claude",
    sessionId: "claude-1",
    ownership: "managed",
    connectivity: "online",
    execution: "waiting",
    outcome: "none",
    attention: "none",
    delivery: "accepted",
    updatedAt: "2026-08-10T23:24:00+08:00",
  },
];

const petProfiles = DEFAULT_WATCH_PET_PROFILES;

const projectedAt = "2026-08-10T23:24:00+08:00";

test("Bridge projector derives provider counts and clamps battery", () => {
  const state = projectWatchUi({
    currentProvider: "codex",
    sessions,
    tasks: [],
    petProfiles,
    projectedAt,
    quotas: {
      codex: { left: quota, right: quota },
      claude: { left: quota, right: quota },
    },
    timeText: "23:24",
    batteryPercent: 104.7,
    batteryCharging: true,
  });

  assert.equal(state.providers.codex.attentionCount, 1);
  assert.equal(state.providers.codex.activeCount, 1);
  assert.equal(state.providers.claude.activeCount, 1);
  assert.equal(state.batteryPercent, 100);
  assert.equal(state.batteryCharging, true);
});

test("Approval All is exposed only when request and runtime capability both allow it", () => {
  const base = {
    currentProvider: "codex" as const,
    sessions,
    tasks: [],
    petProfiles,
    projectedAt,
    quotas: {
      codex: { left: quota, right: quota },
      claude: { left: quota, right: quota },
    },
    timeText: "23:24",
    batteryPercent: 86,
    batteryCharging: false,
    approval: {
      requestId: "req-1",
      provider: "codex" as const,
      hostId: "mac",
      sessionId: "codex-1",
      turnId: "turn-1",
      itemId: "item-1",
      kind: "command_execution" as const,
      title: "Run tests?",
      detail: "npm test",
      risk: "standard" as const,
      availableDecisions: ["approve_once", "approve_for_session", "reject"] as const,
      createdAt: "2026-08-10T23:24:00+08:00",
    },
  };

  assert.equal(projectWatchUi({ ...base, allowApproveAll: false }).approval?.allowApproveAll, false);
  assert.equal(projectWatchUi({ ...base, allowApproveAll: true }).approval?.allowApproveAll, true);
});

test("Bridge projector keeps only notification history from the last 24 hours", () => {
  const state = projectWatchUi({
    currentProvider: "codex",
    sessions,
    tasks: [],
    petProfiles,
    projectedAt,
    notifications: [
      {
        id: "recent",
        hostId: "mac",
        provider: "codex",
        sessionId: "codex-1",
        title: "Recent",
        action: "approved",
        occurredAt: "2026-08-10T22:24:00+08:00",
        timeText: "22:24",
      },
      {
        id: "expired",
        hostId: "windows",
        provider: "claude",
        sessionId: "claude-1",
        title: "Expired",
        action: "rejected",
        occurredAt: "2026-08-09T23:23:59+08:00",
        timeText: "23:23",
      },
    ],
    quotas: {
      codex: { left: quota, right: quota },
      claude: { left: quota, right: quota },
    },
    timeText: "23:24",
    batteryPercent: 86,
    batteryCharging: false,
  });

  assert.deepEqual(state.notifications.map((notice) => notice.id), ["recent"]);
  assert.equal(state.providers.codex.pet.assetId, "codex.pet.default");
  assert.equal(state.providers.claude.pet.assetId, "claude.buddy.default");
});
