import assert from "node:assert/strict";
import test from "node:test";
import {
  BRIDGE_PROTOCOL_VERSION,
  desktopFocusCommand,
  isMutatingWatchCommand,
  isWatchCommand,
  type WatchCommand,
} from "../src/protocol/watch-command.ts";

const INTERRUPT: WatchCommand = {
  protocolVersion: BRIDGE_PROTOCOL_VERSION,
  commandId: "cmd-1",
  target: { hostId: "macbook-air", provider: "codex", sessionId: "thread-1", leaseEpoch: 3 },
  createdAt: "2026-08-10T00:00:00.000Z",
  action: "turn.interrupt",
  turnId: "turn-1",
};

test("Watch mutating actions carry protocol version, explicit target, and lease epoch", () => {
  assert.equal(isMutatingWatchCommand(INTERRUPT), true);
  assert.equal(isMutatingWatchCommand({ ...INTERRUPT, protocolVersion: "99" }), false);
  assert.equal(isMutatingWatchCommand({ ...INTERRUPT, target: { ...INTERRUPT.target, leaseEpoch: 1.5 } }), false);
  assert.equal(isMutatingWatchCommand({ ...INTERRUPT, target: { ...INTERRUPT.target, leaseEpoch: 0 } }), false);
  assert.equal(isMutatingWatchCommand({ ...INTERRUPT, turnId: "" }), false);
  assert.equal(isMutatingWatchCommand({ ...INTERRUPT, createdAt: "not-a-date" }), false);
});

test("Desktop focus is a validated non-mutating navigation command", () => {
  const command = desktopFocusCommand(
    {
      source: "task",
      sourceId: "codex-auth",
      hostId: "macbook-air",
      provider: "codex",
      sessionId: "thread-1",
    },
    3,
    "focus-1",
    "2026-08-10T00:00:00.000Z",
  );

  assert.equal(isWatchCommand(command), true);
  assert.equal(isMutatingWatchCommand(command), false);
  assert.equal(isWatchCommand({ ...command, source: "unknown" }), false);
  assert.equal(isWatchCommand({ ...command, sourceId: 1 }), false);
});
