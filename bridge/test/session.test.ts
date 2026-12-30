import assert from "node:assert/strict";
import test from "node:test";
import { canWriteSession, projectDisplayState, type SessionState } from "../src/domain/session.ts";

const BASE: SessionState = {
  hostId: "macbook-air",
  provider: "codex",
  sessionId: "session-1",
  ownership: "managed",
  connectivity: "online",
  execution: "running",
  outcome: "none",
  attention: "none",
  delivery: "accepted",
  updatedAt: "2026-08-09T00:00:00.000Z",
};

test("display projection does not erase orthogonal outcome and delivery", () => {
  const state = { ...BASE, execution: "terminal", outcome: "cancelled", delivery: "ambiguous" } as const;
  assert.equal(projectDisplayState(state), "ready");
  assert.equal(state.outcome, "cancelled");
  assert.equal(state.delivery, "ambiguous");
});

test("only online managed sessions are writable", () => {
  assert.equal(canWriteSession(BASE), true);
  assert.equal(canWriteSession({ ...BASE, ownership: "observed" }), false);
  assert.equal(canWriteSession({ ...BASE, connectivity: "stale" }), false);
});

