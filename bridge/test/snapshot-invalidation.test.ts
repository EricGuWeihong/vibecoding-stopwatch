import assert from "node:assert/strict";
import test from "node:test";

import type { WatchCommand } from "../src/protocol/watch-command.ts";
import { refreshesSnapshotLocally, shouldInvalidateSnapshot } from "../src/runtime/snapshot-invalidation.ts";

const target = { hostId: "host-a", provider: "codex", sessionId: "session-a", leaseEpoch: 7 } as const;

test("desktop focus does not force an unchanged task snapshot across BLE", () => {
  const command = { commandId: "focus-1", source: "watch", sourceId: "watch-a",
    action: "desktop.session.focus", target } as WatchCommand;
  assert.equal(shouldInvalidateSnapshot(command, { status: "accepted", outcome: "app_focused" }), false);
  assert.equal(refreshesSnapshotLocally(command, { status: "accepted" }), false);
});

test("answers, approvals and read marks refresh the snapshot in place instead of discarding it", () => {
  for (const command of [
    { commandId: "approval-1", action: "approval.respond", target, requestId: "request-a", decision: "approve_once" },
    { commandId: "answer-1", action: "question.answer", target: { ...target, provider: "dsh" }, requestId: "q", answers: [[0]] },
    { commandId: "read-1", action: "notice.read", target: { ...target, provider: "dsh" }, kind: "completed" },
  ] as WatchCommand[]) {
    assert.equal(refreshesSnapshotLocally(command, { status: "accepted" }), true, command.action);
    assert.equal(shouldInvalidateSnapshot(command, { status: "accepted" }), false, command.action);
    assert.equal(refreshesSnapshotLocally(command, { status: "rejected", reason: "stale" }), false, command.action);
  }
});

test("other accepted data mutations still invalidate the Watch snapshot", () => {
  const command = { commandId: "interrupt-1", action: "turn.interrupt", target, turnId: "turn-a" } as WatchCommand;
  assert.equal(shouldInvalidateSnapshot(command, { status: "accepted" }), true);
  assert.equal(shouldInvalidateSnapshot(command, { status: "rejected", reason: "invalid_command" }), false);
});
