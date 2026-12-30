import assert from "node:assert/strict";
import test from "node:test";

import type { SessionState } from "../src/domain/session.ts";
import { ManagedClaudePermissionProvider, parseClaudePermissionRequest } from "../src/providers/claude/managed-permission-provider.ts";
import { BRIDGE_PROTOCOL_VERSION } from "../src/protocol/watch-command.ts";

const INPUT = {
  session_id: "123e4567-e89b-42d3-a456-426614174000",
  cwd: "/work/project",
  hook_event_name: "PermissionRequest",
  tool_name: "Bash",
  tool_input: { command: "npm test", description: "Run project tests" },
  permission_suggestions: [{
    type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }],
    behavior: "allow", destination: "localSettings",
  }],
} as const;

test("managed Claude hook converts one exact permission request and session-scoped approval", async () => {
  const provider = new ManagedClaudePermissionProvider("work-pc");
  const output = provider.handlePermission(INPUT);
  const pending = provider.broker.current!;
  assert.equal(pending.provider, "claude");
  // The literal command decides the approval; the model's own description only follows it.
  assert.equal(pending.detail,
    JSON.stringify({ tool: "Bash", command: "npm test", cwd: "/work/project", note: "Run project tests" }));
  assert.equal(pending.turnId, pending.requestId);
  assert.deepEqual(pending.availableDecisions, ["approve_once", "approve_for_session", "reject", "cancel"]);
  await provider.respondApproval({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "command-1", createdAt: new Date().toISOString(),
    target: { hostId: "work-pc", provider: "claude", sessionId: INPUT.session_id, leaseEpoch: 7 },
    action: "approval.respond", requestId: pending.requestId, decision: "approve_for_session",
  });
  assert.deepEqual(await output, {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: {
      behavior: "allow", updatedInput: INPUT.tool_input,
      updatedPermissions: [{
        type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }],
        behavior: "allow", destination: "session",
      }],
    } },
  });
  const sessions: readonly SessionState[] = [{
    hostId: "work-pc", provider: "claude", sessionId: INPUT.session_id, ownership: "observed",
    connectivity: "online", execution: "waiting", outcome: "none", attention: "none",
    delivery: "accepted", updatedAt: new Date().toISOString(),
  }];
  assert.equal(provider.projectOwnership(sessions)[0]?.ownership, "managed");
});

test("managed Claude interrupt returns the official deny+interrupt hook decision", async () => {
  const provider = new ManagedClaudePermissionProvider("work-pc");
  const output = provider.handlePermission({ ...INPUT, permission_suggestions: undefined });
  const pending = provider.broker.current!;
  await provider.interruptTurn({
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "command-2", createdAt: new Date().toISOString(),
    target: { hostId: "work-pc", provider: "claude", sessionId: INPUT.session_id, leaseEpoch: 7 },
    action: "turn.interrupt", turnId: pending.requestId,
  });
  assert.deepEqual(await output, {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: {
      behavior: "deny", message: "Interrupted from StopWatch", interrupt: true,
    } },
  });
});

test("Claude PermissionRequest parsing is strict and bounded", () => {
  assert.equal(parseClaudePermissionRequest(INPUT).tool_name, "Bash");
  assert.throws(() => parseClaudePermissionRequest({ ...INPUT, hook_event_name: "PreToolUse" }), /hook event/u);
  assert.throws(() => parseClaudePermissionRequest({ ...INPUT, tool_input: [] }), /tool_input/u);
  assert.throws(() => parseClaudePermissionRequest({ ...INPUT, session_id: "bad\nsession" }), /session_id/u);
});

test("Claude approval-all rejects unrelated or broad provider suggestions", async () => {
  for (const rule of [
    { toolName: "Write", ruleContent: "/tmp/other" },
    { toolName: "Bash", ruleContent: "npm *" },
    { toolName: "Bash" },
  ]) {
    const provider = new ManagedClaudePermissionProvider("work-pc");
    const output = provider.handlePermission({ ...INPUT, permission_suggestions: [{
      type: "addRules", rules: [rule], behavior: "allow", destination: "localSettings",
    }] });
    const pending = provider.broker.current!;
    assert.deepEqual(pending.availableDecisions, ["approve_once", "reject", "cancel"]);
    provider.broker.resolve(pending.requestId, "reject");
    await output;
  }
});

test("a Claude approval too long for the Watch is left to the desktop prompt, never truncated", async () => {
  const notOffered: string[] = [];
  const provider = new ManagedClaudePermissionProvider("work-pc", undefined, {
    onNotOffered: (tool) => notOffered.push(tool),
  });
  const output = await provider.handlePermission({
    ...INPUT, tool_input: { command: "x".repeat(4_000) }, permission_suggestions: undefined,
  });
  assert.equal(provider.broker.current, null);
  assert.equal("hookSpecificOutput" in output, false);
  assert.match(String(output.systemMessage), /too long to review on the Watch/u);
  assert.deepEqual(notOffered, ["Bash"]);
});
