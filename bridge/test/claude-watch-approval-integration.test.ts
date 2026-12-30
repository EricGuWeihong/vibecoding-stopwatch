import assert from "node:assert/strict";
import test from "node:test";

import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import { NotificationHistory } from "../src/domain/notification-history.ts";
import { ManagedClaudePermissionProvider } from "../src/providers/claude/managed-permission-provider.ts";
import { BRIDGE_PROTOCOL_VERSION, type WatchCommand } from "../src/protocol/watch-command.ts";
import { RuntimeCommandRouter } from "../src/runtime/command-router.ts";
import { LiveWatchSnapshotSource } from "../src/service/live-watch-snapshot.ts";
import { WatchExchangeService } from "../src/service/watch-exchange-service.ts";
import { TestWatchClient } from "./support/watch-client.ts";

test("Claude Hook approval closes through signed Watch snapshot/command and notification history", async () => {
  const now = new Date();
  const nowIso = now.toISOString();
  const authKey = new Uint8Array(32).fill(0x55);
  const broker = new ApprovalBroker();
  const provider = new ManagedClaudePermissionProvider("work-pc", broker);
  const notifications = new NotificationHistory();
  const hookOutput = provider.handlePermission({
    session_id: "123e4567-e89b-42d3-a456-426614174000",
    transcript_path: "C:\\Users\\tester\\.claude\\session.jsonl",
    cwd: "C:\\work\\project",
    permission_mode: "default",
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "npm test", description: "Run project tests" },
    permission_suggestions: [{
      type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }],
      behavior: "allow", destination: "localSettings",
    }],
  });
  const snapshotSource = new LiveWatchSnapshotSource({
    cacheTtlMs: 60_000,
    now: () => now.getTime(),
    discoverQuota: async () => { throw new Error("not configured"); },
    discoverClaudeQuota: async () => { throw new Error("not configured"); },
    discoverPet: async () => null,
    discoverSessions: async () => ({
      sampledAt: nowIso, providers: [], tasks: [], sessions: [{
        hostId: "work-pc", provider: "claude", sessionId: "123e4567-e89b-42d3-a456-426614174000",
        ownership: "observed", connectivity: "online", execution: "waiting", outcome: "none",
        attention: "needs_approval", delivery: "accepted", updatedAt: nowIso,
      }],
    }),
    getApproval: () => broker.current,
    allowApproveAll: () => true,
    projectSessions: (sessions) => provider.projectOwnership(sessions),
    getNotifications: (at) => notifications.list(at),
  });
  const commandRouter = new RuntimeCommandRouter({
    localHostId: "work-pc", controllerWatchSessionId: "watch-session", controllerLeaseEpoch: 17,
    getSessions: () => snapshotSource.lastDiscovery?.sessions ?? [],
    getPendingApproval: () => broker.current,
    providerAdapters: [provider],
    onApprovalResolved: (approval, decision) => notifications.upsert({
      id: `${approval.requestId}:${decision}`, hostId: approval.hostId, provider: approval.provider,
      sessionId: approval.sessionId, title: approval.title, action: "approved_all",
      occurredAt: nowIso, timeText: nowIso.slice(11, 16),
    }, nowIso),
  });
  const service = new WatchExchangeService({
    resolveAuthKey: (sessionId) => sessionId === "watch-session" ? authKey : null,
    loadSnapshot: async () => ({ ...await snapshotSource.load(), controllerLeaseEpoch: 17 }),
    handleCommand: async (command, context) => {
      const result = await commandRouter.handle(command, context);
      if (result.status === "accepted") snapshotSource.invalidate();
      return result;
    },
    now: () => now,
  });
  const watch = new TestWatchClient(service, { authKey, sessionId: "watch-session", timestamp: nowIso });
  const exchange = (messageType: "snapshot.request" | "command", _sequence: number, payload: unknown) =>
    watch.send(messageType, payload);

  const first = await exchange("snapshot.request", 1, {});
  const approval = (first.payload as { approval: { requestId: string; sessionId: string; turnId: string; allowApproveAll: boolean } }).approval;
  assert.equal(approval.allowApproveAll, true);
  assert.equal(snapshotSource.lastDiscovery?.sessions[0]?.ownership, "managed");
  const command: WatchCommand = {
    protocolVersion: BRIDGE_PROTOCOL_VERSION, commandId: "watch-command-1", createdAt: nowIso,
    target: { hostId: "work-pc", provider: "claude", sessionId: approval.sessionId, leaseEpoch: 17 },
    action: "approval.respond", requestId: approval.requestId, decision: "approve_for_session",
  };
  assert.deepEqual((await exchange("command", 2, command)).payload, { status: "accepted" });
  assert.deepEqual(await hookOutput, {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: {
      behavior: "allow", updatedInput: { command: "npm test", description: "Run project tests" },
      updatedPermissions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "npm test" }],
        behavior: "allow", destination: "session" }],
    } },
  });
  const finalSnapshot = await exchange("snapshot.request", 3, {});
  assert.equal((finalSnapshot.payload as { approval: unknown }).approval, null);
  assert.equal((finalSnapshot.payload as { notifications: readonly { action: string }[] }).notifications[0]?.action,
    "approved_all");
});
