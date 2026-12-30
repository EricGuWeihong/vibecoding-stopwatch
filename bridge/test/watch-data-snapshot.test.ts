import assert from "node:assert/strict";
import test from "node:test";

import { createDemoWatchUiState, parseWatchDataSnapshot } from "../../shared/watch-ui/index.ts";
import { reduceWatchUi } from "../../shared/watch-ui/reducer.ts";
import { FragmentReassembler, fragmentMessage } from "../src/protocol/fragment.ts";
import {
  decodeWatchDataSnapshot,
  encodeWatchDataSnapshot,
} from "../src/protocol/watch-data-snapshot.ts";
import { projectWatchDataSnapshot } from "../src/ui/watch-data-snapshot.ts";
import type { SessionState } from "../src/domain/session.ts";

const sessions: readonly SessionState[] = [{
  hostId: "mac",
  provider: "codex",
  sessionId: "thread-1",
  ownership: "observed",
  connectivity: "online",
  execution: "running",
  outcome: "none",
  attention: "needs_approval",
  delivery: "accepted",
  updatedAt: "2026-08-11T12:00:00.000Z",
}];

test("real session projection encodes and reassembles over transport fragments", () => {
  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T12:00:00.000Z",
    sessions,
    tasks: [{
      id: "codex:thread-1",
      hostId: "mac",
      provider: "codex",
      sessionId: "thread-1",
      title: "Implement live snapshot",
      status: "attention",
      updatedAt: "2026-08-11T12:00:00.000Z",
    }],
  });
  const frames = fragmentMessage(91, encodeWatchDataSnapshot(snapshot), 64);
  const reassembler = new FragmentReassembler();
  let payload = null;
  for (const frame of [...frames].reverse()) payload = reassembler.push(frame) ?? payload;
  assert.ok(payload);
  assert.deepEqual(decodeWatchDataSnapshot(payload), snapshot);
  assert.equal(snapshot.providers.codex.activeCount, 1);
  assert.equal(snapshot.providers.codex.attentionCount, 1);
  assert.equal(snapshot.providers.codex.leftQuota.mode, "unavailable");
});

test("snapshot merge preserves Watch-owned interaction and power state", () => {
  const initial = { ...createDemoWatchUiState(), screen: "settings" as const, batteryPercent: 42 };
  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T12:00:00.000Z",
    sessions,
    tasks: [],
  });
  const next = reduceWatchUi(initial, { type: "snapshot.apply", snapshot });
  assert.equal(next.screen, "settings");
  assert.equal(next.currentProvider, "codex");
  assert.equal(next.batteryPercent, 42);
  assert.equal(next.batteryCharging, true);
  assert.equal(next.providers.codex.activeCount, 1);
});

test("snapshot accepts live quota and selected Codex pet projections", () => {
  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T12:00:00.000Z",
    sessions,
    tasks: [],
    quotas: {
      codex: {
        left: { mode: "remaining", label: "5H", remainingRatio: 0.8, valueText: "80% LEFT", sampledAt: "2026-08-11T12:00:00.000Z" },
        right: { mode: "remaining", label: "WEEK", remainingRatio: 0.6, valueText: "60% LEFT", sampledAt: "2026-08-11T12:00:00.000Z" },
      },
      claude: {
        left: { mode: "unavailable", label: "WEEK", valueText: "N/A", sampledAt: null },
        right: { mode: "unavailable", label: "MONTH", valueText: "N/A", sampledAt: null },
      },
    },
    petProfiles: {
      codex: { assetId: "codex.pet.custom.redpanda", interactionPhrases: ["HELLO!"], spriteSheet: { version: 2, columns: 8, rows: 11, cellWidth: 192, cellHeight: 208 } },
      claude: { assetId: "claude.buddy.default", interactionPhrases: ["READY!"] },
    },
  });
  assert.equal(snapshot.providers.codex.leftQuota.label, "5H");
  assert.equal(snapshot.providers.codex.rightQuota.valueText, "60% LEFT");
  assert.equal(snapshot.providers.codex.pet.assetId, "codex.pet.custom.redpanda");
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

test("snapshot parser rejects unversioned and oversized data", () => {
  assert.throws(() => parseWatchDataSnapshot({ protocolVersion: "9.9.9" }));
  const valid = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T12:00:00.000Z",
    sessions: [],
    tasks: [],
  });
  const task = {
    id: "task", hostId: "host", provider: "codex", sessionId: "session", title: "Task",
    status: "running", updatedAt: "2026-08-11T12:00:00.000Z",
  };
  assert.throws(() => parseWatchDataSnapshot({ ...valid, tasks: new Array(17).fill(task) }));
  assert.throws(() => parseWatchDataSnapshot({
    ...valid,
    providers: {
      ...valid.providers,
      codex: { ...valid.providers.codex, leftQuota: { mode: "remaining", label: "WEEK", valueText: "50% LEFT", remainingRatio: 1.5, sampledAt: valid.generatedAt } },
    },
  }));
  assert.throws(() => parseWatchDataSnapshot({ ...valid, controllerLeaseEpoch: -1 }));
});

test("approval snapshot preserves its exact desktop command target and controller lease", () => {
  const approval = {
    requestId: "approval-1",
    provider: "codex" as const,
    hostId: "macbook-air",
    sessionId: "thread-1",
    turnId: "turn-1",
    itemId: "item-1",
    kind: "command_execution" as const,
    title: "Run tests",
    detail: "Execute the repository test suite",
    risk: "standard" as const,
    availableDecisions: ["approve_once", "approve_for_session", "reject"] as const,
    createdAt: "2026-08-11T12:00:00.000Z",
  };
  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T12:00:00.000Z",
    controllerLeaseEpoch: 11,
    sessions,
    tasks: [],
    approval,
    allowApproveAll: true,
  });
  assert.equal(snapshot.controllerLeaseEpoch, 11);
  assert.deepEqual(snapshot.approval, {
    requestId: "approval-1",
    provider: "codex",
    hostId: "macbook-air",
    sessionId: "thread-1",
    turnId: "turn-1",
    title: "Run tests",
    detail: "Execute the repository test suite",
    allowApproveAll: true,
  });
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
  assert.throws(() => parseWatchDataSnapshot({
    ...snapshot,
    approval: { ...snapshot.approval, hostId: "" },
  }));
});

test("projection deterministically bounds device rows while preserving provider totals", () => {
  const manyTasks = Array.from({ length: 20 }, (_, index) => ({
    id: `task-${index}`,
    hostId: "mac",
    provider: "codex" as const,
    sessionId: `session-${index}`,
    title: `Task ${index}`,
    status: "running" as const,
    updatedAt: `2026-08-11T${String(index).padStart(2, "0")}:00:00.000Z`,
  }));
  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T23:00:00.000Z",
    sessions,
    tasks: manyTasks,
  });
  assert.equal(snapshot.tasks.length, 16);
  assert.equal(snapshot.tasks[0]?.id, "task-19");
  assert.equal(snapshot.providers.codex.activeCount, 1);
  assert.doesNotThrow(() => parseWatchDataSnapshot(snapshot));
});

test("bounded snapshot keeps at least one task for every populated provider", () => {
  const codexTasks = Array.from({ length: 20 }, (_, index) => ({
    id: `codex-task-${index}`,
    hostId: "windows",
    provider: "codex" as const,
    sessionId: `codex-session-${index}`,
    title: `Codex task ${index}`,
    status: "done" as const,
    updatedAt: `2026-08-11T${String(index).padStart(2, "0")}:00:00.000Z`,
  }));
  const claudeTask = {
    id: "claude-task",
    hostId: "windows",
    provider: "claude" as const,
    sessionId: "claude-session",
    title: "Claude task",
    status: "running" as const,
    updatedAt: "2026-08-10T23:00:00.000Z",
  };

  const snapshot = projectWatchDataSnapshot({
    generatedAt: "2026-08-11T23:00:00.000Z",
    sessions: [],
    tasks: [...codexTasks, claudeTask],
  });

  assert.equal(snapshot.tasks.length, 16);
  assert.equal(snapshot.tasks.filter((task) => task.provider === "codex").length, 15);
  assert.equal(snapshot.tasks.filter((task) => task.provider === "claude").length, 1);
  assert.equal(snapshot.tasks.at(-1)?.id, "claude-task");
});
