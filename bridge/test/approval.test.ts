import assert from "node:assert/strict";
import test from "node:test";
import {
  requireAvailableDecision,
  SessionApprovalPolicy,
  type ApprovalRequest,
} from "../src/domain/approval.ts";
import { fromCodexDecision, toCodexDecision } from "../src/providers/codex/app-server-approval.ts";
import { toClaudeHookOutput, toClaudePermissionResult } from "../src/providers/claude/permission-prompt.ts";

const REQUEST: ApprovalRequest = {
  requestId: "approval-1",
  provider: "codex",
  hostId: "macbook-air",
  sessionId: "session-1",
  turnId: "turn-1",
  itemId: "item-1",
  kind: "command_execution",
  title: "Run tests",
  detail: "npm test",
  risk: "standard",
  availableDecisions: ["approve_once", "approve_for_session", "reject", "cancel"],
  createdAt: "2026-08-09T00:00:00.000Z",
};

test("Codex official approval decisions round-trip", () => {
  assert.equal(fromCodexDecision("acceptForSession"), "approve_for_session");
  assert.equal(toCodexDecision("approve_for_session"), "acceptForSession");
  assert.equal(toCodexDecision("reject"), "decline");
});

test("unavailable decisions fail closed", () => {
  const request = { ...REQUEST, availableDecisions: ["reject"] as const };
  assert.throws(() => requireAvailableDecision(request, "approve_once"));
});

test("session approval grant is bound to provider, session, lease epoch, and expiry", () => {
  const policy = new SessionApprovalPolicy();
  policy.grant({
    provider: "codex",
    hostId: "macbook-air",
    sessionId: "session-1",
    leaseEpoch: 7,
    grantedAt: "2026-08-09T00:00:00.000Z",
    expiresAt: "2026-08-09T00:10:00.000Z",
  });
  assert.equal(policy.allows(REQUEST, 7, new Date("2026-08-09T00:05:00.000Z")), true);
  assert.equal(policy.allows(REQUEST, 8, new Date("2026-08-09T00:05:00.000Z")), false);
});

test("Claude permission prompt maps approve and reject without inventing fields", () => {
  const input = { command: "npm test" } as const;
  assert.deepEqual(toClaudePermissionResult("approve_once", REQUEST, input), {
    behavior: "allow",
    updatedInput: input,
  });
  assert.equal(toClaudePermissionResult("reject", REQUEST, input).behavior, "deny");
});

test("Claude Approval All only applies provider suggestions in memory for this session", () => {
  const input = { command: "npm test" } as const;
  const claudeRequest = { ...REQUEST, provider: "claude" as const, itemId: "Bash" };
  const result = toClaudePermissionResult("approve_for_session", claudeRequest, input, [
    {
      type: "addRules",
      rules: [{ toolName: "Bash", ruleContent: "npm test" }],
      behavior: "allow",
      destination: "localSettings",
    },
  ]);
  assert.equal(result.behavior, "allow");
  if (result.behavior !== "allow") throw new Error("expected allow");
  assert.equal(result.updatedPermissions?.[0]?.destination, "session");
  assert.throws(() => toClaudePermissionResult("approve_for_session", claudeRequest, input, []));
  assert.deepEqual(toClaudeHookOutput(result), {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: result },
  });
});

test("Claude reject and interrupt remain distinct", () => {
  const input = { command: "npm test" } as const;
  assert.deepEqual(toClaudePermissionResult("reject", REQUEST, input), {
    behavior: "deny",
    message: "Rejected from StopWatch: Run tests",
    interrupt: false,
  });
  assert.deepEqual(toClaudePermissionResult("cancel", REQUEST, input), {
    behavior: "deny",
    message: "Interrupted from StopWatch",
    interrupt: true,
  });
});
