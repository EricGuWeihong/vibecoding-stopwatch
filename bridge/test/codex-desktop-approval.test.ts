import assert from "node:assert/strict";
import test from "node:test";

import { ApprovalBroker } from "../src/domain/approval-broker.ts";
import { CodexDesktopApprovalProvider, composeCodexApprovalProviders, patchDesktopThread, type DesktopApprovalIpc } from "../src/providers/codex/desktop-approval-provider.ts";
import type { WatchCommand } from "../src/protocol/watch-command.ts";

const sessionId = "01a0000e-0000-7000-8000-00000000000e";
const request = () => ({ id: "request-7", method: "item/commandExecution/requestApproval", params: {
  threadId: sessionId, turnId: "turn-4", itemId: "item-8", cwd: "C:/safe", command: "echo APPROVAL_TEST",
  availableDecisions: ["accept", "decline", "cancel"],
} });

class FakeIpc implements DesktopApprovalIpc {
  handler: (event: Record<string, unknown>) => void = () => {};
  closeHandler = () => {};
  owner = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  requests = [request()];
  decisions: Record<string, unknown>[] = [];
  revision = 1;
  confirmSnapshot = true;
  failDecision = false;
  keepRequestAfterDecision = false;
  disconnectAfterDecision = false;
  throwDecision = false;
  async request(method: string, params: Record<string, unknown>, options?: { targetClientId?: string }) {
    if (method === "thread-owner-discovery") return { resultType: "success", handledByClientId: this.owner, result: {} };
    this.decisions.push({ method, params, target: options?.targetClientId });
    if (this.throwDecision) throw new Error("connection lost after write");
    if (this.failDecision) return { resultType: "error", error: "request disappeared" };
    if (!this.keepRequestAfterDecision) this.requests = [];
    if (this.disconnectAfterDecision) this.closeHandler();
    else this.snapshot();
    return { resultType: "success", handledByClientId: this.owner, result: { ok: true } };
  }
  async broadcast(_method: string, params: Record<string, unknown>) {
    if (params.following && this.confirmSnapshot) this.snapshot();
  }
  subscribe(handler: typeof this.handler) { this.handler = handler; return () => { this.handler = () => {}; }; }
  onClose(handler: () => void) { this.closeHandler = handler; return () => {}; }
  snapshot(source = this.owner, session = sessionId, version = 11) {
    this.handler({ type: "broadcast", method: "thread-stream-state-changed", sourceClientId: source, version,
      params: { hostId: "local", conversationId: session, change: { type: "snapshot", revision: this.revision++,
        conversationState: { requests: structuredClone(this.requests), turns: [] } } } });
  }
}
async function fixture() {
  const ipc = new FakeIpc(), broker = new ApprovalBroker();
  const provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId);
  return { ipc, broker, provider };
}
function command(broker: ApprovalBroker, decision = "approve_once" as const): Extract<WatchCommand, { action: "approval.respond" }> {
  return { protocolVersion: "0.2.0", commandId: "watch-test", createdAt: new Date().toISOString(),
    target: { hostId: "work-pc", provider: "codex", sessionId, leaseEpoch: 19 },
    action: "approval.respond", requestId: broker.current!.requestId, decision };
}

test("Desktop command approval observes the existing task and waits for an explicit Watch decision", async () => {
  const { provider, broker, ipc } = await fixture();
  assert.equal(broker.current?.sessionId, sessionId);
  assert.deepEqual(JSON.parse(broker.current!.detail), { cwd: "C:/safe", command: "echo APPROVAL_TEST" });
  assert.deepEqual(broker.current?.availableDecisions, ["approve_once", "reject", "cancel"]);
  assert.equal(ipc.decisions.length, 0);
  await provider.respondApproval(command(broker));
  assert.equal(ipc.decisions.length, 1);
  assert.deepEqual(ipc.decisions[0], { method: "thread-follower-command-approval-decision",
    params: { conversationId: sessionId, requestId: "request-7", decision: "accept" }, target: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" });
  assert.equal(broker.current, null);
  provider.close();
});

test("Desktop preserves a native numeric JSON-RPC approval ID rather than dropping or stringifying it", async () => {
  const ipc = new FakeIpc(); (ipc.requests[0] as unknown as Record<string, unknown>).id = 7;
  const broker = new ApprovalBroker(), provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId); assert.ok(broker.current);
  await provider.respondApproval(command(broker));
  assert.equal((ipc.decisions[0].params as Record<string, unknown>).requestId, 7);
  assert.equal(broker.current, null); provider.close();
});

test("Desktop unacknowledged transport writes cannot be retried after another snapshot", async () => {
  const { provider, broker, ipc } = await fixture(); const original = command(broker);
  ipc.throwDecision = true;
  await assert.rejects(provider.respondApproval(original), /connection lost/);
  ipc.snapshot(); await assert.rejects(provider.respondApproval(original));
  assert.equal(ipc.decisions.length, 1); assert.equal(broker.current, null); provider.close();
});

test("Desktop long conversation keeps bounded approval state and follows request-only patches", async () => {
  const ipc = new FakeIpc(); ipc.confirmSnapshot = false;
  const broker = new ApprovalBroker(), provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId);
  ipc.handler({ type: "broadcast", method: "thread-stream-state-changed", sourceClientId: ipc.owner, version: 11,
    params: { hostId: "local", conversationId: sessionId, change: { type: "snapshot", revision: 1,
      conversationState: { requests: [request()], turnHistory: { transcript: "x".repeat(2 * 1024 * 1024) } } } } });
  assert.ok(broker.current, "a large transcript must not discard its exact pending command");
  assert.equal(provider.observationDiagnostics().requestsOnlyThreads, 1);
  assert.ok(provider.observationDiagnostics().cachedBytes < 1024);
  ipc.handler({ type: "broadcast", method: "thread-stream-state-changed", sourceClientId: ipc.owner, version: 11,
    params: { hostId: "local", conversationId: sessionId, change: { type: "patches", baseRevision: 1, revision: 2,
      patches: [{ op: "replace", path: ["turnHistory", "transcript"], value: "unneeded text" }] } } });
  assert.ok(broker.current);
  ipc.handler({ type: "broadcast", method: "thread-stream-state-changed", sourceClientId: ipc.owner, version: 11,
    params: { hostId: "local", conversationId: sessionId, change: { type: "patches", baseRevision: 2, revision: 3,
      patches: [{ op: "remove", path: ["requests", 0] }] } } });
  assert.equal(broker.current, null); assert.equal(ipc.decisions.length, 0); provider.close();
});

test("Desktop file approval identity includes the complete observed change, not only request params", async () => {
  const ipc = new FakeIpc(); ipc.confirmSnapshot = false;
  const broker = new ApprovalBroker(), provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId);
  const raw = { ...request(), method: "item/fileChange/requestApproval" };
  const snapshot = (revision: number, diff: string) => ipc.handler({ type: "broadcast", method: "thread-stream-state-changed",
    sourceClientId: ipc.owner, version: 11, params: { hostId: "local", conversationId: sessionId,
      change: { type: "snapshot", revision, conversationState: { requests: [raw],
        turns: [{ turnId: "turn-4", items: [{ id: "item-8", type: "fileChange", changes: [{ path: "a.txt", diff }] }] }] } } } });
  snapshot(1, "+first"); const original = command(broker);
  snapshot(2, "+changed"); assert.notEqual(broker.current?.requestId, original.requestId);
  await assert.rejects(provider.respondApproval(original)); assert.equal(ipc.decisions.length, 0); provider.close();
});

test("Desktop rejects wrong session, host, owner and unavailable session-wide grant", async () => {
  const { provider, broker, ipc } = await fixture();
  const original = command(broker);
  await assert.rejects(provider.respondApproval({ ...original, target: { ...original.target, sessionId: "another-task" } }));
  await assert.rejects(provider.respondApproval({ ...original, target: { ...original.target, hostId: "another-pc" } }));
  await assert.rejects(provider.respondApproval({ ...original, decision: "approve_for_session" }));
  ipc.owner = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await assert.rejects(provider.respondApproval(original), /owner changed/);
  assert.equal(ipc.decisions.length, 0);
  provider.close();
});

test("Desktop prompt change at confirmation refuses the old exact request", async () => {
  const { provider, broker, ipc } = await fixture();
  const original = command(broker);
  ipc.requests[0].params.command = "echo CHANGED_REQUEST";
  await assert.rejects(provider.respondApproval(original), /changed/);
  assert.equal(ipc.decisions.length, 0);
  assert.notEqual(broker.current?.requestId, original.requestId);
  provider.close();
});

test("Desktop disappearance and reconnect remove only their pending approvals", async () => {
  const { provider, broker, ipc } = await fixture();
  const original = command(broker);
  ipc.requests = []; ipc.snapshot();
  assert.equal(broker.current, null);
  await assert.rejects(provider.respondApproval(original));
  ipc.requests = [request()]; ipc.snapshot();
  assert.ok(broker.current);
  ipc.closeHandler();
  assert.equal(broker.current, null);
  provider.close();
});

test("Desktop refuses missing complete command context and oversized UTF-8 context", async () => {
  const ipc = new FakeIpc(); ipc.requests[0].params.command = "";
  const broker = new ApprovalBroker(), provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId);
  assert.equal(broker.current, null);
  ipc.requests[0].params.command = "汉字".repeat(100); ipc.snapshot();
  assert.equal(broker.current, null);
  provider.close();
});

test("Desktop wrong source, wrong thread and incompatible stream version cannot create a prompt", async () => {
  const ipc = new FakeIpc(); ipc.confirmSnapshot = false;
  const broker = new ApprovalBroker(), provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker);
  await provider.watchSession(sessionId);
  ipc.snapshot("untrusted-client"); ipc.snapshot(ipc.owner, "another-task"); ipc.snapshot(ipc.owner, sessionId, 10);
  assert.equal(broker.current, null);
  provider.close();
});

test("Desktop native failure is not acknowledged as an approval and no decision is replayed automatically", async () => {
  const { provider, broker, ipc } = await fixture();
  ipc.failDecision = true;
  await assert.rejects(provider.respondApproval(command(broker)), /confirm/);
  assert.equal(ipc.decisions.length, 1);
  assert.ok(broker.current);
  provider.close();
});

test("Desktop IPC delivery alone is not success and an uncertain decision cannot be replayed", async () => {
  const { provider, broker, ipc } = await fixture();
  ipc.keepRequestAfterDecision = true;
  const original = command(broker);
  await assert.rejects(provider.respondApproval(original), /outcome is not confirmed/);
  assert.equal(broker.current, null);
  ipc.snapshot();
  await assert.rejects(provider.respondApproval(original));
  assert.equal(ipc.decisions.length, 1);
  provider.close();
});

test("Desktop disconnect after a decision does not become a false successful approval", async () => {
  const ipc = new FakeIpc(), broker = new ApprovalBroker();
  const provider = new CodexDesktopApprovalProvider("work-pc", ipc, broker, { confirmationTimeoutMs: 20 });
  await provider.watchSession(sessionId);
  const original = command(broker);
  ipc.disconnectAfterDecision = true;
  ipc.confirmSnapshot = false;
  // Keep pre-decision confirmation valid, but disconnect for post-reply sampling.
  ipc.confirmSnapshot = true;
  const broadcast = ipc.broadcast.bind(ipc);
  ipc.broadcast = async (method, params) => {
    if (!ipc.decisions.length) await broadcast(method, params);
  };
  await assert.rejects(provider.respondApproval(original));
  assert.equal(broker.current, null);
  assert.equal(ipc.decisions.length, 1);
  provider.close();
});

test("Desktop observes bounded revision patches and rejects gaps and unsafe paths", async () => {
  const { provider, broker, ipc } = await fixture();
  ipc.handler({ type: "broadcast", method: "thread-stream-state-changed", sourceClientId: ipc.owner, version: 11,
    params: { hostId: "local", conversationId: sessionId, change: { type: "patches", baseRevision: 1,
      revision: 2, patches: [{ op: "replace", path: "/requests", value: [] }] } } });
  assert.equal(broker.current, null);
  assert.throws(() => patchDesktopThread({ requests: [] }, [{ op: "add", path: "/__proto__/polluted", value: true }]));
  assert.deepEqual(patchDesktopThread({ requests: [{ id: "old" }] },
    [{ op: "replace", path: ["requests", 0, "id"], value: "new" }]), { requests: [{ id: "new" }] });
  provider.close();
});

test("Desktop acknowledged prompts cannot be requeued from a late identical snapshot", async () => {
  const { provider, broker, ipc } = await fixture();
  await provider.respondApproval(command(broker));
  ipc.requests = [request()]; ipc.snapshot();
  assert.equal(broker.current, null);
  assert.equal(ipc.decisions.length, 1);
  provider.close();
});

test("Desktop responder never falls back to a stdio CLI approval handler", async () => {
  const { provider, broker, ipc } = await fixture();
  let nativeResponses = 0;
  const combined = composeCodexApprovalProviders(provider, { provider: "codex", supportsApprovalAll: true,
    respondApproval: async () => { nativeResponses++; }, interruptTurn: async () => { nativeResponses++; } });
  const original = command(broker);
  ipc.owner = "bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  await assert.rejects(combined.respondApproval(original));
  await assert.rejects(combined.interruptTurn({ ...original, action: "turn.interrupt", turnId: "turn-4" }));
  assert.equal(nativeResponses, 0);
  assert.equal(ipc.decisions.length, 0);
  provider.close();
});
