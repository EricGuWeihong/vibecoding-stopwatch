import assert from "node:assert/strict";
import test from "node:test";

import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import type { ApprovalRequest } from "../src/domain/approval.ts";

const request: ApprovalRequest = {
  requestId: "approval-1",
  provider: "codex",
  hostId: "macbook-air",
  sessionId: "thread-1",
  turnId: "turn-1",
  itemId: "item-1",
  kind: "command_execution",
  title: "Run tests",
  detail: "npm test",
  risk: "standard",
  availableDecisions: ["approve_once", "reject"],
  createdAt: "2026-08-11T12:00:00.000Z",
};

test("approval broker resolves only a live request with an available decision", async () => {
  const broker = new ApprovalBroker();
  const decision = broker.request(request);
  assert.equal(broker.current?.requestId, "approval-1");
  assert.throws(() => broker.resolve("approval-1", "approve_for_session"), /not available/);
  assert.equal(broker.current?.requestId, "approval-1");
  assert.equal(broker.resolve("approval-1", "approve_once"), true);
  assert.equal(await decision, "approve_once");
  assert.equal(broker.current, null);
  assert.equal(broker.resolve("approval-1", "reject"), false);
});

test("approval broker bounds concurrent prompts and rejects duplicates", async () => {
  const broker = new ApprovalBroker(1);
  const first = broker.request(request);
  await assert.rejects(() => broker.request(request), /Duplicate/);
  await assert.rejects(() => broker.request({ ...request, requestId: "approval-2" }), /queue is full/);
  broker.cancel("approval-1", "turn completed");
  await assert.rejects(() => first, /turn completed/);
});
